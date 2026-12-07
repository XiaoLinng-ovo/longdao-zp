-- Request audit is separate from retry checkpoints; no transcript or provider response is stored.
CREATE TABLE public.interview_role_review_attempts (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES public.interview_live_sessions(id) ON DELETE CASCADE,
 batch_key text NOT NULL, generation bigint NOT NULL, claim uuid NOT NULL,
 attempt integer NOT NULL CHECK(attempt>0), target_count integer NOT NULL CHECK(target_count>0),
 model text NOT NULL CHECK(length(model)<=200), prompt_version text NOT NULL,
 status text NOT NULL DEFAULT 'started' CHECK(status IN ('started','succeeded','failed','outcome_unknown')),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
 duration_ms bigint CHECK(duration_ms>=0), http_status integer CHECK(http_status BETWEEN 100 AND 599),
 error_code text CHECK(error_code IN ('request','response','timeout','configuration','interrupted')),
 retry_after_ms bigint CHECK(retry_after_ms>=0),
 input_tokens bigint CHECK(input_tokens>=0), output_tokens bigint CHECK(output_tokens>=0)
);
CREATE INDEX interview_role_review_attempts_session_idx ON public.interview_role_review_attempts(session_id,started_at);
CREATE INDEX interview_role_review_attempts_unfinished_idx ON public.interview_role_review_attempts(session_id,claim) WHERE status='started';

DO $$
DECLARE definition text; updated text; target record;
BEGIN
 SELECT pg_get_functiondef('public.initialize_organization_schema(uuid)'::regprocedure) INTO definition;
 updated:=replace(definition,'''interview_role_review_jobs'',','''interview_role_review_attempts'', ''interview_role_review_jobs'',');
 updated:=replace(updated,'WHEN ''interview_role_review_jobs'', ''interview_role_review_batches'' THEN',
   'WHEN ''interview_role_review_attempts'', ''interview_role_review_jobs'', ''interview_role_review_batches'' THEN');
 IF updated=definition OR position('WHEN ''interview_role_review_attempts''' IN updated)=0 THEN RAISE EXCEPTION 'ROLE_AUDIT_INITIALIZER_PATCH_FAILED'; END IF;
 EXECUTE updated;
 SELECT pg_get_functiondef('public.organization_business_tables()'::regprocedure) INTO definition;
 updated:=replace(definition,'''interview_role_review_jobs'',','''interview_role_review_attempts'', ''interview_role_review_jobs'',');
 IF updated=definition THEN RAISE EXCEPTION 'ROLE_AUDIT_READINESS_PATCH_FAILED'; END IF;
 EXECUTE updated;
 FOR target IN SELECT schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF to_regclass(format('%I.interview_live_sessions',target.schema_name)) IS NOT NULL THEN
   EXECUTE format('CREATE TABLE %I.interview_role_review_attempts (LIKE public.interview_role_review_attempts INCLUDING ALL)',target.schema_name);
   EXECUTE format('ALTER TABLE %I.interview_role_review_attempts ADD FOREIGN KEY(session_id) REFERENCES %I.interview_live_sessions(id) ON DELETE CASCADE',target.schema_name,target.schema_name);
  END IF;
 END LOOP;
END;
$$;

-- Existing rows have no reliable original enqueue time: leave their timing unknown.
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_role_review_jobs'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('ALTER TABLE %I.interview_role_review_jobs ADD COLUMN first_enqueued_at timestamptz, ADD COLUMN cycle_enqueued_at timestamptz, ADD COLUMN finished_at timestamptz',target.nspname);
 END LOOP;
END;
$$;
CREATE FUNCTION public.track_interview_role_review_timing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  NEW.first_enqueued_at:=clock_timestamp(); NEW.cycle_enqueued_at:=NEW.first_enqueued_at;
 ELSIF NEW.generation IS DISTINCT FROM OLD.generation THEN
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
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_role_review_jobs'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('CREATE TRIGGER track_interview_role_review_timing BEFORE INSERT OR UPDATE ON %I.interview_role_review_jobs FOR EACH ROW EXECUTE FUNCTION public.track_interview_role_review_timing()',target.nspname);
 END LOOP;
END;
$$;
