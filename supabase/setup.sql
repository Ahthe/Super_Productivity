-- Super Productivity — Complete Supabase SQL Setup (Phases 6B & 6C)
-- Paste and run this entire script once in Supabase Dashboard -> SQL Editor.
-- Equivalently, run supabase/migrations/20261214000001..000003 in order.

-- Super Productivity — Phase 6B Migration 001: Normalized Schema, Constraints & Indexes
-- Compatible with Supabase PostgreSQL (free tier).
-- Preserves existing stable string/UUID entity IDs while enforcing auth.uid() UUID ownership.

CREATE OR REPLACE FUNCTION public.sp_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- 1. User profiles and preferences
CREATE TABLE IF NOT EXISTS public.user_profiles (
  owner_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  timezone text NOT NULL DEFAULT 'UTC',
  started_date date,
  single_content text NOT NULL DEFAULT '',
  active_document_id text,
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- 2. Documents and daily pages
CREATE TABLE IF NOT EXISTS public.documents (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  kind text NOT NULL CHECK (kind IN ('daily', 'regular')),
  title text,
  date_key date,
  content text NOT NULL DEFAULT '',
  pinned boolean NOT NULL DEFAULT false,
  last_modified_ms bigint NOT NULL DEFAULT (EXTRACT(EPOCH FROM now()) * 1000)::bigint,
  schedule_dates jsonb NOT NULL DEFAULT '{}'::jsonb,
  schedule_instants jsonb NOT NULL DEFAULT '{}'::jsonb,
  retained_blocks jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT documents_kind_date_check CHECK (
    (kind = 'daily' AND date_key IS NOT NULL)
    OR (kind = 'regular' AND date_key IS NULL)
  )
);

-- Enforce strictly one live daily page per user per date
CREATE UNIQUE INDEX IF NOT EXISTS documents_unique_live_daily_idx
  ON public.documents (owner_id, date_key)
  WHERE kind = 'daily' AND date_key IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS documents_owner_updated_idx
  ON public.documents (owner_id, updated_at DESC);

-- 3. Document ordering
CREATE TABLE IF NOT EXISTS public.document_orders (
  owner_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  ordered_ids text[] NOT NULL DEFAULT '{}'::text[],
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- 4. Goal categories
CREATE TABLE IF NOT EXISTS public.goal_categories (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  name text NOT NULL CHECK (char_length(trim(name)) > 0),
  alias text NOT NULL CHECK (char_length(trim(alias)) > 0),
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS goal_categories_unique_live_alias_idx
  ON public.goal_categories (owner_id, lower(alias))
  WHERE deleted_at IS NULL;

-- 5. Goals
CREATE TABLE IF NOT EXISTS public.goals (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  category_id text NOT NULL,
  name text NOT NULL CHECK (char_length(trim(name)) > 0),
  alias text NOT NULL CHECK (char_length(trim(alias)) > 0),
  method text NOT NULL CHECK (method IN ('Completion', 'Quantity', 'Duration', 'Consistency')),
  unit text NOT NULL CHECK (char_length(trim(unit)) > 0),
  weekly_target numeric CHECK (weekly_target IS NULL OR weekly_target > 0),
  monthly_target numeric CHECK (monthly_target IS NULL OR monthly_target > 0),
  sort_order integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT goals_owner_category_fk
    FOREIGN KEY (owner_id, category_id)
    REFERENCES public.goal_categories (owner_id, id)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS goals_unique_live_alias_idx
  ON public.goals (owner_id, lower(alias))
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS goals_owner_category_idx
  ON public.goals (owner_id, category_id);

-- 6. Goal targets (normalized weekly/monthly target records supporting future effective-period versioning)
CREATE TABLE IF NOT EXISTS public.goal_targets (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  goal_id text NOT NULL,
  cadence text NOT NULL CHECK (cadence IN ('weekly', 'monthly')),
  target_amount numeric NOT NULL CHECK (target_amount > 0),
  effective_period_start date NOT NULL DEFAULT DATE '1970-01-01',
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT goal_targets_owner_goal_fk
    FOREIGN KEY (owner_id, goal_id)
    REFERENCES public.goals (owner_id, id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS goal_targets_unique_active_idx
  ON public.goal_targets (owner_id, goal_id, cadence, effective_period_start)
  WHERE deleted_at IS NULL;

-- 7. Tasks anchored inside documents
CREATE TABLE IF NOT EXISTS public.tasks (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  document_id text NOT NULL,
  title text NOT NULL DEFAULT '',
  checked boolean NOT NULL DEFAULT false,
  anchor_from integer NOT NULL DEFAULT 0 CHECK (anchor_from >= 0),
  indent integer NOT NULL DEFAULT 0 CHECK (indent >= 0),
  category_id text,
  goal_id text,
  flushed boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT tasks_owner_document_fk
    FOREIGN KEY (owner_id, document_id)
    REFERENCES public.documents (owner_id, id)
    ON DELETE CASCADE,
  CONSTRAINT tasks_owner_category_fk
    FOREIGN KEY (owner_id, category_id)
    REFERENCES public.goal_categories (owner_id, id)
    ON DELETE SET NULL,
  CONSTRAINT tasks_owner_goal_fk
    FOREIGN KEY (owner_id, goal_id)
    REFERENCES public.goals (owner_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS tasks_owner_document_idx
  ON public.tasks (owner_id, document_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS tasks_owner_goal_idx
  ON public.tasks (owner_id, goal_id)
  WHERE goal_id IS NOT NULL AND deleted_at IS NULL;

-- 8. Task completion history (document completions + legacy completed-task history)
CREATE TABLE IF NOT EXISTS public.task_completions (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  document_id text,
  task_id text,
  task_identifier text,
  title text NOT NULL DEFAULT '',
  original_line text,
  section text,
  category_id text,
  goal_id text,
  earned_date date NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT task_completions_owner_document_fk
    FOREIGN KEY (owner_id, document_id)
    REFERENCES public.documents (owner_id, id)
    ON DELETE SET NULL,
  CONSTRAINT task_completions_owner_category_fk
    FOREIGN KEY (owner_id, category_id)
    REFERENCES public.goal_categories (owner_id, id)
    ON DELETE SET NULL,
  CONSTRAINT task_completions_owner_goal_fk
    FOREIGN KEY (owner_id, goal_id)
    REFERENCES public.goals (owner_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS task_completions_owner_date_idx
  ON public.task_completions (owner_id, earned_date DESC)
  WHERE deleted_at IS NULL AND reversed_at IS NULL;

CREATE INDEX IF NOT EXISTS task_completions_owner_document_idx
  ON public.task_completions (owner_id, document_id)
  WHERE document_id IS NOT NULL;

-- 9. Goal progress entries
CREATE TABLE IF NOT EXISTS public.goal_entries (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  goal_id text NOT NULL,
  category_id text,
  task_id text,
  earned_date date NOT NULL,
  amount numeric NOT NULL CHECK (amount > 0),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'task', 'import')),
  voided_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT goal_entries_owner_goal_fk
    FOREIGN KEY (owner_id, goal_id)
    REFERENCES public.goals (owner_id, id)
    ON DELETE CASCADE,
  CONSTRAINT goal_entries_owner_category_fk
    FOREIGN KEY (owner_id, category_id)
    REFERENCES public.goal_categories (owner_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS goal_entries_owner_goal_date_idx
  ON public.goal_entries (owner_id, goal_id, earned_date DESC)
  WHERE deleted_at IS NULL AND voided_at IS NULL;

CREATE INDEX IF NOT EXISTS goal_entries_owner_date_idx
  ON public.goal_entries (owner_id, earned_date DESC)
  WHERE deleted_at IS NULL AND voided_at IS NULL;

-- 10. Calendar blocks
CREATE TABLE IF NOT EXISTS public.calendar_blocks (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  task_id text,
  title text NOT NULL DEFAULT '',
  date_key date NOT NULL,
  start_minute integer NOT NULL CHECK (start_minute >= 0 AND start_minute < 1440),
  end_minute integer NOT NULL CHECK (end_minute > start_minute AND end_minute <= start_minute + 1440),
  start_at_ms bigint,
  end_at_ms bigint,
  timezone text,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id)
);

CREATE INDEX IF NOT EXISTS calendar_blocks_owner_date_idx
  ON public.calendar_blocks (owner_id, date_key)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS calendar_blocks_owner_task_idx
  ON public.calendar_blocks (owner_id, task_id)
  WHERE task_id IS NOT NULL AND deleted_at IS NULL;

-- 11. Pinned modules
CREATE TABLE IF NOT EXISTS public.pinned_modules (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  document_id text NOT NULL,
  anchor_at integer NOT NULL DEFAULT 0 CHECK (anchor_at >= 0),
  kind text NOT NULL CHECK (kind IN ('heatmap', 'dashboard', 'calendar', 'progress')),
  category_id text,
  goal_id text,
  collapsed boolean NOT NULL DEFAULT false,
  period text CHECK (period IS NULL OR period IN ('weekly', 'monthly')),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT pinned_modules_owner_document_fk
    FOREIGN KEY (owner_id, document_id)
    REFERENCES public.documents (owner_id, id)
    ON DELETE CASCADE,
  CONSTRAINT pinned_modules_owner_category_fk
    FOREIGN KEY (owner_id, category_id)
    REFERENCES public.goal_categories (owner_id, id)
    ON DELETE SET NULL,
  CONSTRAINT pinned_modules_owner_goal_fk
    FOREIGN KEY (owner_id, goal_id)
    REFERENCES public.goals (owner_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS pinned_modules_owner_document_idx
  ON public.pinned_modules (owner_id, document_id)
  WHERE deleted_at IS NULL;

-- 12. Snapshots
CREATE TABLE IF NOT EXISTS public.snapshots (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
  document_id text,
  content text NOT NULL DEFAULT '',
  char_count integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  captured_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (owner_id, id),
  CONSTRAINT snapshots_owner_document_fk
    FOREIGN KEY (owner_id, document_id)
    REFERENCES public.documents (owner_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS snapshots_owner_captured_idx
  ON public.snapshots (owner_id, captured_at DESC)
  WHERE deleted_at IS NULL;

-- 13. Sync operations (idempotency ledger)
CREATE TABLE IF NOT EXISTS public.sync_operations (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 1 AND 160),
  device_id text NOT NULL CHECK (char_length(device_id) BETWEEN 1 AND 128),
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('upsert', 'delete')),
  status text NOT NULL CHECK (status IN ('applied', 'conflict', 'rejected')),
  result_revision bigint,
  result_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, operation_id)
);

CREATE INDEX IF NOT EXISTS sync_operations_owner_created_idx
  ON public.sync_operations (owner_id, created_at DESC);

-- 14. Sync changes (ordered per-owner change stream for pull & Realtime)
CREATE TABLE IF NOT EXISTS public.sync_changes (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('upsert', 'delete')),
  revision bigint NOT NULL CHECK (revision >= 1),
  payload jsonb,
  operation_id text,
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sync_changes_owner_seq_idx
  ON public.sync_changes (owner_id, seq ASC);

-- Attach updated_at touch triggers to all mutable entity tables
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
    'snapshots'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', tbl || '_touch_updated_at', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sp_touch_updated_at()',
      tbl || '_touch_updated_at',
      tbl
    );
  END LOOP;
END;
$$;

-- Super Productivity — Phase 6B Migration 002: Row Level Security & Owner Enforcement
-- Never trust client-supplied owner_id; enforce auth.uid() across every user-owned table.

CREATE OR REPLACE FUNCTION public.sp_enforce_owner_id()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.owner_id IS NOT NULL AND NEW.owner_id <> v_uid THEN
      RAISE EXCEPTION 'Cross-account owner_id is forbidden' USING ERRCODE = '42501';
    END IF;
    NEW.owner_id := v_uid;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.owner_id <> v_uid OR NEW.owner_id <> v_uid THEN
      RAISE EXCEPTION 'Cannot modify owner_id or another user record' USING ERRCODE = '42501';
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
    -- Lock down anonymous access; authenticated users access only via RLS
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', tbl);

    -- Enable and force RLS
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    -- Enforce owner_id trigger so client-supplied owner_id can never spoof another account
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', tbl || '_enforce_owner_id', tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sp_enforce_owner_id()',
      tbl || '_enforce_owner_id',
      tbl
    );

    -- SELECT policy
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_select_own', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (auth.uid() = owner_id)',
      tbl || '_select_own',
      tbl
    );

    -- INSERT policy (WITH CHECK)
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_insert_own', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (auth.uid() = owner_id)',
      tbl || '_insert_own',
      tbl
    );

    -- UPDATE policy (USING + WITH CHECK)
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_update_own', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (auth.uid() = owner_id) WITH CHECK (auth.uid() = owner_id)',
      tbl || '_update_own',
      tbl
    );

    -- DELETE policy
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_delete_own', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (auth.uid() = owner_id)',
      tbl || '_delete_own',
      tbl
    );
  END LOOP;
END;
$$;

-- Super Productivity — Phase 6B Migration 003: Transactional Sync RPCs & Realtime
-- All RPC functions run as SECURITY INVOKER so PostgreSQL RLS and auth.uid() are always enforced.

-- Helper: reconstruct full client Document payload from normalized tables
CREATE OR REPLACE FUNCTION public.sp_build_document_payload(p_owner uuid, p_doc_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_doc public.documents%ROWTYPE;
  v_tasks jsonb;
  v_modules jsonb;
  v_completed jsonb;
BEGIN
  SELECT * INTO v_doc
  FROM public.documents
  WHERE owner_id = p_owner AND id = p_doc_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', t.id,
          'title', t.title,
          'checked', t.checked,
          'from', t.anchor_from,
          'indent', t.indent,
          'categoryId', t.category_id,
          'goalId', t.goal_id
        )
      )
      ORDER BY t.anchor_from ASC, t.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM public.tasks t
  WHERE t.owner_id = p_owner AND t.document_id = p_doc_id AND t.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', m.id,
          'at', m.anchor_at,
          'kind', m.kind,
          'categoryId', m.category_id,
          'goalId', m.goal_id,
          'pinned', true,
          'collapsed', m.collapsed,
          'period', m.period
        )
      )
      ORDER BY m.anchor_at ASC, m.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_modules
  FROM public.pinned_modules m
  WHERE m.owner_id = p_owner AND m.document_id = p_doc_id AND m.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_object_agg(
      c.task_id,
      jsonb_strip_nulls(
        jsonb_build_object(
          'date', to_char(c.earned_date, 'YYYY-MM-DD'),
          'title', c.title,
          'categoryId', c.category_id,
          'goalId', c.goal_id
        )
      )
    ),
    '{}'::jsonb
  )
  INTO v_completed
  FROM public.task_completions c
  WHERE c.owner_id = p_owner
    AND c.document_id = p_doc_id
    AND c.task_id IS NOT NULL
    AND c.deleted_at IS NULL
    AND c.reversed_at IS NULL;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'id', v_doc.id,
      'content', v_doc.content,
      'lastModified', v_doc.last_modified_ms,
      'dateKey', CASE WHEN v_doc.date_key IS NOT NULL THEN to_char(v_doc.date_key, 'YYYY-MM-DD') ELSE NULL END,
      'title', v_doc.title,
      'pinned', v_doc.pinned,
      'scheduleDates', v_doc.schedule_dates,
      'scheduleInstants', v_doc.schedule_instants,
      'retainedBlocks', v_doc.retained_blocks,
      'tasks', v_tasks,
      'modules', v_modules,
      'completed', v_completed,
      'revision', v_doc.revision,
      'deletedAt', v_doc.deleted_at
    )
  );
END;
$$;

-- Helper: append a single ordered sync_changes event
CREATE OR REPLACE FUNCTION public.sp_record_change(
  p_owner uuid,
  p_entity_type text,
  p_entity_id text,
  p_action text,
  p_revision bigint,
  p_payload jsonb,
  p_operation_id text,
  p_device_id text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_seq bigint;
BEGIN
  INSERT INTO public.sync_changes (
    owner_id, entity_type, entity_id, action, revision, payload, operation_id, device_id
  ) VALUES (
    p_owner, p_entity_type, p_entity_id, p_action, p_revision, p_payload, p_operation_id, p_device_id
  )
  RETURNING seq INTO v_seq;
  RETURN v_seq;
END;
$$;

-- Transactional bounded-batch push with idempotency, conflict detection & anti-resurrection
CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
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

    -- 2. Entity-specific handling
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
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

      -- Prevent stale resurrection of deleted documents
      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      -- Optimistic concurrency check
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
          SET deleted_at = now(), revision = v_new_rev
          WHERE owner_id = v_owner AND id = v_entity_id;

          UPDATE public.tasks
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.pinned_modules
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;
        END IF;

        PERFORM public.sp_record_change(v_owner, 'document', v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id, 'deletedAt', now()), v_op_id, p_device_id);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, 'delete', 'applied', v_new_rev);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'applied', 'revision', v_new_rev)
        );
      ELSE
        v_doc_date := CASE WHEN NULLIF(v_payload->>'dateKey', '') IS NOT NULL THEN (v_payload->>'dateKey')::date ELSE NULL END;
        v_doc_kind := CASE WHEN v_doc_date IS NOT NULL THEN 'daily' ELSE 'regular' END;

        -- Enforce one daily page per user per date with graceful conflict reporting
        IF v_doc_kind = 'daily' THEN
          SELECT id INTO v_collision_id
          FROM public.documents
          WHERE owner_id = v_owner AND kind = 'daily' AND date_key = v_doc_date AND deleted_at IS NULL AND id <> v_entity_id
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
          schedule_dates, schedule_instants, retained_blocks, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          v_doc_kind,
          NULLIF(v_payload->>'title', ''),
          v_doc_date,
          COALESCE(v_payload->>'content', ''),
          COALESCE((v_payload->>'pinned')::boolean, false),
          COALESCE((v_payload->>'lastModified')::bigint, (EXTRACT(EPOCH FROM now()) * 1000)::bigint),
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
          schedule_dates = EXCLUDED.schedule_dates,
          schedule_instants = EXCLUDED.schedule_instants,
          retained_blocks = EXCLUDED.retained_blocks,
          revision = v_new_rev,
          deleted_at = NULL;

        -- Sync normalized tasks for this document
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

        -- Sync normalized pinned_modules for this document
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

        -- Sync document task_completions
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
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, archived_at, revision, deleted_at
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
          archived_at = EXCLUDED.archived_at,
          revision = v_new_rev,
          deleted_at = NULL;

        -- Keep normalized goal_targets table in sync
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
        UPDATE public.snapshots SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.snapshots (owner_id, id, document_id, content, char_count, captured_at, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'documentId', ''),
          COALESCE(v_payload->>'content', ''),
          GREATEST(0, COALESCE((v_payload->>'charCount')::integer, char_length(COALESCE(v_payload->>'content', '')))),
          COALESCE((v_payload->>'timestamp')::timestamptz, now()),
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
          owner_id, id, task_id, task_identifier, title, original_line, section, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'taskIdentifier', ''),
          NULLIF(v_payload->>'taskIdentifier', ''),
          COALESCE(v_payload->>'content', ''),
          NULLIF(v_payload->>'originalLine', ''),
          NULLIF(v_payload->>'section', ''),
          COALESCE(NULLIF(substring(v_payload->>'completedAt' FROM 1 FOR 10), '')::date, CURRENT_DATE),
          COALESCE((v_payload->>'completedAt')::timestamptz, now()),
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

    ELSE
      RAISE EXCEPTION 'Unsupported entityType: %', v_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'serverTime', now(),
    'latestSeq', v_latest_seq,
    'results', v_results
  );
END;
$$;

-- Incremental ordered pull for recovery & cross-device convergence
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
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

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
    'serverTime', now()
  );
END;
$$;

-- Initial cloud workspace snapshot for new devices (e.g., phone signing in while laptop is off)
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
  v_order jsonb;
  v_categories jsonb;
  v_goals jsonb;
  v_entries jsonb;
  v_blocks jsonb;
  v_snapshots jsonb;
  v_completed jsonb;
  v_revisions jsonb := '{}'::jsonb;
  v_tombstones jsonb := '{}'::jsonb;
  v_latest_seq bigint := 0;
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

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

  SELECT COALESCE(to_jsonb(ordered_ids), '[]'::jsonb)
  INTO v_order
  FROM public.document_orders
  WHERE owner_id = v_owner AND deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object('id', id, 'name', name, 'alias', alias, 'revision', revision)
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
        'id', id,
        'categoryId', category_id,
        'name', name,
        'alias', alias,
        'method', method,
        'unit', unit,
        'weekly', weekly_target,
        'monthly', monthly_target,
        'archived', archived_at IS NOT NULL,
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
        'id', id,
        'goalId', goal_id,
        'date', to_char(earned_date, 'YYYY-MM-DD'),
        'amount', amount,
        'taskId', task_id,
        'revision', revision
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
        'id', id,
        'taskId', task_id,
        'title', title,
        'date', to_char(date_key, 'YYYY-MM-DD'),
        'start', start_minute,
        'end', end_minute,
        'startAt', start_at_ms,
        'endAt', end_at_ms,
        'zone', timezone,
        'revision', revision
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
        'id', id,
        'timestamp', captured_at,
        'content', content,
        'charCount', char_count,
        'documentId', document_id,
        'revision', revision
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
        'id', id,
        'content', title,
        'completedAt', completed_at,
        'originalLine', COALESCE(original_line, '- [x] ' || title),
        'taskIdentifier', COALESCE(task_identifier, id),
        'section', section,
        'revision', revision
      ))
      ORDER BY completed_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_completed
  FROM public.task_completions
  WHERE owner_id = v_owner
    AND id NOT LIKE 'doc:%'
    AND deleted_at IS NULL
    AND reversed_at IS NULL;

  -- Build revision and tombstone maps so clients have exact base revisions from bootstrap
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
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND deleted_at IS NULL AND reversed_at IS NULL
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
    SELECT 'completed_task:' || id, revision FROM public.task_completions WHERE owner_id = v_owner AND id NOT LIKE 'doc:%' AND (deleted_at IS NOT NULL OR reversed_at IS NOT NULL)
  ) dead_revs;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'profile', v_profile,
    'documents', v_documents,
    'documentOrder', COALESCE(v_order, '[]'::jsonb),
    'goalCategories', v_categories,
    'goals', v_goals,
    'goalEntries', v_entries,
    'calendarBlocks', v_blocks,
    'snapshots', v_snapshots,
    'completedTasks', v_completed,
    'revisions', v_revisions,
    'tombstones', v_tombstones,
    'latestSeq', v_latest_seq,
    'serverTime', now()
  );
END;
$$;

-- Restrict RPC execution strictly to authenticated users
REVOKE ALL ON FUNCTION public.sp_build_document_payload(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sp_record_change(uuid, text, text, text, bigint, jsonb, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_pull_changes(bigint, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_bootstrap() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sp_build_document_payload(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sp_record_change(uuid, text, text, text, bigint, jsonb, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_pull_changes(bigint, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_bootstrap() TO authenticated;

-- Enable Supabase Realtime notifications for the ordered sync_changes stream
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'sync_changes'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.sync_changes;
    END IF;
  END IF;
END;
$$;



-- Super Productivity — Phase 6.5E Migration 004: Reversible Document Trash & Recovery
-- Adds recoverable trash metadata to public.documents without destroying prior migrations.
-- Preserves SECURITY INVOKER and PostgreSQL RLS enforcement on every RPC.

ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS trashed_at timestamptz,
  ADD COLUMN IF NOT EXISTS trashed_date_key date;

-- Enforce strictly one LIVE (non-deleted, non-trashed) daily page per user per date.
DROP INDEX IF EXISTS public.documents_unique_live_daily_idx;
CREATE UNIQUE INDEX documents_unique_live_daily_idx
  ON public.documents (owner_id, date_key)
  WHERE kind = 'daily' AND date_key IS NOT NULL AND deleted_at IS NULL AND trashed_at IS NULL;

-- Update document payload builder to include trashedAt (epoch ms) and trashedDateKey
CREATE OR REPLACE FUNCTION public.sp_build_document_payload(p_owner uuid, p_doc_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_doc public.documents%ROWTYPE;
  v_tasks jsonb;
  v_modules jsonb;
  v_completed jsonb;
BEGIN
  SELECT * INTO v_doc
  FROM public.documents
  WHERE owner_id = p_owner AND id = p_doc_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', t.id,
          'title', t.title,
          'checked', t.checked,
          'from', t.anchor_from,
          'indent', t.indent,
          'categoryId', t.category_id,
          'goalId', t.goal_id
        )
      )
      ORDER BY t.anchor_from ASC, t.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM public.tasks t
  WHERE t.owner_id = p_owner AND t.document_id = p_doc_id AND t.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'id', m.id,
          'at', m.anchor_at,
          'kind', m.kind,
          'categoryId', m.category_id,
          'goalId', m.goal_id,
          'pinned', true,
          'collapsed', m.collapsed,
          'period', m.period
        )
      )
      ORDER BY m.anchor_at ASC, m.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_modules
  FROM public.pinned_modules m
  WHERE m.owner_id = p_owner AND m.document_id = p_doc_id AND m.deleted_at IS NULL;

  SELECT COALESCE(
    jsonb_object_agg(
      c.task_id,
      jsonb_strip_nulls(
        jsonb_build_object(
          'date', to_char(c.earned_date, 'YYYY-MM-DD'),
          'title', c.title,
          'categoryId', c.category_id,
          'goalId', c.goal_id
        )
      )
    ),
    '{}'::jsonb
  )
  INTO v_completed
  FROM public.task_completions c
  WHERE c.owner_id = p_owner
    AND c.document_id = p_doc_id
    AND c.task_id IS NOT NULL
    AND c.deleted_at IS NULL
    AND c.reversed_at IS NULL;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'id', v_doc.id,
      'content', v_doc.content,
      'lastModified', v_doc.last_modified_ms,
      'dateKey', CASE WHEN v_doc.date_key IS NOT NULL THEN to_char(v_doc.date_key, 'YYYY-MM-DD') ELSE NULL END,
      'title', v_doc.title,
      'pinned', v_doc.pinned,
      'trashedAt', CASE WHEN v_doc.trashed_at IS NOT NULL THEN (EXTRACT(EPOCH FROM v_doc.trashed_at) * 1000)::bigint ELSE NULL END,
      'trashedDateKey', CASE WHEN v_doc.trashed_date_key IS NOT NULL THEN to_char(v_doc.trashed_date_key, 'YYYY-MM-DD') ELSE NULL END,
      'scheduleDates', v_doc.schedule_dates,
      'scheduleInstants', v_doc.schedule_instants,
      'retainedBlocks', v_doc.retained_blocks,
      'tasks', v_tasks,
      'modules', v_modules,
      'completed', v_completed,
      'revision', v_doc.revision,
      'deletedAt', v_doc.deleted_at
    )
  );
END;
$$;

-- Update sync_push_batch to persist reversible trashed_at / trashed_date_key metadata
-- while keeping conflict detection, optimistic locking, and anti-resurrection intact.
CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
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

    -- 2. Entity-specific handling
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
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

      -- Prevent stale resurrection of permanently deleted documents
      IF v_action = 'upsert' AND v_existing_deleted IS NOT NULL AND (v_base_rev IS NULL OR v_base_rev < v_existing_rev) THEN
        v_remote_payload := jsonb_build_object('reason', 'deleted_tombstone', 'remoteRevision', v_existing_rev);
        INSERT INTO public.sync_operations (owner_id, operation_id, device_id, entity_type, entity_id, action, status, result_revision, result_payload)
        VALUES (v_owner, v_op_id, p_device_id, v_entity_type, v_entity_id, v_action, 'rejected', v_existing_rev, v_remote_payload);
        v_results := v_results || jsonb_build_array(
          jsonb_build_object('operationId', v_op_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'status', 'rejected', 'revision', v_existing_rev) || v_remote_payload
        );
        CONTINUE;
      END IF;

      -- Optimistic concurrency check (also protects editing a page trashed on another device)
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
          SET deleted_at = now(), revision = v_new_rev
          WHERE owner_id = v_owner AND id = v_entity_id;

          UPDATE public.tasks
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;

          UPDATE public.pinned_modules
          SET deleted_at = now(), revision = revision + 1
          WHERE owner_id = v_owner AND document_id = v_entity_id AND deleted_at IS NULL;
        END IF;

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

        -- Enforce one live (non-trashed) daily page per user per date with graceful conflict reporting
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

        -- Sync normalized tasks for this document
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

        -- Sync normalized pinned_modules for this document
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

        -- Sync document task_completions (preserved even when document is trashed)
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
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, archived_at, revision, deleted_at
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
        UPDATE public.snapshots SET deleted_at = now(), revision = v_new_rev WHERE owner_id = v_owner AND id = v_entity_id;
        PERFORM public.sp_record_change(v_owner, v_entity_type, v_entity_id, 'delete', v_new_rev, jsonb_build_object('id', v_entity_id), v_op_id, p_device_id);
      ELSE
        INSERT INTO public.snapshots (owner_id, id, document_id, content, char_count, captured_at, revision, deleted_at)
        VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'documentId', ''),
          COALESCE(v_payload->>'content', ''),
          GREATEST(0, COALESCE((v_payload->>'charCount')::integer, char_length(COALESCE(v_payload->>'content', '')))),
          COALESCE((v_payload->>'timestamp')::timestamptz, now()),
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
          owner_id, id, task_id, task_identifier, title, original_line, section, earned_date, completed_at, reversed_at, revision, deleted_at
        ) VALUES (
          v_owner,
          v_entity_id,
          NULLIF(v_payload->>'taskIdentifier', ''),
          NULLIF(v_payload->>'taskIdentifier', ''),
          COALESCE(v_payload->>'content', ''),
          NULLIF(v_payload->>'originalLine', ''),
          NULLIF(v_payload->>'section', ''),
          COALESCE(NULLIF(substring(v_payload->>'completedAt' FROM 1 FOR 10), '')::date, CURRENT_DATE),
          COALESCE((v_payload->>'completedAt')::timestamptz, now()),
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

    ELSE
      RAISE EXCEPTION 'Unsupported entityType: %', v_entity_type USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT COALESCE(MAX(seq), 0) INTO v_latest_seq
  FROM public.sync_changes WHERE owner_id = v_owner;

  RETURN jsonb_build_object(
    'serverTime', now(),
    'latestSeq', v_latest_seq,
    'results', v_results
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sp_build_document_payload(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sp_build_document_payload(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb) TO authenticated;


-- Super Productivity — Phase 6.5.1 Migration 005: Privacy-Safe Durable Historical Activity
-- Additive migration preserving SECURITY INVOKER and strict owner-scoped RLS.
-- 1. Scrubs private note text and task titles when a document is permanently deleted (tombstoned),
--    so deleted note content is never retained merely to preserve an aggregate statistic.
-- 2. Adds `historical_activity` sync entity backed by `public.task_completions` rows with
--    `id LIKE 'hist:%'`, `document_id IS NULL`, and empty `title = ''` (storing only task_id,
--    earned_date, category_id, and goal_id).
-- 3. Updates `sync_push_batch` and `sync_bootstrap` additively without altering migrations 001–004.

CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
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

    -- 2. Entity-specific handling
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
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
          -- Scrub private note content and task text on permanent deletion tombstones so deleted
          -- note text is never retained in PostgreSQL after permanent user deletion.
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
        v_goal_weekly := CASE WHEN v_payload ? 'weekly' AND jsonb_typeof(v_payload->'weekly') = 'number' THEN (v_payload->>'weekly')::numeric ELSE NULL END;
        v_goal_monthly := CASE WHEN v_payload ? 'monthly' AND jsonb_typeof(v_payload->'monthly') = 'number' THEN (v_payload->>'monthly')::numeric ELSE NULL END;

        INSERT INTO public.goals (
          owner_id, id, category_id, name, alias, method, unit, weekly_target, monthly_target, archived_at, revision, deleted_at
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
      -- Privacy-safe minimal earned completion record (no note text or task title stored!)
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
    'serverTime', now()
  );
END;
$$;

-- Update sync_bootstrap to return `historicalActivity` separately without leaking into completedTasks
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
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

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
        'method', method, 'unit', unit, 'weekly', weekly_target, 'monthly', monthly_target,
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
    'documentOrder', COALESCE(v_order, '[]'::jsonb),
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
    'serverTime', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_bootstrap() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_bootstrap() TO authenticated;


-- 006: preserve target versions across push, incremental pull and bootstrap.
-- Keep the latest deletion event so clients with old cursors still receive a tombstone.
ALTER TABLE public.goals ADD COLUMN IF NOT EXISTS target_history jsonb
  CHECK (target_history IS NULL OR jsonb_typeof(target_history) = 'array');

-- Historical deletes, including a deleted page subsequently restored.
DELETE FROM public.sync_changes old
USING public.sync_changes tomb
WHERE old.owner_id = tomb.owner_id AND old.entity_type = 'document'
  AND tomb.entity_type = 'document' AND old.entity_id = tomb.entity_id
  AND old.action = 'upsert' AND tomb.action = 'delete' AND old.seq < tomb.seq;

UPDATE public.sync_operations op SET result_payload = result_payload - 'remotePayload'
WHERE op.entity_type = 'document' AND op.result_payload ? 'remotePayload'
  AND EXISTS (SELECT 1 FROM public.sync_changes tomb
    WHERE tomb.owner_id = op.owner_id AND tomb.entity_type = 'document'
      AND tomb.action = 'delete' AND tomb.entity_id = op.result_payload #>> '{remotePayload,id}');

CREATE OR REPLACE FUNCTION public.sync_push_batch(
  p_device_id text,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner uuid := auth.uid();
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

    -- 2. Entity-specific handling
    IF v_entity_type = 'profile' THEN
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.user_profiles WHERE owner_id = v_owner;

      v_new_rev := COALESCE(v_existing_rev, 0) + 1;
      INSERT INTO public.user_profiles (
        owner_id, email, timezone, started_date, single_content, active_document_id, preferences, revision, deleted_at
      ) VALUES (
        v_owner,
        NULLIF(v_payload->>'email', ''),
        COALESCE(NULLIF(v_payload->>'timezone', ''), 'UTC'),
        CASE WHEN NULLIF(v_payload->>'startedDate', '') IS NOT NULL THEN (v_payload->>'startedDate')::date ELSE NULL END,
        COALESCE(v_payload->>'singleContent', ''),
        NULLIF(v_payload->>'activeDocumentId', ''),
        COALESCE(v_payload->'preferences', '{}'::jsonb),
        v_new_rev,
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
      PERFORM pg_advisory_xact_lock(hashtextextended(v_owner::text || ':doc:' || v_entity_id, 0));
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
          -- Scrub private note content and task text on permanent deletion tombstones so deleted
          -- note text is never retained in PostgreSQL after permanent user deletion.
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
      PERFORM pg_advisory_xact_lock(hashtextextended(v_owner::text || ':goal:' || v_entity_id, 0));
      SELECT revision, deleted_at INTO v_existing_rev, v_existing_deleted
      FROM public.goals WHERE owner_id = v_owner AND id = v_entity_id;

      IF v_action = 'upsert' AND v_existing_deleted IS NULL AND v_existing_rev > v_base_rev THEN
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
        -- Older clients omit history. Preserve versions in both storage and the change feed.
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
      -- Privacy-safe minimal earned completion record (no note text or task title stored!)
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
    'serverTime', now()
  );
END;
$$;

-- Update sync_bootstrap to return `historicalActivity` separately without leaking into completedTasks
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
BEGIN
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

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
    'serverTime', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_push_batch(text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_bootstrap() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_push_batch(text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_bootstrap() TO authenticated;
