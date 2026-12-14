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
