-- ============================================================================
-- PROPOSED MIGRATION 007 — Workspace Generation Guard & Atomic Account Reset
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL AND OLDER-CLIENT ROLLOUT VERIFICATION.
-- ============================================================================
--
-- Design summary:
-- 1. Adds a durable per-owner `workspace_generation` (default 1) to
--    `public.user_profiles` so every reset atomically advances the generation.
-- 2. Adds minimal, owner-scoped `workspace_reset_challenges` (short-lived,
--    single-use confirmation tokens) and `workspace_reset_operations`
--    (idempotent status records containing ZERO cleared user content).
-- 3. Serializes writes and resets per owner via `pg_advisory_xact_lock`.
-- 4. Rejects stale writers AND legacy clients lacking generation support once
--    `workspace_generation > 1` (both in `sync_push_batch` and via a trigger on
--    direct table writes).
-- 5. Never touches `auth.users`, `auth.identities`, `auth.sessions`, other
--    accounts, or global sequences/tables.
-- ============================================================================

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  ADD COLUMN IF NOT EXISTS last_reset_at timestamptz;

CREATE TABLE IF NOT EXISTS public.workspace_reset_challenges (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  challenge_id text NOT NULL CHECK (char_length(challenge_id) BETWEEN 16 AND 128),
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 8 AND 128),
  expected_generation bigint NOT NULL CHECK (expected_generation >= 1),
  counts_hash text NOT NULL,
  auth_iat bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (owner_id, challenge_id)
);

CREATE TABLE IF NOT EXISTS public.workspace_reset_operations (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 8 AND 128),
  from_generation bigint NOT NULL CHECK (from_generation >= 1),
  to_generation bigint NOT NULL CHECK (to_generation > from_generation),
  status text NOT NULL CHECK (status IN ('completed')),
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, operation_id)
);

ALTER TABLE public.workspace_reset_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_reset_operations ENABLE ROW LEVEL SECURITY;

-- Strict owner-scoped RLS (no cross-account visibility, no direct client mutation of operations)
DROP POLICY IF EXISTS workspace_reset_challenges_select_own ON public.workspace_reset_challenges;
CREATE POLICY workspace_reset_challenges_select_own
  ON public.workspace_reset_challenges FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

DROP POLICY IF EXISTS workspace_reset_operations_select_own ON public.workspace_reset_operations;
CREATE POLICY workspace_reset_operations_select_own
  ON public.workspace_reset_operations FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

-- Helper: compute deterministic owner-scoped counts & hash for stale-review protection
CREATE OR REPLACE FUNCTION public.sp_workspace_reset_counts(p_owner uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_docs bigint;
  v_trashed_docs bigint;
  v_categories bigint;
  v_goals bigint;
  v_entries bigint;
  v_blocks bigint;
  v_snapshots bigint;
  v_completions bigint;
  v_gen bigint;
  v_counts jsonb;
BEGIN
  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles
  WHERE owner_id = p_owner;
  v_gen := COALESCE(v_gen, 1);

  SELECT count(*) INTO v_active_docs
  FROM public.documents WHERE owner_id = p_owner AND deleted_at IS NULL AND trashed_at IS NULL;

  SELECT count(*) INTO v_trashed_docs
  FROM public.documents WHERE owner_id = p_owner AND deleted_at IS NULL AND trashed_at IS NOT NULL;

  SELECT count(*) INTO v_categories
  FROM public.goal_categories WHERE owner_id = p_owner AND deleted_at IS NULL;

  SELECT count(*) INTO v_goals
  FROM public.goals WHERE owner_id = p_owner AND deleted_at IS NULL;

  SELECT count(*) INTO v_entries
  FROM public.goal_entries WHERE owner_id = p_owner AND deleted_at IS NULL AND voided_at IS NULL;

  SELECT count(*) INTO v_blocks
  FROM public.calendar_blocks WHERE owner_id = p_owner AND deleted_at IS NULL;

  SELECT count(*) INTO v_snapshots
  FROM public.snapshots WHERE owner_id = p_owner AND deleted_at IS NULL;

  SELECT count(*) INTO v_completions
  FROM public.task_completions WHERE owner_id = p_owner AND deleted_at IS NULL;

  v_counts := jsonb_build_object(
    'workspaceGeneration', v_gen,
    'activePages', v_active_docs,
    'trashedPages', v_trashed_docs,
    'categories', v_categories,
    'goals', v_goals,
    'goalEntries', v_entries,
    'calendarBlocks', v_blocks,
    'snapshots', v_snapshots,
    'completions', v_completions
  );
  RETURN v_counts;
END;
$$;

-- Helper: enforce verified workspace generation on direct writes once an account has reset (gen > 1)
CREATE OR REPLACE FUNCTION public.sp_guard_direct_write_generation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_gen bigint;
  v_verified text := current_setting('sp.verified_generation', true);
BEGIN
  -- Reset RPC sets sp.reset_in_progress='on' within the serialized transaction
  IF current_setting('sp.reset_in_progress', true) = 'on' THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles
  WHERE owner_id = NEW.owner_id;

  IF COALESCE(v_gen, 1) > 1 THEN
    IF v_verified IS NULL OR v_verified <> v_gen::text THEN
      RAISE EXCEPTION 'generation_mismatch: workspace has been reset; upgrade or refresh client'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'documents',
    'document_orders',
    'goal_categories',
    'goals',
    'goal_targets',
    'tasks',
    'task_completions',
    'goal_entries',
    'calendar_blocks',
    'pinned_modules',
    'snapshots'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', tbl || '_generation_guard', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sp_guard_direct_write_generation()',
      tbl || '_generation_guard',
      tbl
    );
  END LOOP;
END
$$;

-- RPC 1: Prepare workspace reset — returns server counts + short-lived single-use challenge
CREATE OR REPLACE FUNCTION public.sp_prepare_workspace_reset(
  p_operation_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_jwt jsonb := COALESCE(auth.jwt(), '{}'::jsonb);
  v_iat bigint := COALESCE((v_jwt->>'iat')::bigint, 0);
  v_counts jsonb;
  v_gen bigint;
  v_counts_hash text;
  v_challenge_id text;
  v_expires_at timestamptz := now() + interval '5 minutes';
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_operation_id IS NULL OR char_length(trim(p_operation_id)) < 8 THEN
    RAISE EXCEPTION 'Valid operation_id is required' USING ERRCODE = '22023';
  END IF;

  v_counts := public.sp_workspace_reset_counts(v_owner);
  v_gen := (v_counts->>'workspaceGeneration')::bigint;
  v_counts_hash := md5(v_counts::text);
  v_challenge_id := encode(gen_random_bytes(24), 'hex');

  -- Invalidate prior unused challenges for this owner so only the latest review is valid
  DELETE FROM public.workspace_reset_challenges
  WHERE owner_id = v_owner AND used_at IS NULL;

  INSERT INTO public.workspace_reset_challenges (
    owner_id, challenge_id, operation_id, expected_generation, counts_hash, auth_iat, expires_at
  ) VALUES (
    v_owner, v_challenge_id, trim(p_operation_id), v_gen, v_counts_hash, v_iat, v_expires_at
  );

  RETURN jsonb_build_object(
    'challengeId', v_challenge_id,
    'operationId', trim(p_operation_id),
    'workspaceGeneration', v_gen,
    'counts', v_counts,
    'expiresAt', to_char(v_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'authFresh', (EXTRACT(EPOCH FROM now())::bigint - v_iat) <= 300
  );
END;
$$;

-- RPC 2: Execute atomic owner-scoped workspace reset
CREATE OR REPLACE FUNCTION public.sp_execute_workspace_reset(
  p_challenge_id text,
  p_operation_id text,
  p_confirmation_phrase text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_jwt jsonb := COALESCE(auth.jwt(), '{}'::jsonb);
  v_iat bigint := COALESCE((v_jwt->>'iat')::bigint, 0);
  v_challenge public.workspace_reset_challenges%ROWTYPE;
  v_existing_op public.workspace_reset_operations%ROWTYPE;
  v_counts jsonb;
  v_current_gen bigint;
  v_next_gen bigint;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_confirmation_phrase IS DISTINCT FROM 'RESET MY DATA' THEN
    RAISE EXCEPTION 'Confirmation phrase mismatch' USING ERRCODE = '22023';
  END IF;

  -- Serialize reset with all writes for this exact owner
  PERFORM pg_advisory_xact_lock(hashtext('sp:workspace:' || v_owner::text));

  -- Idempotency: if this operation_id already completed, return its committed result
  SELECT * INTO v_existing_op
  FROM public.workspace_reset_operations
  WHERE owner_id = v_owner AND operation_id = trim(p_operation_id);

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'completed',
      'operationId', v_existing_op.operation_id,
      'fromGeneration', v_existing_op.from_generation,
      'workspaceGeneration', v_existing_op.to_generation,
      'completedAt', to_char(v_existing_op.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    );
  END IF;

  -- Require fresh authentication (JWT issued within last 5 minutes)
  IF v_iat <= 0 OR (EXTRACT(EPOCH FROM now())::bigint - v_iat) > 300 THEN
    RAISE EXCEPTION 'Fresh authentication required before resetting account data' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_challenge
  FROM public.workspace_reset_challenges
  WHERE owner_id = v_owner
    AND challenge_id = p_challenge_id
    AND operation_id = trim(p_operation_id)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid or mismatched reset confirmation token' USING ERRCODE = '42501';
  END IF;

  IF v_challenge.used_at IS NOT NULL OR v_challenge.expires_at <= now() THEN
    RAISE EXCEPTION 'Reset confirmation token expired or already used' USING ERRCODE = '42501';
  END IF;

  -- Re-check counts & generation to reject stale reviews
  v_counts := public.sp_workspace_reset_counts(v_owner);
  v_current_gen := (v_counts->>'workspaceGeneration')::bigint;

  IF v_current_gen <> v_challenge.expected_generation THEN
    RAISE EXCEPTION 'Workspace generation changed since review' USING ERRCODE = '40001';
  END IF;

  IF md5(v_counts::text) <> v_challenge.counts_hash THEN
    RAISE EXCEPTION 'Workspace data changed since review; refresh and review again' USING ERRCODE = '40001';
  END IF;

  v_next_gen := v_current_gen + 1;

  PERFORM set_config('sp.reset_in_progress', 'on', true);

  -- Owner-scoped atomic deletion of ALL account content (child tables first)
  DELETE FROM public.pinned_modules WHERE owner_id = v_owner;
  DELETE FROM public.task_completions WHERE owner_id = v_owner;
  DELETE FROM public.tasks WHERE owner_id = v_owner;
  DELETE FROM public.goal_entries WHERE owner_id = v_owner;
  DELETE FROM public.goal_targets WHERE owner_id = v_owner;
  DELETE FROM public.goals WHERE owner_id = v_owner;
  DELETE FROM public.goal_categories WHERE owner_id = v_owner;
  DELETE FROM public.calendar_blocks WHERE owner_id = v_owner;
  DELETE FROM public.snapshots WHERE owner_id = v_owner;
  DELETE FROM public.document_orders WHERE owner_id = v_owner;
  DELETE FROM public.documents WHERE owner_id = v_owner;
  DELETE FROM public.sync_operations WHERE owner_id = v_owner;
  DELETE FROM public.sync_changes WHERE owner_id = v_owner;

  -- Preserve minimum account identity in user_profiles, clear preferences/content, advance generation
  INSERT INTO public.user_profiles (
    owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, workspace_generation, last_reset_at
  ) VALUES (
    v_owner, v_jwt->>'email', 'UTC', NULL, '', NULL, '{}'::jsonb, 1, v_next_gen, now()
  )
  ON CONFLICT (owner_id) DO UPDATE SET
    started_date = NULL,
    single_content = '',
    active_document_id = NULL,
    preferences = '{}'::jsonb,
    revision = public.user_profiles.revision + 1,
    workspace_generation = v_next_gen,
    last_reset_at = now(),
    deleted_at = NULL;

  UPDATE public.workspace_reset_challenges
  SET used_at = now()
  WHERE owner_id = v_owner AND challenge_id = p_challenge_id;

  INSERT INTO public.workspace_reset_operations (
    owner_id, operation_id, from_generation, to_generation, status
  ) VALUES (
    v_owner, trim(p_operation_id), v_current_gen, v_next_gen, 'completed'
  );

  RETURN jsonb_build_object(
    'status', 'completed',
    'operationId', trim(p_operation_id),
    'fromGeneration', v_current_gen,
    'workspaceGeneration', v_next_gen,
    'completedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
END;
$$;

-- RPC 3: Idempotent status check when client loses network response after submission
CREATE OR REPLACE FUNCTION public.sp_get_workspace_reset_status(
  p_operation_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_op public.workspace_reset_operations%ROWTYPE;
  v_gen bigint;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles WHERE owner_id = v_owner;

  SELECT * INTO v_op
  FROM public.workspace_reset_operations
  WHERE owner_id = v_owner AND operation_id = trim(p_operation_id);

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'completed',
      'operationId', v_op.operation_id,
      'fromGeneration', v_op.from_generation,
      'workspaceGeneration', v_op.to_generation,
      'completedAt', to_char(v_op.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'not_found',
    'operationId', trim(p_operation_id),
    'workspaceGeneration', COALESCE(v_gen, 1)
  );
END;
$$;

-- Generation check wrapper helper invoked at the top of sync_push_batch (to be integrated
-- into sync_push_batch(p_device_id, p_operations, p_expected_generation bigint DEFAULT NULL)
-- and returned as `workspaceGeneration` from sync_bootstrap & sync_pull_changes):
CREATE OR REPLACE FUNCTION public.sp_assert_sync_generation(
  p_owner uuid,
  p_expected_generation bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_current_gen bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sp:workspace:' || p_owner::text));

  SELECT COALESCE(workspace_generation, 1) INTO v_current_gen
  FROM public.user_profiles
  WHERE owner_id = p_owner;
  v_current_gen := COALESCE(v_current_gen, 1);

  -- Older clients omitting p_expected_generation are refused once account has reset (gen > 1)
  IF p_expected_generation IS NULL THEN
    IF v_current_gen > 1 THEN
      RAISE EXCEPTION 'generation_mismatch: client upgrade required after workspace reset (server=%)', v_current_gen
        USING ERRCODE = 'P0001';
    END IF;
    PERFORM set_config('sp.verified_generation', '1', true);
    RETURN 1;
  END IF;

  IF p_expected_generation <> v_current_gen THEN
    RAISE EXCEPTION 'generation_mismatch: stale workspace generation (client=%, server=%)', p_expected_generation, v_current_gen
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM set_config('sp.verified_generation', v_current_gen::text, true);
  RETURN v_current_gen;
END;
$$;

GRANT EXECUTE ON FUNCTION public.sp_prepare_workspace_reset(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_execute_workspace_reset(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_get_workspace_reset_status(text) TO authenticated;
