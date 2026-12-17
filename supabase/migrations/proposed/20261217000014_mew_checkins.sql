-- Independent of the user's Google/start alert channel. Store no task text.
begin;
create table public.sp_mew_followup (
 owner_id uuid primary key references auth.users(id) on delete cascade,
 generation bigint not null
);
create table public.sp_mew_due (
 owner_id uuid references public.sp_mew_followup(owner_id) on delete cascade,
 block_id text not null, task_id text not null, day_key date not null,
 due_at timestamptz not null, fingerprint text not null,
 primary key(owner_id,block_id)
);
create index sp_mew_due_time on public.sp_mew_due(due_at);
alter table public.sp_mew_followup enable row level security;
alter table public.sp_mew_due enable row level security;
revoke all on public.sp_mew_followup, public.sp_mew_due from public, anon, authenticated;

create function public.sp_mew_checkins(p_enabled boolean default null) returns boolean
language plpgsql security definer set search_path='' as $$
declare u uuid := auth.uid(); g bigint;
begin
 if u is null then raise exception 'Sign in required'; end if;
 select workspace_generation into g from public.user_profiles where owner_id=u;
 if p_enabled is true then
   insert into public.sp_mew_followup values(u,g) on conflict(owner_id) do update set generation=g;
   update public.sp_schedule_state set stamp='' where owner_id=u;
 elsif p_enabled is false then
   delete from public.sp_mew_followup where owner_id=u;
 end if;
 return exists(select from public.sp_mew_followup where owner_id=u and generation=g);
end; $$;
revoke all on function public.sp_mew_checkins(boolean) from public, anon;
grant execute on function public.sp_mew_checkins(boolean) to authenticated;

create function public.sp_mew_on_schedule() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='DELETE' then
   delete from public.sp_mew_followup where owner_id=old.owner_id;
   return old;
 end if;
 if not exists(select from public.sp_mew_followup where owner_id=new.owner_id and generation=new.generation) then return new; end if;
 -- The bridge drops past blocks. Keep their check-in until the deadline, then recheck the task.
 delete from public.sp_mew_due where owner_id=new.owner_id
 and due_at>now()+interval '10 minutes' and not (new.blocks ? block_id);
 insert into public.sp_mew_due(owner_id,block_id,task_id,day_key,due_at,fingerprint)
 select new.owner_id,b.key,t.id,coalesce(c.date_key,(d.schedule_dates->>t.id)::date,d.date_key),
 to_timestamp((b.value->>'end')::double precision/1000)+interval '10 minutes',
 md5(jsonb_build_array(t.title,d.schedule_dates->t.id,d.date_key,c.start_minute,c.end_minute,c.date_key)::text)
 from jsonb_each(new.blocks) b
 left join public.calendar_blocks c on c.owner_id=new.owner_id and c.id=b.key and c.deleted_at is null
 join public.tasks t on t.owner_id=new.owner_id and t.id=case when left(b.key,6)='paper:' then substr(b.key,7) else c.task_id end
 join public.documents d on d.owner_id=t.owner_id and d.id=t.document_id
 where not t.checked and not t.flushed and t.deleted_at is null and d.deleted_at is null and d.trashed_at is null
 and coalesce(c.date_key,(d.schedule_dates->>t.id)::date,d.date_key) is not null
 and (b.value->>'end')::double precision > extract(epoch from now())*1000
 on conflict(owner_id,block_id) do update set task_id=excluded.task_id,day_key=excluded.day_key,
 due_at=excluded.due_at,fingerprint=excluded.fingerprint;
 return new;
exception when data_exception then
 -- Malformed client-supplied calendar data must never block the normal sync path.
 raise warning 'Skipping invalid Mew check-in schedule';
 return new;
end; $$;
revoke all on function public.sp_mew_on_schedule() from public, anon, authenticated;
create trigger sp_mew_capture_due after insert or update or delete on public.sp_schedule_state
 for each row execute function public.sp_mew_on_schedule();

-- Atomic at-most-once claim. Expire after 10 minutes. Reject stale, moved, completed and deleted tasks.
create function public.sp_claim_mew_due() returns jsonb language sql security definer set search_path='' as $$
 with due as (
  select owner_id,block_id from public.sp_mew_due where due_at<=now()
  order by due_at limit 50 for update skip locked
 ), claimed as (
  delete from public.sp_mew_due q using due where (q.owner_id,q.block_id)=(due.owner_id,due.block_id) returning q.*
 )
 select coalesce(jsonb_agg(jsonb_build_object('ownerId',q.owner_id,'blockId',q.block_id,'date',q.day_key,
 'endpoint',s.endpoint,'p256dh',s.p256dh,'authSecret',s.auth_secret,
 'tag',md5(q.owner_id::text||q.block_id||q.due_at::text))),'[]'::jsonb)
 from claimed q join public.sp_mew_followup f on f.owner_id=q.owner_id
 join public.user_profiles p on p.owner_id=f.owner_id and p.workspace_generation=f.generation
 join public.push_subscriptions s on s.owner_id=f.owner_id and s.workspace_generation=f.generation and s.active
 join public.tasks t on t.owner_id=q.owner_id and t.id=q.task_id
 join public.documents d on d.owner_id=t.owner_id and d.id=t.document_id
 left join public.calendar_blocks c on c.owner_id=q.owner_id and c.id=q.block_id and c.deleted_at is null
 where q.due_at>now()-interval '10 minutes' and not t.checked and not t.flushed and t.deleted_at is null and d.deleted_at is null and d.trashed_at is null
 and (q.block_id='paper:'||t.id or c.task_id=t.id)
 and q.fingerprint=md5(jsonb_build_array(t.title,d.schedule_dates->t.id,d.date_key,c.start_minute,c.end_minute,c.date_key)::text);
$$;
revoke all on function public.sp_claim_mew_due() from public, anon, authenticated;
grant execute on function public.sp_claim_mew_due() to service_role;
commit;
