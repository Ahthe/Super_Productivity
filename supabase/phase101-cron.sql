-- Phase 10.1. Run after 007–011 and worker deployment. Configure sp_worker_key in
-- Vault first. Only queue network calls when work exists. No credentials in cron.job.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
do $$
begin
 if not exists (select 1 from vault.secrets where name='sp_worker_key') then
   raise exception 'Set sp_worker_key in Vault before enabling the workers';
 end if;
end $$;
select cron.schedule('sp-google-calendar', '* * * * *', $command$
  select net.http_post(
    url := 'https://uemwddcmftfumbhwbuxs.supabase.co/functions/v1/google-calendar-worker',
    headers := jsonb_build_object('Content-Type','application/json','x-worker-secret',
        (select decrypted_secret from vault.decrypted_secrets where name='sp_worker_key')),
    body := '{}'::jsonb,timeout_milliseconds := 45000
  ) where exists(select 1 from public.google_calendar_jobs where status='pending' and next_retry_at<=now());
$command$);
select cron.schedule('sp-web-push', '* * * * *', $command$
  select net.http_post(
    url := 'https://uemwddcmftfumbhwbuxs.supabase.co/functions/v1/web-push-dispatch',
    headers := jsonb_build_object('Content-Type','application/json','x-worker-secret',
        (select decrypted_secret from vault.decrypted_secrets where name='sp_worker_key')),
    body := '{}'::jsonb,timeout_milliseconds := 45000
  ) where exists(select 1 from public.push_reminder_jobs
        where status='pending' and remind_at_ms<=extract(epoch from now())*1000);
$command$);
commit;
