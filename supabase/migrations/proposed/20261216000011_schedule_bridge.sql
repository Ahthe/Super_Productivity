-- Reconcile only a committed snapshot. Keep a durable checkpoint shared by all devices.
CREATE TABLE public.sp_schedule_state (
 owner_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
 generation bigint NOT NULL, stamp text NOT NULL, blocks jsonb NOT NULL
);
REVOKE ALL ON public.sp_schedule_state FROM PUBLIC,anon,authenticated;
ALTER TABLE public.sp_schedule_state ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.sp_clear_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
 DELETE FROM sp_schedule_state WHERE owner_id=NEW.owner_id AND generation<>NEW.workspace_generation;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.sp_clear_schedule() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sp_reset_schedule AFTER UPDATE OF workspace_generation ON public.user_profiles
 FOR EACH ROW EXECUTE FUNCTION public.sp_clear_schedule();

CREATE FUNCTION public.sp_schedule_context() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
 u uuid := auth.uid();
 g bigint;
 c public.google_calendar_connections;
 devices text;
 seq bigint;
 settings jsonb;
BEGIN
 IF u IS NULL THEN RAISE EXCEPTION 'Sign in required'; END IF;
 SELECT workspace_generation INTO g FROM user_profiles WHERE owner_id=u;
 g := coalesce(g,1);
 SELECT * INTO c FROM google_calendar_connections WHERE owner_id=u AND status='connected' AND workspace_generation=g;
 SELECT string_agg(id::text || updated_at::text, ',' ORDER BY id) INTO devices FROM push_subscriptions
 WHERE owner_id=u AND active AND workspace_generation=g;
 IF devices IS NULL AND c.owner_id IS NULL THEN RETURN NULL; END IF;
 SELECT coalesce(max(s.seq),0) INTO seq FROM sync_changes s WHERE s.owner_id=u;
 settings := jsonb_build_object('owner',u,'generation',g,'seq',seq,
   'channel',coalesce(c.alert_channel,'push'),'google',c.owner_id IS NOT NULL,
   'private',coalesce(c.private_titles,true),'minutes',CASE WHEN c.owner_id IS NULL THEN 0 ELSE c.default_reminder_minutes END);
 RETURN settings || jsonb_build_object('stamp',md5(settings::text || coalesce(devices,'') || coalesce(c.google_calendar_id,'')));
END; $$;

CREATE FUNCTION public.sp_schedule_snapshot() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
 ctx jsonb := sp_schedule_context();
 snap jsonb;
BEGIN
 IF ctx IS NULL OR EXISTS (SELECT FROM sp_schedule_state WHERE owner_id=auth.uid() AND stamp=ctx->>'stamp') THEN RETURN NULL; END IF;
 snap := sync_bootstrap();
 RETURN ctx || jsonb_build_object('documents',snap->'documents','calendarBlocks',snap->'calendarBlocks');
END; $$;

CREATE FUNCTION public.sp_commit_schedule(p_stamp text,p_blocks jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
 u uuid := auth.uid();
 ctx jsonb;
 g bigint;
 prev jsonb;
 next_map jsonb := '{}';
 item jsonb;
 k text;
 jobs jsonb := '[]';
 reminders jsonb := '[]';
 fingerprint text;
BEGIN
 IF u IS NULL THEN RAISE EXCEPTION 'Sign in required'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('sp:workspace:' || u::text,0));
 ctx := sp_schedule_context();
 IF ctx IS NULL OR p_stamp IS DISTINCT FROM (ctx->>'stamp') THEN RETURN false; END IF;
 g := (ctx->>'generation')::bigint;
 SELECT blocks INTO prev FROM sp_schedule_state WHERE owner_id=u AND generation=g;
 FOR item IN SELECT value FROM jsonb_array_elements(p_blocks) LOOP
   k := item->>'blockId';
   fingerprint := md5((item->'payload' #- '{extendedProperties,private,spRevision}')::text || (ctx->>'google'));
   -- Reuse the same delivery identity when an unrelated note changes the sync cursor.
   IF prev->k->>'remind' = item->>'remindAtMs' AND prev->k->>'start' = item->>'startAtMs' THEN
     item := item || jsonb_build_object('blockRevision',prev->k->'revision');
   END IF;
   next_map := next_map || jsonb_build_object(k,jsonb_build_object('hash',fingerprint,'end',item->'endAtMs','revision',item->'blockRevision','remind',item->'remindAtMs','start',item->'startAtMs'));
   IF (ctx->>'google')::boolean AND (prev->k->>'hash') IS DISTINCT FROM fingerprint THEN
     jobs := jobs || jsonb_build_array(item);
   END IF;
   reminders := reminders || jsonb_build_array(item - 'payload');
 END LOOP;
 FOR k IN SELECT jsonb_object_keys(prev) LOOP
   IF NOT next_map ? k AND (prev->k->>'end')::bigint > extract(epoch FROM now())*1000 THEN
     item := jsonb_build_object('blockId',k,'action','delete','cancelled',true,'blockRevision',ctx->'seq');
     jobs := jobs || jsonb_build_array(item);
     reminders := reminders || jsonb_build_array(item);
   END IF;
 END LOOP;
 PERFORM sp_enqueue_google_calendar_jobs(jobs,g);
 PERFORM sp_schedule_push_reminders(reminders,g);
 INSERT INTO sp_schedule_state VALUES(u,g,p_stamp,next_map)
 ON CONFLICT(owner_id) DO UPDATE SET generation=g,stamp=p_stamp,blocks=next_map;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.sp_schedule_context(),public.sp_schedule_snapshot(),public.sp_commit_schedule(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sp_schedule_snapshot(),public.sp_commit_schedule(text,jsonb) TO authenticated;

-- A changed Google account must not inherit event links from the previous calendar.
CREATE FUNCTION public.sp_calendar_connection_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
 IF NEW.google_calendar_id IS DISTINCT FROM OLD.google_calendar_id THEN
   DELETE FROM google_calendar_event_links WHERE owner_id=NEW.owner_id;
   DELETE FROM sp_schedule_state WHERE owner_id=NEW.owner_id;
 ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
   UPDATE sp_schedule_state SET stamp='' WHERE owner_id=NEW.owner_id;
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.sp_calendar_connection_changed() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sp_calendar_connection_update AFTER UPDATE ON public.google_calendar_connections
 FOR EACH ROW EXECUTE FUNCTION public.sp_calendar_connection_changed();
