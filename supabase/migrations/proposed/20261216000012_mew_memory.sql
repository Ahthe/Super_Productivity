BEGIN;
CREATE TABLE public.sp_mew_memory (
  owner_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 12),
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 200),
  PRIMARY KEY(owner_id, slot)
);
ALTER TABLE public.sp_mew_memory ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sp_mew_memory FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.sp_mew_memory TO authenticated;
CREATE POLICY mew_owner ON public.sp_mew_memory FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()));
CREATE FUNCTION public.sp_reset_mew_memory() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM public.sp_mew_memory WHERE owner_id = NEW.owner_id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sp_reset_mew_memory() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER sp_reset_mew_memory AFTER UPDATE OF workspace_generation ON public.user_profiles
  FOR EACH ROW WHEN (OLD.workspace_generation IS DISTINCT FROM NEW.workspace_generation)
  EXECUTE FUNCTION public.sp_reset_mew_memory();
COMMIT;
