-- ============================================================================
-- PROPOSED MIGRATION 010 — Installed App Web Push Reminders (No Google Required)
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL AND VAPID KEY CONFIGURATION.
-- ============================================================================
--
-- Security & Reliability Invariants:
-- 1. Opt-in per-device Web Push subscriptions strictly scoped to `auth.uid()`.
-- 2. Durable server-side reminder jobs uniquely keyed by:
--    `(owner_id, workspace_generation, block_id, block_revision, remind_at_ms, subscription_id)`
--    so duplicate deliveries are impossible even across retries or multiple workers.
-- 3. `show_title_on_lockscreen` defaults to `false` (privacy-safe lock-screen alerts).
-- 4. Workspace reset (`workspace_generation` increment) automatically expires all
--    prior-generation push jobs and detaches prior-generation device subscriptions.
-- 5. Worker claim/completion RPCs are strictly `service_role`-only (revoked from
--    PUBLIC, anon, authenticated).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  device_id text NOT NULL CHECK (char_length(device_id) BETWEEN 1 AND 128),
  endpoint text NOT NULL CHECK (endpoint LIKE 'https://%'),
  p256dh text NOT NULL CHECK (char_length(p256dh) BETWEEN 16 AND 512),
  auth_secret text NOT NULL CHECK (char_length(auth_secret) BETWEEN 8 AND 256),
  user_agent text,
  show_title_on_lockscreen boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  retire_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, endpoint)
);

CREATE INDEX IF NOT EXISTS push_subscriptions_owner_active_idx
  ON public.push_subscriptions (owner_id, active)
  WHERE active = true;

CREATE TABLE IF NOT EXISTS public.push_reminder_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  block_id text NOT NULL CHECK (char_length(block_id) BETWEEN 1 AND 160),
  block_revision bigint NOT NULL DEFAULT 1 CHECK (block_revision >= 0),
  remind_at_ms bigint NOT NULL CHECK (remind_at_ms > 0),
  start_at_ms bigint NOT NULL CHECK (start_at_ms > 0),
  block_date date NOT NULL,
  block_title text NOT NULL DEFAULT '',
  subscription_id uuid NOT NULL REFERENCES public.push_subscriptions(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'claimed', 'delivered', 'expired', 'cancelled', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  claimed_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, workspace_generation, block_id, block_revision, remind_at_ms, subscription_id)
);

CREATE INDEX IF NOT EXISTS push_reminder_jobs_due_idx
  ON public.push_reminder_jobs (status, remind_at_ms ASC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS push_reminder_jobs_owner_block_idx
  ON public.push_reminder_jobs (owner_id, block_id, status);

-- Strict table permissions & RLS
REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.push_reminder_jobs FROM PUBLIC, anon, authenticated;

-- Authenticated owners may read ONLY their own active device rows (without secrets exposed via RPC)
GRANT SELECT (endpoint,active,show_title_on_lockscreen) ON public.push_subscriptions TO authenticated;
GRANT ALL ON TABLE public.push_subscriptions TO service_role;
GRANT ALL ON TABLE public.push_reminder_jobs TO service_role;

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.push_reminder_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_reminder_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS push_subscriptions_select_own ON public.push_subscriptions;
CREATE POLICY push_subscriptions_select_own
  ON public.push_subscriptions FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

-- RPC 1: Register or update per-device Web Push subscription for current owner
CREATE OR REPLACE FUNCTION public.sp_register_push_subscription(
  p_device_id text,
  p_endpoint text,
  p_p256dh text,
  p_auth_secret text,
  p_user_agent text DEFAULT NULL,
  p_show_title_on_lockscreen boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_gen bigint := 1;
  v_sub_id uuid;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_endpoint IS NULL OR p_endpoint NOT LIKE 'https://%' THEN
    RAISE EXCEPTION 'HTTPS push endpoint is required' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles WHERE owner_id = v_owner;
  v_gen := COALESCE(v_gen, 1);

  -- Detach this endpoint from any other account on the same shared device (account switch safety!)
  UPDATE public.push_subscriptions
  SET active = false, retired_at = now(), retire_reason = 'account_switched', updated_at = now()
  WHERE endpoint = p_endpoint AND owner_id <> v_owner AND active = true;

  INSERT INTO public.push_subscriptions (
    owner_id, device_id, endpoint, p256dh, auth_secret, user_agent, show_title_on_lockscreen, active, workspace_generation, retired_at, retire_reason, last_seen_at
  ) VALUES (
    v_owner, trim(p_device_id), p_endpoint, p_p256dh, p_auth_secret, left(COALESCE(p_user_agent, ''), 256),
    COALESCE(p_show_title_on_lockscreen, false), true, v_gen, NULL, NULL, now()
  )
  ON CONFLICT (owner_id, endpoint) DO UPDATE SET
    device_id = EXCLUDED.device_id,
    p256dh = EXCLUDED.p256dh,
    auth_secret = EXCLUDED.auth_secret,
    user_agent = EXCLUDED.user_agent,
    show_title_on_lockscreen = EXCLUDED.show_title_on_lockscreen,
    active = true,
    workspace_generation = v_gen,
    retired_at = NULL,
    retire_reason = NULL,
    last_seen_at = now(),
    updated_at = now()
  RETURNING id INTO v_sub_id;

  RETURN jsonb_build_object(
    'subscriptionId', v_sub_id,
    'active', true,
    'workspaceGeneration', v_gen
  );
END;
$$;

-- RPC 2: Unregister/detach a device subscription on disable, logout, or account switch
CREATE OR REPLACE FUNCTION public.sp_unregister_push_subscription(
  p_endpoint text DEFAULT NULL,
  p_device_id text DEFAULT NULL,
  p_reason text DEFAULT 'user_disabled'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_count integer := 0;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  WITH retired AS (
    UPDATE public.push_subscriptions
    SET active = false,
        retired_at = now(),
        retire_reason = left(COALESCE(NULLIF(p_reason, ''), 'user_disabled'), 64),
        updated_at = now()
    WHERE owner_id = v_owner
      AND active = true
      AND (
        (p_endpoint IS NOT NULL AND endpoint = p_endpoint)
        OR (p_device_id IS NOT NULL AND device_id = p_device_id)
      )
    RETURNING id
  )
  UPDATE public.push_reminder_jobs
  SET status = 'cancelled', last_error = 'subscription_detached', updated_at = now()
  WHERE owner_id = v_owner
    AND subscription_id IN (SELECT id FROM retired)
    AND status = 'pending';

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN jsonb_build_object('detached', true, 'cancelledJobs', v_count);
END;
$$;

-- RPC 3: Schedule durable reminder jobs for canonical future blocks across active subscriptions
CREATE OR REPLACE FUNCTION public.sp_schedule_push_reminders(
  p_reminders jsonb,
  p_expected_generation bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_gen bigint := 1;
  v_item jsonb;
  v_sub record;
  v_scheduled integer := 0;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_reminders IS NULL OR jsonb_typeof(p_reminders) <> 'array' THEN
    RAISE EXCEPTION 'p_reminders must be a JSON array' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles WHERE owner_id = v_owner;
  v_gen := COALESCE(v_gen, 1);

  IF p_expected_generation IS NOT NULL AND p_expected_generation <> v_gen THEN
    RAISE EXCEPTION 'generation_mismatch: stale workspace generation (client=%, server=%)', p_expected_generation, v_gen
      USING ERRCODE = 'P0001';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_reminders)
  LOOP
    -- Cancel prior pending jobs for this block so moves/completions NEVER fire stale alerts
    UPDATE public.push_reminder_jobs
    SET status = 'cancelled', last_error = 'superseded_or_cancelled', updated_at = now()
    WHERE owner_id = v_owner
      AND block_id = v_item->>'blockId'
      AND status = 'pending'
      AND (COALESCE((v_item->>'cancelled')::boolean,false)
        OR block_revision IS DISTINCT FROM (v_item->>'blockRevision')::bigint
        OR remind_at_ms IS DISTINCT FROM (v_item->>'remindAtMs')::bigint);

    IF COALESCE((v_item->>'cancelled')::boolean, false) = false
       AND v_item ? 'remindAtMs'
       AND jsonb_typeof(v_item->'remindAtMs') = 'number' THEN
      FOR v_sub IN
        SELECT id FROM public.push_subscriptions
        WHERE owner_id = v_owner AND active = true AND workspace_generation = v_gen
      LOOP
        INSERT INTO public.push_reminder_jobs (
          owner_id, workspace_generation, block_id, block_revision, remind_at_ms, start_at_ms, block_date, block_title, subscription_id, status
        ) VALUES (
          v_owner,
          v_gen,
          v_item->>'blockId',
          GREATEST(0, COALESCE((v_item->>'blockRevision')::bigint, 1)),
          (v_item->>'remindAtMs')::bigint,
          (v_item->>'startAtMs')::bigint,
          (v_item->>'date')::date,
          left(COALESCE(v_item->>'title', ''), 140),
          v_sub.id,
          'pending'
        )
        ON CONFLICT (owner_id, workspace_generation, block_id, block_revision, remind_at_ms, subscription_id)
        DO UPDATE SET status = 'pending', last_error = NULL, updated_at = now()
        WHERE push_reminder_jobs.status = 'cancelled';
        v_scheduled := v_scheduled + 1;
      END LOOP;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('scheduled', v_scheduled, 'workspaceGeneration', v_gen);
END;
$$;

-- Server-only worker RPCs (service_role ONLY!)
CREATE OR REPLACE FUNCTION public.sp_claim_due_push_jobs(p_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now_ms bigint := (EXTRACT(EPOCH FROM now()) * 1000)::bigint;
  v_safe_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
  v_rows jsonb;
BEGIN
  WITH due AS (
    SELECT j.id
    FROM public.push_reminder_jobs j
    WHERE j.status = 'pending' AND j.remind_at_ms <= v_now_ms
    ORDER BY j.remind_at_ms ASC
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.push_reminder_jobs j
    SET status = 'claimed', claimed_at = now(), attempts = j.attempts + 1, updated_at = now()
    FROM due
    WHERE j.id = due.id
    RETURNING j.*
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'ownerId', c.owner_id,
        'workspaceGeneration', c.workspace_generation,
        'blockId', c.block_id,
        'blockRevision', c.block_revision,
        'remindAtMs', c.remind_at_ms,
        'startAtMs', c.start_at_ms,
        'date', to_char(c.block_date, 'YYYY-MM-DD'),
        'title', c.block_title,
        'subscriptionId', c.subscription_id,
        'endpoint', s.endpoint,
        'p256dh', s.p256dh,
        'authSecret', s.auth_secret,
        'showTitleOnLockScreen', s.show_title_on_lockscreen,
        'subscriptionActive', s.active,
        'currentGeneration', COALESCE(p.workspace_generation, 1)
      )
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM claimed c
  JOIN public.push_subscriptions s ON s.id = c.subscription_id
  LEFT JOIN public.user_profiles p ON p.owner_id = c.owner_id;

  RETURN v_rows;
END;
$$;

CREATE OR REPLACE FUNCTION public.sp_complete_push_job(
  p_job_id uuid,
  p_status text,
  p_error text DEFAULT NULL,
  p_retire_subscription boolean DEFAULT false
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub_id uuid;
BEGIN
  IF p_status NOT IN ('delivered', 'expired', 'cancelled', 'failed') THEN
    RAISE EXCEPTION 'Invalid push job status' USING ERRCODE = '22023';
  END IF;

  UPDATE public.push_reminder_jobs
  SET status = p_status,
      delivered_at = CASE WHEN p_status = 'delivered' THEN now() ELSE delivered_at END,
      last_error = left(COALESCE(p_error, ''), 256),
      updated_at = now()
  WHERE id = p_job_id
  RETURNING subscription_id INTO v_sub_id;

  IF p_retire_subscription AND v_sub_id IS NOT NULL THEN
    UPDATE public.push_subscriptions
    SET active = false, retired_at = now(), retire_reason = left(COALESCE(p_error, 'invalid_subscription'), 64), updated_at = now()
    WHERE id = v_sub_id;

    UPDATE public.push_reminder_jobs
    SET status = 'cancelled', last_error = 'subscription_retired', updated_at = now()
    WHERE subscription_id = v_sub_id AND status = 'pending';
  END IF;
END;
$$;

-- Trigger: workspace reset expires all prior-generation push jobs & detaches subscriptions
CREATE OR REPLACE FUNCTION public.sp_push_on_workspace_reset()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.workspace_generation > 1)
     OR (TG_OP = 'UPDATE' AND NEW.workspace_generation > OLD.workspace_generation) THEN
    UPDATE public.push_reminder_jobs
    SET status = 'expired', last_error = 'workspace_reset', updated_at = now()
    WHERE owner_id = NEW.owner_id
      AND workspace_generation < NEW.workspace_generation
      AND status IN ('pending', 'claimed');

    UPDATE public.push_subscriptions
    SET active = false, retired_at = now(), retire_reason = 'workspace_reset', updated_at = now()
    WHERE owner_id = NEW.owner_id
      AND workspace_generation < NEW.workspace_generation
      AND active = true;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_profiles_push_reset_cleanup ON public.user_profiles;
CREATE TRIGGER user_profiles_push_reset_cleanup
  AFTER INSERT OR UPDATE OF workspace_generation ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.sp_push_on_workspace_reset();

-- Strict privilege lockdown
REVOKE ALL ON FUNCTION public.sp_register_push_subscription(text, text, text, text, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_unregister_push_subscription(text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_schedule_push_reminders(jsonb, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_claim_due_push_jobs(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sp_complete_push_job(uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sp_push_on_workspace_reset() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.sp_register_push_subscription(text, text, text, text, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_unregister_push_subscription(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_schedule_push_reminders(jsonb, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_claim_due_push_jobs(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.sp_complete_push_job(uuid, text, text, boolean) TO service_role;
