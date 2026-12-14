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
