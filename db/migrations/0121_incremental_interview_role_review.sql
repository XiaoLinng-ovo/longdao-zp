-- Persist fixed input dependencies. Existing checkpoints remain intact and are adopted lazily.
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_role_review_batches'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('ALTER TABLE %I.interview_role_review_batches ADD COLUMN plan jsonb CHECK(plan IS NULL OR jsonb_typeof(plan)=''object'')',target.nspname);
 END LOOP;
END;
$$;

-- Appends keep the lease generation, but a new cycle after completion still needs fresh timing.
CREATE OR REPLACE FUNCTION public.track_interview_role_review_timing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.first_enqueued_at:=clock_timestamp(); NEW.cycle_enqueued_at:=NEW.first_enqueued_at;
 ELSIF NEW.generation IS DISTINCT FROM OLD.generation OR
   (OLD.status IN ('completed','failed') AND NEW.status IN ('pending','processing')) THEN
  NEW.first_enqueued_at:=OLD.first_enqueued_at;
  NEW.cycle_enqueued_at:=clock_timestamp(); NEW.finished_at:=NULL;
 ELSE
  NEW.first_enqueued_at:=OLD.first_enqueued_at; NEW.cycle_enqueued_at:=OLD.cycle_enqueued_at;
  NEW.finished_at:=OLD.finished_at;
 END IF;
 IF NEW.status IN ('completed','failed') THEN
  NEW.finished_at:=coalesce(NEW.finished_at,clock_timestamp());
 ELSE NEW.finished_at:=NULL;
 END IF;
 RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enqueue_interview_role_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id uuid; appended boolean := false;
BEGIN
 IF current_setting('app.semantic_role_publish',true)='on' THEN RETURN NULL; END IF;
 IF TG_TABLE_NAME='interview_live_sessions' THEN
  IF NEW.corrected_transcript_version_id IS NOT DISTINCT FROM OLD.corrected_transcript_version_id THEN RETURN NULL; END IF;
  target_id:=NEW.id;
 ELSE
  IF TG_OP='UPDATE' AND ROW(NEW.text,NEW.speaker_id,NEW.start_ms,NEW.end_ms,NEW.audio_source,NEW.speaker_confirmed)
    IS NOT DISTINCT FROM ROW(OLD.text,OLD.speaker_id,OLD.start_ms,OLD.end_ms,OLD.audio_source,OLD.speaker_confirmed)
    AND NOT (NEW.speaker_confirmed AND NEW.role IS DISTINCT FROM OLD.role) THEN RETURN NULL; END IF;
  IF TG_OP='DELETE' THEN target_id:=OLD.session_id; ELSE target_id:=NEW.session_id; END IF;
  appended:=TG_OP='INSERT';
 END IF;
 EXECUTE format('INSERT INTO %I.interview_role_review_jobs(session_id) VALUES($1)
  ON CONFLICT(session_id) DO UPDATE SET status=CASE WHEN interview_role_review_jobs.status=''processing'' THEN ''processing'' ELSE ''pending'' END,
   generation=interview_role_review_jobs.generation+CASE WHEN $2 THEN 0 ELSE 1 END,
   available_at=CASE WHEN interview_role_review_jobs.status IN (''pending'',''processing'') THEN least(interview_role_review_jobs.available_at,now()+interval ''1 second'') ELSE now()+interval ''1 second'' END,
   updated_at=now()',TG_TABLE_SCHEMA) USING target_id,appended;
 RETURN NULL;
END;
$$;
