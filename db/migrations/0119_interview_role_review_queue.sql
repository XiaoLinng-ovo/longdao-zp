-- Durable role inference is independent of audio transcription and canonical text publication.
CREATE TABLE public.interview_role_review_jobs (
 session_id uuid PRIMARY KEY REFERENCES public.interview_live_sessions(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed')),
 claim uuid, generation bigint NOT NULL DEFAULT 1,
 total_count integer NOT NULL DEFAULT 0, confirmed_count integer NOT NULL DEFAULT 0,
 available_at timestamptz NOT NULL DEFAULT now(), heartbeat_at timestamptz,
 last_manual_retry_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX interview_role_review_queue_idx ON public.interview_role_review_jobs(available_at,updated_at) WHERE status IN ('pending','processing');
CREATE TABLE public.interview_role_review_batches (
 session_id uuid NOT NULL REFERENCES public.interview_live_sessions(id) ON DELETE CASCADE,
 batch_key text NOT NULL, active boolean NOT NULL DEFAULT true,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','retry_wait','succeeded','failed')),
 target_ids jsonb NOT NULL CHECK(jsonb_typeof(target_ids)='array'),
 attempts integer NOT NULL DEFAULT 0, manual_retries integer NOT NULL DEFAULT 0,
 results jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(results)='array'),
 error_code text, available_at timestamptz NOT NULL DEFAULT now(), duration_ms integer,
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(session_id,batch_key)
);
CREATE INDEX interview_role_review_batches_active_idx ON public.interview_role_review_batches(session_id,status,available_at) WHERE active;

-- Extend both the initializer and its fail-closed readiness inventory.
DO $$
DECLARE definition text; updated text;
BEGIN
 SELECT pg_get_functiondef('public.initialize_organization_schema(uuid)'::regprocedure) INTO definition;
 updated:=replace(definition,'''interview_stage_reviews'',','''interview_role_review_jobs'', ''interview_role_review_batches'', ''interview_stage_reviews'',');
 updated:=replace(updated, 'WHEN ''interview_transcript_postprocess_jobs'' THEN',
  'WHEN ''interview_role_review_jobs'', ''interview_role_review_batches'' THEN
    source_expression := format(''SELECT q.* FROM public.%I q JOIN public.interview_live_sessions s ON s.id=q.session_id WHERE s.organization_id=$1'',target_table);
   WHEN ''interview_transcript_postprocess_jobs'' THEN');
 IF updated=definition OR position('WHEN ''interview_role_review_jobs''' IN updated)=0 THEN RAISE EXCEPTION 'ROLE_QUEUE_INITIALIZER_PATCH_FAILED'; END IF;
 EXECUTE updated;
 SELECT pg_get_functiondef('public.organization_business_tables()'::regprocedure) INTO definition;
 updated:=replace(definition,'''interview_stage_reviews'',','''interview_role_review_jobs'', ''interview_role_review_batches'', ''interview_stage_reviews'',');
 IF updated=definition THEN RAISE EXCEPTION 'ROLE_QUEUE_READINESS_PATCH_FAILED'; END IF;
 EXECUTE updated;
END;
$$;

-- Existing tenant schemas need their own foreign keys, indexes and queue data.
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF to_regclass(format('%I.interview_live_sessions',target.schema_name)) IS NOT NULL THEN
   EXECUTE format('CREATE TABLE %I.interview_role_review_jobs (LIKE public.interview_role_review_jobs INCLUDING ALL)',target.schema_name);
   EXECUTE format('ALTER TABLE %I.interview_role_review_jobs ADD FOREIGN KEY(session_id) REFERENCES %I.interview_live_sessions(id) ON DELETE CASCADE',target.schema_name,target.schema_name);
   EXECUTE format('CREATE TABLE %I.interview_role_review_batches (LIKE public.interview_role_review_batches INCLUDING ALL)',target.schema_name);
   EXECUTE format('ALTER TABLE %I.interview_role_review_batches ADD FOREIGN KEY(session_id) REFERENCES %I.interview_live_sessions(id) ON DELETE CASCADE',target.schema_name,target.schema_name);
  END IF;
 END LOOP;
END;
$$;

CREATE FUNCTION public.enqueue_interview_role_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id uuid;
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
 END IF;
 EXECUTE format('INSERT INTO %I.interview_role_review_jobs(session_id) VALUES($1)
  ON CONFLICT(session_id) DO UPDATE SET status=CASE WHEN interview_role_review_jobs.status=''processing'' THEN ''processing'' ELSE ''pending'' END,
   generation=interview_role_review_jobs.generation+1,
   available_at=now()+interval ''1 second'',updated_at=now()',TG_TABLE_SCHEMA) USING target_id;
 RETURN NULL;
END;
$$;
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE c.relname='interview_live_sessions' AND c.relkind='r'
  AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('CREATE TRIGGER interview_role_review_segments AFTER INSERT OR UPDATE OR DELETE ON %I.interview_live_segments FOR EACH ROW EXECUTE FUNCTION public.enqueue_interview_role_review()',target.nspname);
  EXECUTE format('CREATE TRIGGER interview_role_review_version AFTER UPDATE OF corrected_transcript_version_id ON %I.interview_live_sessions FOR EACH ROW EXECUTE FUNCTION public.enqueue_interview_role_review()',target.nspname);
  -- Only recover unfinished inference, not already settled semantic uncertainty.
  EXECUTE format('INSERT INTO %I.interview_role_review_jobs(session_id)
   SELECT s.id FROM %I.interview_live_sessions s WHERE s.status<>''failed'' AND (
    EXISTS(SELECT 1 FROM %I.interview_live_segments t WHERE t.session_id=s.id AND t.speaker_confirmed IS NOT TRUE AND (t.role_review ? ''failure'' OR t.role_review->>''executionStatus''=''pending''))
    OR EXISTS(SELECT 1 FROM %I.interview_transcript_versions v, jsonb_array_elements(v.turns) t
     WHERE v.id=s.corrected_transcript_version_id AND coalesce((t->>''speakerConfirmed'')::boolean,false)=false AND (t->''roleReview'' ? ''failure'' OR t->''roleReview''->>''executionStatus''=''pending'')))
   ON CONFLICT DO NOTHING',target.nspname,target.nspname,target.nspname,target.nspname);
 END LOOP;
END;
$$;
