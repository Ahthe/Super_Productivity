-- Preserve the existing endpoint and Vault references. Wake the worker for either queue.
do $gate$
declare j record; base text;
begin
 select jobid,command into strict j from cron.job where jobname='sp-web-push' and active;
 base:=rtrim(j.command,E' \n\t\r;');
 if position('public.sp_mew_due' in base)>0 then return; end if;
 if position('web-push-dispatch' in base)=0 or position('where exists(select 1 from public.push_reminder_jobs' in base)=0 or right(base,1)<>')' then
   raise exception 'Unexpected push worker gate. Inspect configuration before modifying.';
 end if;
 perform cron.alter_job(j.jobid,command:=base||' or exists(select 1 from public.sp_mew_due where due_at<=now());');
end;
$gate$;
