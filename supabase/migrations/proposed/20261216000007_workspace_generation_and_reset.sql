-- ============================================================================
-- PROPOSED MIGRATION 007 — Workspace Generation Guard & Atomic Account Reset
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL AND OLDER-CLIENT ROLLOUT VERIFICATION.
-- ============================================================================
--
-- Phase 9.1 release-blocker resolution:
-- 1. Durable per-owner `workspace_generation` (default 1) returned by
--    `sync_bootstrap`, `sync_pull_changes`, and `sync_push_batch`.
-- 2. Single shared per-owner advisory transaction lock
--    (`hashtextextended('sp:workspace:' || v_owner::text, 0)`) acquired by
--    `sync_push_batch`, `sp_execute_workspace_reset`, and direct-write guards.
-- 3. Active `sync_push_batch(p_device_id, p_operations, p_expected_generation DEFAULT NULL)`
--    replaces the 2-arg signature so legacy 2-arg clients work at gen=1 and
--    are rejected with `generation_mismatch` once gen > 1, while legitimate
--    post-reset saves at the current generation succeed cleanly through the
--    direct-write trigger.
-- 4. Server-verified deliberate reauthentication bound to `(owner_id,
--    challenge_id, session_id)` set ONLY by `service_role` via
--    `sp_mark_workspace_reset_reauthenticated` (NEVER trusting JWT `iat`).
-- 5. Review fingerprint hashes BOTH counts AND table revisions/seq so
--    same-count edits invalidate stale reviews.
-- 6. Strict privilege revocation on every internal/privileged helper:
--    NO helper accepting `p_owner` is executable by PUBLIC, anon, or authenticated.
-- ============================================================================

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  ADD COLUMN IF NOT EXISTS last_reset_at timestamptz;

CREATE TABLE IF NOT EXISTS public.workspace_reset_challenges (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  challenge_id text NOT NULL CHECK (char_length(challenge_id) BETWEEN 16 AND 128),
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 8 AND 128),
  session_id text NOT NULL CHECK (char_length(session_id) BETWEEN 1 AND 128),
  expected_generation bigint NOT NULL CHECK (expected_generation >= 1),
  counts_hash text NOT NULL,
  revision_hash text NOT NULL,
  reauth_verified_at timestamptz,
  reauth_session_id text,
  reauth_method text,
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

-- Strict table permissions: authenticated users may ONLY read their own records via RLS.
-- Direct INSERT/UPDATE/DELETE by clients is completely forbidden.
REVOKE ALL ON TABLE public.workspace_reset_challenges FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.workspace_reset_operations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.workspace_reset_challenges TO authenticated;
GRANT SELECT ON TABLE public.workspace_reset_operations TO authenticated;
GRANT ALL ON TABLE public.workspace_reset_challenges TO service_role;
GRANT ALL ON TABLE public.workspace_reset_operations TO service_role;

ALTER TABLE public.workspace_reset_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_reset_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_reset_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_reset_operations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_reset_challenges_select_own ON public.workspace_reset_challenges;
CREATE POLICY workspace_reset_challenges_select_own
  ON public.workspace_reset_challenges FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

DROP POLICY IF EXISTS workspace_reset_operations_select_own ON public.workspace_reset_operations;
CREATE POLICY workspace_reset_operations_select_own
  ON public.workspace_reset_operations FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

-- Drop any legacy unrevoked helper name if present
DROP FUNCTION IF EXISTS public.sp_workspace_reset_counts(uuid);

-- Internal helper: compute owner-scoped counts + revision fingerprint (NEVER callable by clients)
CREATE OR REPLACE FUNCTION public.sp_workspace_reset_state(p_owner uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_gen bigint;
  v_profile_rev bigint;
  v_active_docs bigint;
  v_trashed_docs bigint;
  v_docs_rev_sum bigint;
  v_docs_rev_max bigint;
  v_order_rev bigint;
  v_categories bigint;
  v_cats_rev_sum bigint;
  v_goals bigint;
  v_goals_rev_sum bigint;
  v_targets_rev_sum bigint;
  v_tasks_rev_sum bigint;
  v_entries bigint;
  v_entries_rev_sum bigint;
  v_blocks bigint;
  v_blocks_rev_sum bigint;
  v_mods_rev_sum bigint;
  v_snapshots bigint;
  v_snaps_rev_sum bigint;
  v_completions bigint;
  v_comps_rev_sum bigint;
  v_latest_seq bigint;
  v_counts jsonb;
  v_rev_state jsonb;
BEGIN
  SELECT COALESCE(workspace_generation, 1), COALESCE(revision, 0)
  INTO v_gen, v_profile_rev
  FROM public.user_profiles
  WHERE owner_id = p_owner;
  v_gen := COALESCE(v_gen, 1);
  v_profile_rev := COALESCE(v_profile_rev, 0);

  SELECT
    count(*) FILTER (WHERE deleted_at IS NULL AND trashed_at IS NULL),
    count(*) FILTER (WHERE deleted_at IS NULL AND trashed_at IS NOT NULL),
    COALESCE(SUM(revision), 0),
    COALESCE(MAX(revision), 0)
  INTO v_active_docs, v_trashed_docs, v_docs_rev_sum, v_docs_rev_max
  FROM public.documents WHERE owner_id = p_owner;

  SELECT COALESCE(MAX(revision), 0) INTO v_order_rev
  FROM public.document_orders WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_categories, v_cats_rev_sum
  FROM public.goal_categories WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_goals, v_goals_rev_sum
  FROM public.goals WHERE owner_id = p_owner;

  SELECT COALESCE(SUM(revision), 0) INTO v_targets_rev_sum
  FROM public.goal_targets WHERE owner_id = p_owner;

  SELECT COALESCE(SUM(revision), 0) INTO v_tasks_rev_sum
  FROM public.tasks WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL AND voided_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_entries, v_entries_rev_sum
  FROM public.goal_entries WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_blocks, v_blocks_rev_sum
  FROM public.calendar_blocks WHERE owner_id = p_owner;

  SELECT COALESCE(SUM(revision), 0) INTO v_mods_rev_sum
  FROM public.pinned_modules WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_snapshots, v_snaps_rev_sum
  FROM public.snapshots WHERE owner_id = p_owner;

  SELECT count(*) FILTER (WHERE deleted_at IS NULL), COALESCE(SUM(revision), 0)
  INTO v_completions, v_comps_rev_sum
  FROM public.task_completions WHERE owner_id = p_owner;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = p_owner;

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

  v_rev_state := jsonb_build_object(
    'workspaceGeneration', v_gen,
    'profileRev', v_profile_rev,
    'docsRevSum', v_docs_rev_sum,
    'docsRevMax', v_docs_rev_max,
    'orderRev', v_order_rev,
    'catsRevSum', v_cats_rev_sum,
    'goalsRevSum', v_goals_rev_sum,
    'targetsRevSum', v_targets_rev_sum,
    'tasksRevSum', v_tasks_rev_sum,
    'entriesRevSum', v_entries_rev_sum,
    'blocksRevSum', v_blocks_rev_sum,
    'modsRevSum', v_mods_rev_sum,
    'snapsRevSum', v_snaps_rev_sum,
    'compsRevSum', v_comps_rev_sum,
    'latestSeq', v_latest_seq
  );

  RETURN jsonb_build_object(
    'workspaceGeneration', v_gen,
    'counts', v_counts,
    'countsHash', md5(v_counts::text),
    'revisionHash', md5(v_rev_state::text)
  );
END;
$$;

-- Trigger guard: blocks direct table writes bypassing sync_push_batch once workspace_generation > 1.
-- Legitimate writes inside sync_push_batch set transaction-local `sp.verified_owner` and
-- `sp.verified_generation` after acquiring the shared owner advisory lock, so post-reset saves succeed.
CREATE OR REPLACE FUNCTION public.sp_guard_direct_write_generation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_gen bigint;
  v_verified_gen text := current_setting('sp.verified_generation', true);
  v_verified_owner text := current_setting('sp.verified_owner', true);
BEGIN
  IF current_setting('sp.reset_in_progress', true) = 'on'
     AND current_setting('sp.reset_owner', true) = NEW.owner_id::text THEN
    RETURN NEW;
  END IF;

  -- Serialize direct writes against concurrent reset for the same owner
  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || NEW.owner_id::text, 0));

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles
  WHERE owner_id = NEW.owner_id;
  v_gen := COALESCE(v_gen, 1);

  IF v_gen > 1 THEN
    IF v_verified_owner IS DISTINCT FROM NEW.owner_id::text
       OR v_verified_gen IS DISTINCT FROM v_gen::text THEN
      RAISE EXCEPTION 'generation_mismatch: workspace has been reset; refresh or upgrade client (server=%)', v_gen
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
    'user_profiles',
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
    'snapshots',
    'sync_operations',
    'sync_changes'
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

-- RPC 1: Prepare workspace reset — returns server counts, revision fingerprint & single-use challenge
-- Bound to (owner_id, session_id). Never marks reauthentication satisfied from JWT iat.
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
  v_session_id text := NULLIF(trim(COALESCE(v_jwt->>'session_id', '')), '');
  v_state jsonb;
  v_gen bigint;
  v_challenge_id text;
  v_expires_at timestamptz := now() + interval '5 minutes';
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF v_session_id IS NULL THEN
    RAISE EXCEPTION 'Active authenticated session is required' USING ERRCODE = '42501';
  END IF;

  IF p_operation_id IS NULL OR char_length(trim(p_operation_id)) < 8 THEN
    RAISE EXCEPTION 'Valid operation_id is required' USING ERRCODE = '22023';
  END IF;

  -- Serialize snapshot against concurrent writes for this owner
  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

  v_state := public.sp_workspace_reset_state(v_owner);
  v_gen := (v_state->>'workspaceGeneration')::bigint;
  v_challenge_id := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');

  -- Invalidate prior unused challenges for this owner so only the latest review is valid
  DELETE FROM public.workspace_reset_challenges
  WHERE owner_id = v_owner AND used_at IS NULL;

  INSERT INTO public.workspace_reset_challenges (
    owner_id,
    challenge_id,
    operation_id,
    session_id,
    expected_generation,
    counts_hash,
    revision_hash,
    reauth_verified_at,
    reauth_session_id,
    reauth_method,
    expires_at
  ) VALUES (
    v_owner,
    v_challenge_id,
    trim(p_operation_id),
    v_session_id,
    v_gen,
    v_state->>'countsHash',
    v_state->>'revisionHash',
    NULL,
    NULL,
    NULL,
    v_expires_at
  );

  RETURN jsonb_build_object(
    'challengeId', v_challenge_id,
    'operationId', trim(p_operation_id),
    'workspaceGeneration', v_gen,
    'counts', v_state->'counts',
    'revisionHash', v_state->>'revisionHash',
    'expiresAt', to_char(v_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'reauthRequired', true
  );
END;
$$;

-- Server-only helper invoked exclusively by the verified reauthentication Edge Function
-- (service_role only — revoked from PUBLIC, anon, authenticated).
CREATE OR REPLACE FUNCTION public.sp_mark_workspace_reset_reauthenticated(
  p_owner uuid,
  p_challenge_id text,
  p_session_id text,
  p_method text DEFAULT 'password'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_verified_at timestamptz := now();
  v_updated integer;
BEGIN
  IF p_owner IS NULL OR p_challenge_id IS NULL OR NULLIF(trim(COALESCE(p_session_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Invalid reauthentication binding parameters' USING ERRCODE = '22023';
  END IF;

  IF p_method NOT IN ('password', 'otp', 'reauth_nonce', 'oauth_fresh') THEN
    RAISE EXCEPTION 'Unsupported reauthentication method' USING ERRCODE = '22023';
  END IF;

  UPDATE public.workspace_reset_challenges
  SET reauth_verified_at = v_verified_at,
      reauth_session_id = trim(p_session_id),
      reauth_method = p_method
  WHERE owner_id = p_owner
    AND challenge_id = p_challenge_id
    AND session_id = trim(p_session_id)
    AND used_at IS NULL
    AND expires_at > now();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'Reset challenge not found, expired, or bound to a different session' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'verified', true,
    'challengeId', p_challenge_id,
    'verifiedAt', to_char(v_verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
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
  v_session_id text := NULLIF(trim(COALESCE(v_jwt->>'session_id', '')), '');
  v_challenge public.workspace_reset_challenges%ROWTYPE;
  v_existing_op public.workspace_reset_operations%ROWTYPE;
  v_state jsonb;
  v_current_gen bigint;
  v_next_gen bigint;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF v_session_id IS NULL THEN
    RAISE EXCEPTION 'Active authenticated session is required' USING ERRCODE = '42501';
  END IF;

  IF p_confirmation_phrase IS DISTINCT FROM 'RESET MY DATA' THEN
    RAISE EXCEPTION 'Confirmation phrase mismatch' USING ERRCODE = '22023';
  END IF;

  IF p_operation_id IS NULL OR char_length(trim(p_operation_id)) < 8 THEN
    RAISE EXCEPTION 'Valid operation_id is required' USING ERRCODE = '22023';
  END IF;

  -- Acquire the single shared per-owner workspace lock
  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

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

  IF v_challenge.session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Reset confirmation token is bound to a different session' USING ERRCODE = '42501';
  END IF;

  -- Require explicit server-verified deliberate reauthentication tied to this challenge & session
  IF v_challenge.reauth_verified_at IS NULL
     OR v_challenge.reauth_verified_at < now() - interval '5 minutes'
     OR v_challenge.reauth_session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Recent server-verified reauthentication is required before resetting account data'
      USING ERRCODE = '42501';
  END IF;

  -- Re-check generation, counts, AND revision fingerprint to reject stale or same-count edits
  v_state := public.sp_workspace_reset_state(v_owner);
  v_current_gen := (v_state->>'workspaceGeneration')::bigint;

  IF v_current_gen <> v_challenge.expected_generation THEN
    RAISE EXCEPTION 'Workspace generation changed since review' USING ERRCODE = '40001';
  END IF;

  IF (v_state->>'countsHash') <> v_challenge.counts_hash
     OR (v_state->>'revisionHash') <> v_challenge.revision_hash THEN
    RAISE EXCEPTION 'Workspace data changed since review; refresh and review again' USING ERRCODE = '40001';
  END IF;

  v_next_gen := v_current_gen + 1;

  PERFORM set_config('sp.reset_in_progress', 'on', true);
  PERFORM set_config('sp.reset_owner', v_owner::text, true);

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

-- Drop old 2-arg signature to prevent overload ambiguity with the 3-arg DEFAULT NULL signature.
DROP FUNCTION IF EXISTS public.sync_push_batch(text, jsonb);
DROP FUNCTION IF EXISTS public.sp_assert_sync_generation(uuid, bigint);

-- Active sync_push_batch integrated with shared owner advisory lock & workspace generation guard.
-- Legacy 2-arg clients pass p_expected_generation = NULL: allowed at gen=1, rejected once gen > 1.
CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb,
  p_expected_generation bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_workspace_gen bigint;
  v_op jsonb;
  v_op_id text;
  v_entity_type text;
  v_entity_id text;
  v_action text;
  v_base_rev bigint;
  v_payload jsonb;
  v_existing_op public.sync_operations%ROWTYPE;
  v_existing_rev bigint;
  v_existing_deleted timestamptz;
  v_new_rev bigint;
  v_results jsonb := '[]'::jsonb;
  v_latest_seq bigint := 0;
  v_remote_payload jsonb;
  v_collision_id text;
  v_doc_kind text;
  v_doc_date date;
  v_doc_trashed_at timestamptz;
  v_doc_trashed_date date;
  v_task jsonb;
  v_task_ids text[];
  v_mod jsonb;
  v_mod_ids text[];
  v_comp_key text;
  v_comp_val jsonb;
  v_comp_ids text[];
  v_goal_weekly numeric;
  v_goal_monthly numeric;
  v_cat_id text;
  v_goal_id text;
  v_hist_id text;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_device_id IS NULL OR char_length(trim(p_device_id)) = 0 THEN
    RAISE EXCEPTION 'device_id is required' USING ERRCODE = '22023';
  END IF;

  IF p_operations IS NULL OR jsonb_typeof(p_operations) <> 'array' THEN
    RAISE EXCEPTION 'operations must be a JSON array' USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_operations) > 50 THEN
    RAISE EXCEPTION 'Batch exceeds maximum size of 50 operations' USING ERRCODE = '22023';
  END IF;

  -- Acquire the single shared per-owner workspace lock before verifying generation & writing
  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

  SELECT COALESCE(workspace_generation, 1) INTO v_workspace_gen
  FROM public.user_profiles
  WHERE owner_id = v_owner;
  v_workspace_gen := COALESCE(v_workspace_gen, 1);

  IF p_expected_generation IS NULL THEN
    IF v_workspace_gen > 1 THEN
      RAISE EXCEPTION 'generation_mismatch: client upgrade required after workspace reset (server=%)', v_workspace_gen
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_expected_generation <> v_workspace_gen THEN
    RAISE EXCEPTION 'generation_mismatch: stale workspace generation (client=%, server=%)', p_expected_generation, v_workspace_gen
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM set_config('sp.verified_owner', v_owner::text, true);
  PERFORM set_config('sp.verified_generation', v_workspace_gen::text, true);

  FOR v_op IN SELECT value FROM jsonb_array_elements(p_operations)
  LOOP
    v_op_id := v_op->>'operationId';
    v_entity_type := v_op->>'entityType';
    v_entity_id := v_op->>'entityId';
    v_action := COALESCE(v_op->>'action', 'upsert');
    v_base_rev := CASE
      WHEN v_op ? 'baseRevision' AND jsonb_typeof(v_op->'baseRevision') = 'number'
      THEN (v_op->>'baseRevision')::bigint
      ELSE NULL
    END;
    v_payload := COALESCE(v_op->'payload', '{}'::jsonb);

    IF v_op_id IS NULL OR v_entity_type IS NULL OR v_entity_id IS NULL THEN
      RAISE EXCEPTION 'Malformed operation in batch' USING ERRCODE = '22023';
    END IF;

    -- 1. Idempotency check
    SELECT * INTO v_existing_op
    FROM public.sync_operations
    WHERE owner_id = v_owner AND operation_id = v_op_id;

    IF FOUND THEN
      v_results := v_results || jsonb_build_array(
        jsonb_build_object(
          'operationId', v_op_id,
          'entityType', v_entity_type,
          'entityId', v_entity_id,
          'status', v_existing_op.status,
          'revision', v_existing_op.result_revision,
          'deduplicated', true
        ) || COALESCE(v_existing_op.result_payload, '{}'::jsonb)
      );
      CONTINUE;
    END IF;

    v_existing_rev := NULL;
    v_existing_deleted := NULL;
    v_new_rev := NULL;
    v_remote_payload := NULL;

    -- 2. Entity-specific handling (preserving all 006 invariants)
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, workspace_generation, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
        v_workspace_gen,
        NULL
      )
      ON CONFLICT (owner_id) DO UPDATE SET
        email = COALESCE(EXCLUDED.email, public.user_profiles.email),
        timezone = EXCLUDED.timezone,
        started_date = COALESCE(EXCLUDED.started_date, public.user_profiles.started_date),
        single_content = EXCLUDED.single_content,
        active_document_id = EXCLUDED.active_document_id,
        preferences = EXCLUDED.preferences,
        revision = v_new_rev,
        deleted_at = NULL;

      PERFORM public.sp_record_change(v_owner, 'profile', v_owner::text, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'document_order' THEN
      SELECT revision INTO v_existing_rev FROM public.document_orders WHERE owner_id = v_owner;
      v_new_rev := COALESCE(v_existing_rev, 0) + 1;

      INSERT INTO public.document_orders (owner_id, ordered_ids, revision, deleted_at)
      VALUES (
        v_owner,
        ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'orderedIds', '[]'::jsonb))),
        v_new_rev,
        NULL
      )
      ON CONFLICT (owner_id) DO UPDATE SET
        ordered_ids = EXCLUDED.ordered_ids,
        revision = v_new_rev,
        deleted_at = NULL;

      PERFORM public.sp_record_change(v_owner, 'document_order', 'order', 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'document' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.documents WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        v_remote_payload := jsonb_build_object(
          'conflictKind', CASE WHEN v_existing_deleted IS NOT NULL THEN 'delete_conflict' ELSE 'edit_conflict' END,
          'remoteRevision', v_existing_rev,
          'remotePayload', public.sp_build_document_payload(v_owner, v_entity_id)
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_action = 'delete' THEN
        v_new_rev := COALESCE(v_existing_rev, 0) + 1;
        IF v_existing_rev IS NOT NULL THEN
          UPDATE public.documents
          SET deleted_at = now(),
              content = '',
              title = NULL,
              retained_blocks = '{}'::jsonb,
              schedule_dates = '{}'::jsonb,
              schedule_instants = '{}'::jsonb,
              revision = v_new_rev
          WHERE owner_id = v_owner AND id = v_entity_id;

          UPDATE public.tasks
          SET deleted_at = now(), title = '', revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.pinned_modules
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.task_completions
          SET deleted_at = now(), title = '', original_line = NULL, section = NULL, revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND id LIKE ('doc:' || v_entity_id || ':%') AND deleted_at IS NULL;
        END IF;

        DELETE FROM public.sync_changes
        WHERE owner_id = v_owner AND entity_type = 'document'
          AND entity_id = v_entity_id AND action = 'upsert';
        UPDATE public.sync_operations SET result_payload = result_payload - 'remotePayload'
        WHERE owner_id = v_owner AND entity_type = 'document'
          AND result_payload #>> '{remotePayload,id}' = v_entity_id;
        PERFORM public.sp_record_change(v_owner, 'document', v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id, 'deletedAt', now()), v_op_id, p_device_id);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, 'delete', 'applied', v_new_rev);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
        );
      ELSE
        v_doc_trashed_at := CASE
          WHEN v_payload ? 'trashedAt' AND jsonb_typeof(v_payload->'trashedAt') = 'number'
          THEN to_timestamp((v_payload->>'trashedAt')::double precision / 1000.0)
          ELSE NULL
        END;
        v_doc_trashed_date := CASE
          WHEN NULLIF(v_payload->>'trashedDateKey', '') IS NOT NULL
          THEN (v_payload->>'trashedDateKey')::date
          ELSE NULL
        END;
        v_doc_date := CASE
          WHEN v_doc_trashed_at IS NULL AND NULLIF(v_payload->>'dateKey', '') IS NOT NULL
          THEN (v_payload->>'dateKey')::date
          ELSE NULL
        END;
        v_doc_kind := CASE WHEN v_doc_date IS NOT NULL THEN 'daily' ELSE 'regular' END;

        IF v_doc_kind = 'daily' AND v_doc_trashed_at IS NULL THEN
          SELECT id INTO v_collision_id
          FROM public.documents
          WHERE owner_id = v_owner AND kind = 'daily' AND date_key = v_doc_date
            AND deleted_at IS NULL AND trashed_at IS NULL AND id <> v_entity_id
          LIMIT 1;

          IF v_collision_id IS NOT NULL THEN
            SELECT revision INTO v_existing_rev FROM public.documents WHERE owner_id = v_owner AND id = v_collision_id;
            v_remote_payload := jsonb_build_object(
              'conflictKind', 'date_collision',
              'remoteRevision', v_existing_rev,
              'remotePayload', public.sp_build_document_payload(v_owner, v_collision_id)
            );
            INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
            VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
            v_results := v_results || jsonb_build_array(
              jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
            );
            CONTINUE;
          END IF;
        END IF;

        v_new_rev := COALESCE(v_existing_rev, 0) + 1;
        INSERT INTO public.documents (
          owner_id, id, kind, title, date_key, content, pinned, last_modified_ms,
          trashed_at, trashed_date_key,
          schedule_dates, schedule_instants, retained_blocks, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_doc_kind,
          NULLIF(v_payload->>'title', ''),
          v_doc_date,
          COALESCE(v_payload->>'content', ''),
          CASE WHEN v_doc_trashed_at IS NOT NULL THEN false ELSE COALESCE((v_payload->>'pinned')::boolean, false) END,
          COALESCE((v_payload->>'lastModified')::bigint, (EXTRACT(EPOCH FROM now()) * 1000)::bigint),
          v_doc_trashed_at,
          v_doc_trashed_date,
          COALESCE(v_payload->'scheduleDates', '{}'::jsonb),
          COALESCE(v_payload->'scheduleInstants', '{}'::jsonb),
          COALESCE(v_payload->'retainedBlocks', '{}'::jsonb),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          kind = EXCLUDED.kind,
          title = EXCLUDED.title,
          date_key = EXCLUDED.date_key,
          content = EXCLUDED.content,
          pinned = EXCLUDED.pinned,
          last_modified_ms = EXCLUDED.last_modified_ms,
          trashed_at = EXCLUDED.trashed_at,
          trashed_date_key = EXCLUDED.trashed_date_key,
          schedule_dates = EXCLUDED.schedule_dates,
          schedule_instants = EXCLUDED.schedule_instants,
          retained_blocks = EXCLUDED.retained_blocks,
          revision = v_new_rev,
          deleted_at = NULL;

        v_task_ids := ARRAY[]::text[];
        FOR v_task IN SELECT value FROM jsonb_array_elements(COALESCE(v_payload->'tasks', '[]'::jsonb))
        LOOP
          v_task_ids := array_append(v_task_ids, v_task->>'id');
          SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_task->>'categoryId', '');
          SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_task->>'goalId', '');

          INSERT INTO public.tasks (
            owner_id, id, document_id, title, checked, anchor_from, indent, category_id, goal_id, revision, deleted_at
          ) VALUES (
            v_owner,
            v_task->>'id',
            v_entity_id,
            COALESCE(v_task->>'title', ''),
            COALESCE((v_task->>'checked')::boolean, false),
            GREATEST(0, COALESCE((v_task->>'from')::integer, 0)),
            GREATEST(0, COALESCE((v_task->>'indent')::integer, 0)),
            v_cat_id,
            v_goal_id,
            v_new_rev,
            NULL
          )
          ON CONFLICT (owner_id, id) DO UPDATE SET
            document_id = EXCLUDED.document_id,
            title = EXCLUDED.title,
            checked = EXCLUDED.checked,
            anchor_from = EXCLUDED.anchor_from,
            indent = EXCLUDED.indent,
            category_id = EXCLUDED.category_id,
            goal_id = EXCLUDED.goal_id,
            revision = v_new_rev,
            deleted_at = NULL;
        END LOOP;

        UPDATE public.tasks
        SET deleted_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_task_ids));

        v_mod_ids := ARRAY[]::text[];
        FOR v_mod IN SELECT value FROM jsonb_array_elements(COALESCE(v_payload->'modules', '[]'::jsonb))
        LOOP
          IF COALESCE((v_mod->>'pinned')::boolean, false) THEN
            v_mod_ids := array_append(v_mod_ids, v_mod->>'id');
            SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_mod->>'categoryId', '');
            SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_mod->>'goalId', '');

            INSERT INTO public.pinned_modules (
              owner_id, id, document_id, anchor_at, kind, category_id, goal_id, collapsed, period, revision, deleted_at
            ) VALUES (
              v_owner,
              v_mod->>'id',
              v_entity_id,
              GREATEST(0, COALESCE((v_mod->>'at')::integer, 0)),
              v_mod->>'kind',
              v_cat_id,
              v_goal_id,
              COALESCE((v_mod->>'collapsed')::boolean, false),
              NULLIF(v_mod->>'period', ''),
              v_new_rev,
              NULL
            )
            ON CONFLICT (owner_id, id) DO UPDATE SET
              document_id = EXCLUDED.document_id,
              anchor_at = EXCLUDED.anchor_at,
              kind = EXCLUDED.kind,
              category_id = EXCLUDED.category_id,
              goal_id = EXCLUDED.goal_id,
              collapsed = EXCLUDED.collapsed,
              period = EXCLUDED.period,
              revision = v_new_rev,
              deleted_at = NULL;
          END IF;
        END LOOP;

        UPDATE public.pinned_modules
        SET deleted_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_mod_ids));

        v_comp_ids := ARRAY[]::text[];
        FOR v_comp_key, v_comp_val IN SELECT key, value FROM jsonb_each(COALESCE(v_payload->'completed', '{}'::jsonb))
        LOOP
          v_comp_ids := array_append(v_comp_ids, 'doc:' || v_entity_id || ':' || v_comp_key);
          SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_comp_val->>'categoryId', '');
          SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_comp_val->>'goalId', '');

          INSERT INTO public.task_completions (
            owner_id, id, document_id, task_id, title, category_id, goal_id, earned_date, completed_at, reversed_at, revision, deleted_at
          ) VALUES (
            v_owner,
            'doc:' || v_entity_id || ':' || v_comp_key,
            v_entity_id,
            v_comp_key,
            COALESCE(v_comp_val->>'title', ''),
            v_cat_id,
            v_goal_id,
            (v_comp_val->>'date')::date,
            now(),
            NULL,
            v_new_rev,
            NULL
          )
          ON CONFLICT (owner_id, id) DO UPDATE SET
            title = EXCLUDED.title,
            category_id = EXCLUDED.category_id,
            goal_id = EXCLUDED.goal_id,
            earned_date = EXCLUDED.earned_date,
            reversed_at = NULL,
            revision = v_new_rev,
            deleted_at = NULL;
        END LOOP;

        UPDATE public.task_completions
        SET reversed_at = now(), revision = v_new_rev
        WHERE owner_id = v_owner
          AND document_id = v_entity_id
          AND id LIKE ('doc:' || v_entity_id || ':%')
          AND reversed_at IS NULL
          AND deleted_at IS NULL
          AND NOT (id = ANY(v_comp_ids));

        PERFORM public.sp_record_change(
          v_owner,
          'document',
          v_entity_id,
          'upsert',
          v_new_rev,
          public.sp_build_document_payload(v_owner, v_entity_id),
          v_op_id,
          p_device_id
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, 'upsert', 'applied', v_new_rev);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
        );
      END IF;

    ELSIF v_entity_type = 'goal_category' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goal_categories WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goal_categories SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.goal_categories (owner_id, id, name, alias, sort_order, revision, deleted_at)
        VALUES (v_owner, v_entity_id, v_payload->>'name', v_payload->>'alias', COALESCE((v_payload->>'sortOrder')::integer, 0), v_new_rev, NULL)
        ON CONFLICT (owner_id, id) DO UPDATE SET
          name = EXCLUDED.name,
          alias = EXCLUDED.alias,
          sort_order = EXCLUDED.sort_order,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'goal' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NULL AND v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        SELECT jsonb_build_object(
          'conflictKind', 'edit_conflict', 'remoteRevision', revision,
          'remotePayload', jsonb_build_object('id', id, 'categoryId', category_id, 'name', name,
            'alias', alias, 'method', method, 'unit', unit, 'weekly', weekly_target,
            'monthly', monthly_target, 'targetHistory', target_history, 'archived', archived_at IS NOT NULL)
        ) INTO v_remote_payload FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(jsonb_build_object('operationId', v_op_id,
          'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload);
        CONTINUE;
      END IF;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goals SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND goal_id = v_entity_id AND deleted_at IS NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        IF NOT (v_payload ? 'targetHistory') OR v_payload->'targetHistory' = 'null'::jsonb THEN
          SELECT target_history INTO v_remote_payload FROM public.goals
          WHERE owner_id = v_owner AND id = v_entity_id;
          IF v_remote_payload IS NOT NULL THEN
            v_payload := jsonb_set(v_payload, '{targetHistory}', v_remote_payload);
          END IF;
        END IF;
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, target_history, archived_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_payload->>'categoryId',
          v_payload->>'name',
          v_payload->>'alias',
          v_payload->>'method',
          v_payload->>'unit',
          v_goal_weekly,
          v_goal_monthly,
          NULLIF(v_payload->'targetHistory', 'null'::jsonb),
          CASE WHEN COALESCE((v_payload->>'archived')::boolean, false) THEN now() ELSE NULL END,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          name = EXCLUDED.name,
          alias = EXCLUDED.alias,
          method = EXCLUDED.method,
          unit = EXCLUDED.unit,
          weekly_target = EXCLUDED.weekly_target,
          monthly_target = EXCLUDED.monthly_target,
          target_history = EXCLUDED.target_history,
          archived_at = EXCLUDED.archived_at,
          revision = v_new_rev,
          deleted_at = NULL;

        IF v_goal_weekly IS NOT NULL THEN
          INSERT INTO public.goal_targets (owner_id, id, goal_id, cadence, target_amount, revision, deleted_at)
          VALUES (v_owner, v_entity_id || ':weekly', v_entity_id, 'weekly', v_goal_weekly, v_new_rev, NULL)
          ON CONFLICT (owner_id, id) DO UPDATE SET target_amount = EXCLUDED.target_amount, revision = v_new_rev, deleted_at = NULL;
        ELSE
          UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id || ':weekly' AND deleted_at IS NULL;
        END IF;

        IF v_goal_monthly IS NOT NULL THEN
          INSERT INTO public.goal_targets (owner_id, id, goal_id, cadence, target_amount, revision, deleted_at)
          VALUES (v_owner, v_entity_id || ':monthly', v_entity_id, 'monthly', v_goal_monthly, v_new_rev, NULL)
          ON CONFLICT (owner_id, id) DO UPDATE SET target_amount = EXCLUDED.target_amount, revision = v_new_rev, deleted_at = NULL;
        ELSE
          UPDATE public.goal_targets SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id || ':monthly' AND deleted_at IS NULL;
        END IF;

        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'goal_entry' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goal_entries WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.goal_entries SET deleted_at = now(), voided_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        SELECT category_id INTO v_cat_id FROM public.goals WHERE owner_id = v_owner AND id = v_payload->>'goalId';
        INSERT INTO public.goal_entries (
          owner_id, id, goal_id, category_id, task_id, earned_date, amount, source, voided_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_payload->>'goalId',
          v_cat_id,
          NULLIF(v_payload->>'taskId', ''),
          (v_payload->>'date')::date,
          (v_payload->>'amount')::numeric,
          CASE WHEN NULLIF(v_payload->>'taskId', '') IS NOT NULL THEN 'task' ELSE 'manual' END,
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          goal_id = EXCLUDED.goal_id,
          category_id = EXCLUDED.category_id,
          task_id = EXCLUDED.task_id,
          earned_date = EXCLUDED.earned_date,
          amount = EXCLUDED.amount,
          voided_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'calendar_block' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.calendar_blocks WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      IF v_existing_rev IS NOT NULL AND v_base_rev IS NOT NULL AND v_existing_rev > v_base_rev THEN
        SELECT jsonb_strip_nulls(jsonb_build_object(
          'id', id, 'taskId', task_id, 'title', title, 'date', to_char(date_key, 'YYYY-MM-DD'),
          'start', start_minute, 'end', end_minute, 'startAt', start_at_ms, 'endAt', end_at_ms, 'zone', timezone
        )) INTO v_remote_payload
        FROM public.calendar_blocks WHERE owner_id = v_owner AND id = v_entity_id;

        v_remote_payload := jsonb_build_object(
          'conflictKind', CASE WHEN v_existing_deleted IS NOT NULL THEN 'delete_conflict' ELSE 'edit_conflict' END,
          'remoteRevision', v_existing_rev,
          'remotePayload', v_remote_payload
        );
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'conflict', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'conflict', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.calendar_blocks SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.calendar_blocks (
          owner_id, id, task_id, title, date_key, start_minute, end_minute, start_at_ms, end_at_ms, timezone, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'taskId', ''),
          COALESCE(v_payload->>'title', ''),
          (v_payload->>'date')::date,
          (v_payload->>'start')::integer,
          (v_payload->>'end')::integer,
          CASE WHEN v_payload ? 'startAt' AND jsonb_typeof(v_payload->'startAt') = 'number' THEN (v_payload->>'startAt')::bigint ELSE NULL END,
          CASE WHEN v_payload ? 'endAt' AND jsonb_typeof(v_payload->'endAt') = 'number' THEN (v_payload->>'endAt')::bigint ELSE NULL END,
          NULLIF(v_payload->>'zone', ''),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          task_id = EXCLUDED.task_id,
          title = EXCLUDED.title,
          date_key = EXCLUDED.date_key,
          start_minute = EXCLUDED.start_minute,
          end_minute = EXCLUDED.end_minute,
          start_at_ms = EXCLUDED.start_at_ms,
          end_at_ms = EXCLUDED.end_at_ms,
          timezone = EXCLUDED.timezone,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'snapshot' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.snapshots WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.snapshots SET deleted_at = now(), content = '', revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.snapshots (owner_id, id, document_id, content, char_count, captured_at, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'documentId', ''),
          COALESCE(v_payload->>'content', ''),
          GREATEST(0, COALESCE((v_payload->>'charCount')::integer, char_length(COALESCE(v_payload->>'content', '')))),
          COALESCE(NULLIF(v_payload->>'timestamp', '')::timestamptz, now()),
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          content = EXCLUDED.content,
          char_count = EXCLUDED.char_count,
          captured_at = EXCLUDED.captured_at,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'completed_task' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.task_completions WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.task_completions SET deleted_at = now(), reversed_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.task_completions (
          owner_id, id, task_identifier, title, original_line, section, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          COALESCE(NULLIF(v_payload->>'taskIdentifier', ''), v_entity_id),
          COALESCE(v_payload->>'content', ''),
          v_payload->>'originalLine',
          NULLIF(v_payload->>'section', ''),
          COALESCE(NULLIF(substring(v_payload->>'completedAt' FROM 1 FOR 10), '')::date, CURRENT_DATE),
          COALESCE(NULLIF(v_payload->>'completedAt', '')::timestamptz, now()),
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          title = EXCLUDED.title,
          original_line = EXCLUDED.original_line,
          section = EXCLUDED.section,
          completed_at = EXCLUDED.completed_at,
          reversed_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'upsert', v_new_rev, v_payload, v_op_id, p_device_id);
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSIF v_entity_type = 'historical_activity' THEN
      v_hist_id := 'hist:' || v_entity_id;
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.task_completions WHERE owner_id = v_owner AND id = v_hist_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      IF v_action = 'delete' THEN
        UPDATE public.task_completions SET deleted_at = now(), reversed_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_hist_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        SELECT id INTO v_cat_id FROM public.goal_categories WHERE owner_id = v_owner AND id = NULLIF(v_payload->>'categoryId', '');
        SELECT id INTO v_goal_id FROM public.goals WHERE owner_id = v_owner AND id = NULLIF(v_payload->>'goalId', '');

        INSERT INTO public.task_completions (
          owner_id, id, document_id, task_id, title, original_line, section, category_id, goal_id, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_hist_id,
          NULL,
          v_entity_id,
          '',
          NULL,
          NULL,
          v_cat_id,
          v_goal_id,
          (v_payload->>'date')::date,
          now(),
          NULL,
          v_new_rev,
          NULL
        )
        ON CONFLICT (owner_id, id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          goal_id = EXCLUDED.goal_id,
          earned_date = EXCLUDED.earned_date,
          title = '',
          original_line = NULL,
          section = NULL,
          reversed_at = NULL,
          revision = v_new_rev,
          deleted_at = NULL;

        PERFORM public.sp_record_change(
          v_owner,
          v_entity_type,
          v_entity_id,
          'upsert',
          v_new_rev,
          jsonb_strip_nulls(jsonb_build_object(
            'id', v_entity_id,
            'date', v_payload->>'date',
            'categoryId', v_cat_id,
            'goalId', v_goal_id
          )),
          v_op_id,
          p_device_id
        );
      END IF;

      INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
      VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'applied', v_new_rev);
      v_results := v_results || jsonb_build_array(
        jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
      );

    ELSE
      RAISE EXCEPTION 'Unsupported entity type: %', v_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes
  WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'results', v_results,
    'latestSeq', v_latest_seq,
    'workspaceGeneration', v_workspace_gen,
    'serverTime', now()
  );
END;
$$;

-- Return workspaceGeneration in sync_pull_changes
CREATE OR REPLACE FUNCTION public.sync_pull_changes(
  p_after_seq bigint DEFAULT 0,
  p_limit integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_safe_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 100), 200));
  v_changes jsonb;
  v_next_seq bigint;
  v_latest_seq bigint;
  v_count integer;
  v_workspace_gen bigint;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_workspace_gen
  FROM public.user_profiles
  WHERE owner_id = v_owner;
  v_workspace_gen := COALESCE(v_workspace_gen, 1);

  WITH page AS (
    SELECT seq, entity_type, entity_id, action, revision, payload, operation_id, device_id, created_at
    FROM public.sync_changes
    WHERE owner_id = v_owner AND seq > COALESCE(p_after_seq, 0)
    ORDER BY seq ASC
    LIMIT v_safe_limit
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'seq', seq,
          'entityType', entity_type,
          'entityId', entity_id,
          'action', action,
          'revision', revision,
          'payload', payload,
          'operationId', operation_id,
          'deviceId', device_id,
          'createdAt', created_at
        )
        ORDER BY seq ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(MAX(seq), COALESCE(p_after_seq, 0)),
    COUNT(*)
  INTO v_changes, v_next_seq, v_count
  FROM page;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes
  WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'changes', v_changes,
    'nextSeq', v_next_seq,
    'hasMore', v_next_seq < v_latest_seq AND v_count = v_safe_limit,
    'latestSeq', v_latest_seq,
    'workspaceGeneration', v_workspace_gen,
    'serverTime', now()
  );
END;
$$;

-- Return workspaceGeneration in sync_bootstrap
CREATE OR REPLACE FUNCTION public.sync_bootstrap()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_profile jsonb;
  v_documents jsonb;
  v_order text[];
  v_categories jsonb;
  v_goals jsonb;
  v_entries jsonb;
  v_blocks jsonb;
  v_snapshots jsonb;
  v_completed jsonb;
  v_historical jsonb;
  v_revisions jsonb;
  v_tombstones jsonb;
  v_latest_seq bigint := 0;
  v_workspace_gen bigint := 1;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_workspace_gen
  FROM public.user_profiles
  WHERE owner_id = v_owner;
  v_workspace_gen := COALESCE(v_workspace_gen, 1);

  SELECT jsonb_strip_nulls(jsonb_build_object(
    'email', email,
    'timezone', timezone,
    'startedDate', CASE WHEN started_date IS NOT NULL THEN to_char(started_date, 'YYYY-MM-DD') ELSE NULL END,
    'singleContent', single_content,
    'activeDocumentId', active_document_id,
    'preferences', preferences,
    'revision', revision
  ))
  INTO v_profile
  FROM public.user_profiles
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(public.sp_build_document_payload(v_owner, d.id) ORDER BY d.created_at ASC, d.id ASC),
    '[]'::jsonb
  )
  INTO v_documents
  FROM public.documents d
  WHERE d.owner_id = v_owner AND d.deleted_at IS NULL;

  SELECT ordered_ids INTO v_order
  FROM public.document_orders
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'name', name, 'alias', alias, 'revision', revision
      ))
      ORDER BY sort_order ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_categories
  FROM public.goal_categories
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'categoryId', category_id, 'name', name, 'alias', alias,
        'targetHistory', target_history, 'method', method, 'unit', unit, 'weekly', weekly_target, 'monthly', monthly_target,
        'archived', CASE WHEN archived_at IS NOT NULL THEN true ELSE NULL END,
        'revision', revision
      ))
      ORDER BY sort_order ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_goals
  FROM public.goals
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'goalId', goal_id, 'date', to_char(earned_date, 'YYYY-MM-DD'),
        'amount', amount, 'taskId', task_id, 'revision', revision
      ))
      ORDER BY earned_date ASC, created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_entries
  FROM public.goal_entries
  WHERE owner_id = v_owner AND deleted_at IS NULL AND voided_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'taskId', task_id, 'title', title, 'date', to_char(date_key, 'YYYY-MM-DD'),
        'start', start_minute, 'end', end_minute, 'startAt', start_at_ms, 'endAt', end_at_ms,
        'zone', timezone, 'revision', revision
      ))
      ORDER BY date_key ASC, start_minute ASC
    ),
    '[]'::jsonb
  )
  INTO v_blocks
  FROM public.calendar_blocks
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'timestamp', captured_at, 'content', content, 'charCount', char_count,
        'documentId', document_id, 'revision', revision
      ))
      ORDER BY captured_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_snapshots
  FROM public.snapshots
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'content', title, 'completedAt', completed_at,
        'originalLine', COALESCE(original_line, '- [x] ' || title),
        'taskIdentifier', COALESCE(task_identifier, id),
        'section', section, 'revision', revision
      ))
      ORDER BY completed_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_completed
  FROM public.task_completions
  WHERE owner_id = v_owner
    AND id NOT LIKE 'doc:%'
    AND id NOT LIKE 'hist:%'
    AND deleted_at IS NULL
    AND reversed_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', COALESCE(task_id, substring(id FROM 6)),
        'date', to_char(earned_date, 'YYYY-MM-DD'),
        'categoryId', category_id,
        'goalId', goal_id,
        'revision', revision
      ))
      ORDER BY earned_date ASC, id ASC
    ),
    '[]'::jsonb
  )
  INTO v_historical
  FROM public.task_completions
  WHERE owner_id = v_owner
    AND id LIKE 'hist:%'
    AND deleted_at IS NULL
    AND reversed_at IS NULL;

  SELECT COALESCE(jsonb_object_agg(k, rev), '{}'::jsonb) INTO v_revisions
  FROM (
    SELECT 'document:' || id AS k, revision AS rev FROM public.documents WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal_category:' || id, revision FROM public.goal_categories WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal:' || id, revision FROM public.goals WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'goal_entry:' || id, revision FROM public.goal_entries WHERE owner_id = v_owner AND deleted_at IS NULL AND voided_at IS NULL
    UNION ALL
    SELECT 'calendar_block:' || id, revision FROM public.calendar_blocks WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'snapshot:' || id, revision FROM public.snapshots WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND id NOT LIKE 'hist:%' AND deleted_at IS NULL AND reversed_at IS NULL
    UNION ALL
    SELECT 'historical_activity:' || COALESCE(task_id, substring(id FROM 6)), revision FROM public.task_completions WHERE owner_id = v_owner AND id LIKE 'hist:%' AND deleted_at IS NULL AND reversed_at IS NULL
    UNION ALL
    SELECT 'document_order:order', revision FROM public.document_orders WHERE owner_id = v_owner AND deleted_at IS NULL
    UNION ALL
    SELECT 'profile:' || owner_id::text, revision FROM public.user_profiles WHERE owner_id = v_owner AND deleted_at IS NULL
  ) live_revs;

  SELECT COALESCE(jsonb_object_agg(k, rev), '{}'::jsonb) INTO v_tombstones
  FROM (
    SELECT 'document:' || id AS k, revision AS rev FROM public.documents WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal_category:' || id, revision FROM public.goal_categories WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal:' || id, revision FROM public.goals WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'goal_entry:' || id, revision FROM public.goal_entries WHERE owner_id = v_owner AND (deleted_at IS NOT NULL OR voided_at IS NOT NULL)
    UNION ALL
    SELECT 'calendar_block:' || id, revision FROM public.calendar_blocks WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'snapshot:' || id, revision FROM public.snapshots WHERE owner_id = v_owner AND deleted_at IS NOT NULL
    UNION ALL
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND id NOT LIKE 'hist:%' AND (deleted_at IS NOT NULL OR reversed_at IS NOT NULL)
    UNION ALL
    SELECT 'historical_activity:' || COALESCE(task_id, substring(id FROM 6)), revision FROM public.task_completions WHERE owner_id = v_owner AND id LIKE 'hist:%' AND (deleted_at IS NOT NULL OR reversed_at IS NOT NULL)
  ) dead_revs;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'profile', v_profile,
    'documents', v_documents,
    'documentOrder', COALESCE(to_jsonb(v_order), '[]'::jsonb),
    'goalCategories', v_categories,
    'goals', v_goals,
    'goalEntries', v_entries,
    'calendarBlocks', v_blocks,
    'snapshots', v_snapshots,
    'completedTasks', v_completed,
    'historicalActivity', v_historical,
    'revisions', v_revisions,
    'tombstones', v_tombstones,
    'latestSeq', v_latest_seq,
    'workspaceGeneration', v_workspace_gen,
    'serverTime', now()
  );
END;
$$;

-- Strict privilege lockdown: revoke PUBLIC/anon/authenticated from ALL internal & privileged helpers
REVOKE ALL ON FUNCTION public.sp_workspace_reset_state(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sp_guard_direct_write_generation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sp_mark_workspace_reset_reauthenticated(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sp_prepare_workspace_reset(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_execute_workspace_reset(text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_get_workspace_reset_status(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_pull_changes(bigint, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_bootstrap() FROM PUBLIC, anon;

-- Grant ONLY authenticated owner entry points + service_role reauth marker
GRANT EXECUTE ON FUNCTION public.sp_mark_workspace_reset_reauthenticated(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sp_prepare_workspace_reset(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_execute_workspace_reset(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_get_workspace_reset_status(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_pull_changes(bigint, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_bootstrap() TO authenticated;
