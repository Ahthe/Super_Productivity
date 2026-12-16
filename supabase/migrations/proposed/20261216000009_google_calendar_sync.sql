-- ============================================================================
-- PROPOSED MIGRATION 009 — Google Calendar One-Way Mirroring & Reminders
-- STATUS: PROPOSED FOR REVIEW ONLY — DO NOT APPLY TO PRODUCTION WITHOUT
--         EXPLICIT OWNER APPROVAL AND OAUTH/KMS CONFIGURATION.
-- ============================================================================
--
-- Security & Architecture Invariants:
-- 1. Refresh tokens are stored ONLY in `public.google_calendar_credentials`,
--    encrypted with server-side AES-256-GCM key, with ZERO permissions for
--    `PUBLIC`, `anon`, or `authenticated` (strictly `service_role` only).
-- 2. OAuth PKCE/state rows live in `public.google_calendar_oauth_states`
--    (strictly `service_role` only, short-lived, single-use, owner-bound).
-- 3. Scoped strictly to `calendar.app.created` dedicated secondary calendar.
-- 4. Durable job queue `public.google_calendar_jobs` keyed by owner,
--    workspace_generation, block_id, and block_revision supports coalescing,
--    idempotent insert recovery, stale-job expiry, and workspace-reset cleanup.
-- 5. Additive nullable `reminder_minutes` on `public.calendar_blocks`
--    (-1 = explicit Off, NULL = inherit default, 0/5/10/15/30 = minutes).
-- ============================================================================

ALTER TABLE public.calendar_blocks
  ADD COLUMN IF NOT EXISTS reminder_minutes integer
  CHECK (reminder_minutes IS NULL OR reminder_minutes IN (-1, 0, 5, 10, 15, 30));

-- 1. Owner-visible connection metadata & reminder settings (NO tokens here!)
CREATE TABLE IF NOT EXISTS public.google_calendar_connections (
  owner_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'connected', 'reconnect_required')),
  google_account_email text,
  google_calendar_id text,
  google_calendar_summary text NOT NULL DEFAULT 'Super Productivity',
  default_reminder_minutes integer CHECK (default_reminder_minutes IS NULL OR default_reminder_minutes IN (0, 5, 10, 15, 30)),
  private_titles boolean NOT NULL DEFAULT false,
  alert_channel text NOT NULL DEFAULT 'google' CHECK (alert_channel IN ('google', 'push', 'both')),
  keep_events_on_disconnect boolean NOT NULL DEFAULT true,
  workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Server-only encrypted OAuth credentials (ZERO browser access!)
CREATE TABLE IF NOT EXISTS public.google_calendar_credentials (
  owner_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  encrypted_refresh_token text NOT NULL,
  encrypted_access_token text,
  access_token_expires_at timestamptz,
  encryption_iv text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  scope text NOT NULL CHECK (scope = 'https://www.googleapis.com/auth/calendar.app.created'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Server-only short-lived PKCE & state verification records
CREATE TABLE IF NOT EXISTS public.google_calendar_oauth_states (
  state_token text PRIMARY KEY CHECK (char_length(state_token) BETWEEN 24 AND 128),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  code_verifier text NOT NULL,
  redirect_uri text NOT NULL,
  default_reminder_minutes integer CHECK (default_reminder_minutes IS NULL OR default_reminder_minutes IN (0, 5, 10, 15, 30)),
  private_titles boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Stable mapping between one Super Productivity block and one Google Calendar event
CREATE TABLE IF NOT EXISTS public.google_calendar_event_links (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  block_id text NOT NULL CHECK (char_length(block_id) BETWEEN 1 AND 160),
  google_event_id text NOT NULL,
  last_synced_revision bigint NOT NULL DEFAULT 0,
  last_synced_hash text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleted')),
  workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, block_id)
);

-- 5. Transactional durable outbox for Google Calendar mirroring
CREATE TABLE IF NOT EXISTS public.google_calendar_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_generation bigint NOT NULL DEFAULT 1 CHECK (workspace_generation >= 1),
  block_id text NOT NULL CHECK (char_length(block_id) BETWEEN 1 AND 160),
  block_revision bigint NOT NULL DEFAULT 1 CHECK (block_revision >= 0),
  action text NOT NULL CHECK (action IN ('upsert', 'delete')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'done', 'stale', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS google_calendar_jobs_pending_idx
  ON public.google_calendar_jobs (status, next_retry_at ASC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS google_calendar_jobs_owner_block_idx
  ON public.google_calendar_jobs (owner_id, block_id, created_at DESC);

-- Strict permissions & RLS lockdown
REVOKE ALL ON TABLE public.google_calendar_connections FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.google_calendar_credentials FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.google_calendar_oauth_states FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.google_calendar_event_links FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.google_calendar_jobs FROM PUBLIC, anon, authenticated;

-- Authenticated owners may only SELECT their own connection status via RLS; mutations go via validated RPCs
GRANT SELECT ON TABLE public.google_calendar_connections TO authenticated;
GRANT ALL ON TABLE public.google_calendar_connections TO service_role;
GRANT ALL ON TABLE public.google_calendar_credentials TO service_role;
GRANT ALL ON TABLE public.google_calendar_oauth_states TO service_role;
GRANT ALL ON TABLE public.google_calendar_event_links TO service_role;
GRANT ALL ON TABLE public.google_calendar_jobs TO service_role;

ALTER TABLE public.google_calendar_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_oauth_states FORCE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_event_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_event_links FORCE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.google_calendar_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gcal_connections_select_own ON public.google_calendar_connections;
CREATE POLICY gcal_connections_select_own
  ON public.google_calendar_connections FOR SELECT TO authenticated
  USING (auth.uid() = owner_id);

-- Owner-scoped RPC: update reminder/privacy preferences & enqueue re-sync if connected
CREATE OR REPLACE FUNCTION public.sp_update_google_calendar_settings(
  p_default_reminder_minutes integer DEFAULT NULL,
  p_private_titles boolean DEFAULT false,
  p_alert_channel text DEFAULT 'google',
  p_keep_events_on_disconnect boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_gen bigint := 1;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_default_reminder_minutes IS NOT NULL AND p_default_reminder_minutes NOT IN (0, 5, 10, 15, 30) THEN
    RAISE EXCEPTION 'Invalid reminder minutes' USING ERRCODE = '22023';
  END IF;

  IF p_alert_channel NOT IN ('google', 'push', 'both') THEN
    RAISE EXCEPTION 'Invalid alert channel' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles WHERE owner_id = v_owner;
  v_gen := COALESCE(v_gen, 1);

  INSERT INTO public.google_calendar_connections (
    owner_id, status, default_reminder_minutes, private_titles, alert_channel, keep_events_on_disconnect, workspace_generation
  ) VALUES (
    v_owner, 'disconnected', p_default_reminder_minutes, COALESCE(p_private_titles, false), p_alert_channel, COALESCE(p_keep_events_on_disconnect, true), v_gen
  )
  ON CONFLICT (owner_id) DO UPDATE SET
    default_reminder_minutes = EXCLUDED.default_reminder_minutes,
    private_titles = EXCLUDED.private_titles,
    alert_channel = EXCLUDED.alert_channel,
    keep_events_on_disconnect = EXCLUDED.keep_events_on_disconnect,
    updated_at = now();

  RETURN jsonb_build_object(
    'ok', true,
    'defaultReminderMinutes', p_default_reminder_minutes,
    'privateTitles', COALESCE(p_private_titles, false),
    'alertChannel', p_alert_channel
  );
END;
$$;

-- Owner-scoped RPC: transactionally queue canonical schedule diffs for mirroring
CREATE OR REPLACE FUNCTION public.sp_enqueue_google_calendar_jobs(
  p_jobs jsonb,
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
  v_conn public.google_calendar_connections%ROWTYPE;
  v_item jsonb;
  v_queued integer := 0;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_jobs IS NULL OR jsonb_typeof(p_jobs) <> 'array' THEN
    RAISE EXCEPTION 'p_jobs must be a JSON array' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || v_owner::text, 0));

  SELECT COALESCE(workspace_generation, 1) INTO v_gen
  FROM public.user_profiles WHERE owner_id = v_owner;
  v_gen := COALESCE(v_gen, 1);

  IF p_expected_generation IS NOT NULL AND p_expected_generation <> v_gen THEN
    RAISE EXCEPTION 'generation_mismatch: stale workspace generation (client=%, server=%)', p_expected_generation, v_gen
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_conn
  FROM public.google_calendar_connections
  WHERE owner_id = v_owner;

  IF NOT FOUND OR v_conn.status <> 'connected' THEN
    RETURN jsonb_build_object('queued', 0, 'status', COALESCE(v_conn.status, 'disconnected'));
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_jobs)
  LOOP
    -- Mark prior pending jobs for the same block stale to coalesce cleanly
    UPDATE public.google_calendar_jobs
    SET status = 'stale', updated_at = now()
    WHERE owner_id = v_owner
      AND block_id = v_item->>'blockId'
      AND status = 'pending';

    INSERT INTO public.google_calendar_jobs (
      owner_id, workspace_generation, block_id, block_revision, action, payload, status
    ) VALUES (
      v_owner,
      v_gen,
      v_item->>'blockId',
      GREATEST(0, COALESCE((v_item->>'blockRevision')::bigint, 1)),
      CASE WHEN (v_item->>'action') = 'delete' THEN 'delete' ELSE 'upsert' END,
      COALESCE(v_item->'payload', '{}'::jsonb),
      'pending'
    );
    v_queued := v_queued + 1;
  END LOOP;

  RETURN jsonb_build_object('queued', v_queued, 'workspaceGeneration', v_gen);
END;
$$;

-- Trigger: when workspace_generation increments (account reset), automatically expire all
-- prior-generation pending jobs and enqueue cleanup deletes for active mirrored events.
CREATE OR REPLACE FUNCTION public.sp_gcal_on_workspace_reset()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.workspace_generation > 1)
     OR (TG_OP = 'UPDATE' AND NEW.workspace_generation > OLD.workspace_generation) THEN
    UPDATE public.google_calendar_jobs
    SET status = 'stale', last_error = 'workspace_reset', updated_at = now()
    WHERE owner_id = NEW.owner_id
      AND workspace_generation < NEW.workspace_generation
      AND status IN ('pending', 'processing');

    -- Queue delete jobs at the new generation for any active mirrored events from the wiped workspace
    INSERT INTO public.google_calendar_jobs (
      owner_id, workspace_generation, block_id, block_revision, action, payload, status
    )
    SELECT
      l.owner_id,
      NEW.workspace_generation,
      l.block_id,
      l.last_synced_revision + 1,
      'delete',
      jsonb_build_object('reason', 'workspace_reset'),
      'pending'
    FROM public.google_calendar_event_links l
    WHERE l.owner_id = NEW.owner_id AND l.state = 'active';

    UPDATE public.google_calendar_connections
    SET workspace_generation = NEW.workspace_generation, updated_at = now()
    WHERE owner_id = NEW.owner_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_profiles_gcal_reset_cleanup ON public.user_profiles;
CREATE TRIGGER user_profiles_gcal_reset_cleanup
  AFTER INSERT OR UPDATE OF workspace_generation ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.sp_gcal_on_workspace_reset();

-- Privilege lockdown on all functions
REVOKE ALL ON FUNCTION public.sp_update_google_calendar_settings(integer, boolean, text, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_enqueue_google_calendar_jobs(jsonb, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_gcal_on_workspace_reset() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.sp_update_google_calendar_settings(integer, boolean, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_enqueue_google_calendar_jobs(jsonb, bigint) TO authenticated;
