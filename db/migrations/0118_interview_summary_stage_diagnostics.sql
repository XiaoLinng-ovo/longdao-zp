-- Metadata only: no prompts, transcript content, API keys or provider bodies.
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_live_sessions'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('ALTER TABLE %I.interview_live_sessions
   ADD COLUMN summary_started_at timestamptz,
   ADD COLUMN summary_finished_at timestamptz,
   ADD COLUMN summary_stage_state jsonb NOT NULL DEFAULT ''{}''::jsonb CHECK(jsonb_typeof(summary_stage_state)=''object''),
   ADD COLUMN summary_preanalysis_state jsonb NOT NULL DEFAULT ''{}''::jsonb CHECK(jsonb_typeof(summary_preanalysis_state)=''object'')',target.nspname);
  EXECUTE format('CREATE INDEX interview_summary_diagnostics_recent_idx ON %I.interview_live_sessions(organization_id,ended_at DESC,id DESC) WHERE ended_at IS NOT NULL',target.nspname);
 END LOOP;
END;
$$;
CREATE FUNCTION public.reset_interview_summary_stages() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.summary_revision IS DISTINCT FROM OLD.summary_revision THEN
  NEW.summary_stage_state := '{}'::jsonb;
  NEW.summary_started_at := NULL;
  NEW.summary_finished_at := NULL;
 END IF;
 IF NEW.summary_status='generating' AND NEW.summary_started_at IS NULL THEN
  NEW.summary_started_at := clock_timestamp();
 END IF;
 IF NEW.summary_status IN ('ready','failed') AND NEW.summary_status IS DISTINCT FROM OLD.summary_status THEN
  NEW.summary_finished_at := clock_timestamp();
 END IF;
 RETURN NEW;
END;
$$;
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_live_sessions'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('CREATE TRIGGER reset_interview_summary_stages BEFORE UPDATE ON %I.interview_live_sessions
   FOR EACH ROW EXECUTE FUNCTION public.reset_interview_summary_stages()',target.nspname);
 END LOOP;
END;
$$;
ALTER TABLE public.interview_summary_recovery_batches ADD COLUMN filters jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(filters)='object');
