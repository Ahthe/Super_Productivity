BEGIN;
-- Allow authenticated users to update their own Mew memory slots cleanly in-place
-- (RLS policy `mew_owner` already restricts all operations to `owner_id = auth.uid()`).
GRANT UPDATE ON public.sp_mew_memory TO authenticated;
COMMIT;
