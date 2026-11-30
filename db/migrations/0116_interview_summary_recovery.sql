-- Keep one authoritative session queue; reset its recovery state on input revision changes.
CREATE FUNCTION public.reset_interview_summary_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.summary_revision IS DISTINCT FROM OLD.summary_revision
    OR (NEW.summary_status='pending' AND OLD.summary_status='none') THEN
    NEW.summary_attempts := 0;
    NEW.summary_available_at := now();
    NEW.summary_queued_at := now();
    NEW.summary_heartbeat_at := NULL;
    NEW.summary_error_code := NULL;
    NEW.summary_checkpoints := '{}'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;
DO $$
DECLARE target record;
BEGIN
  FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND c.relname='interview_live_sessions'
      AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas))
  LOOP
    EXECUTE format('ALTER TABLE %I.interview_live_sessions
      ADD COLUMN summary_attempts integer NOT NULL DEFAULT 0 CHECK (summary_attempts>=0),
      ADD COLUMN summary_available_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN summary_queued_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN summary_heartbeat_at timestamptz,
      ADD COLUMN summary_error_code text,
      ADD COLUMN summary_checkpoints jsonb NOT NULL DEFAULT ''{}''::jsonb CHECK (jsonb_typeof(summary_checkpoints)=''object'')',target.nspname);
    IF target.nspname='public' THEN
      EXECUTE 'UPDATE public.interview_live_sessions s SET summary_queued_at=updated_at
        WHERE NOT EXISTS (SELECT 1 FROM recovery_control.company_data_cutovers c WHERE c.organization_id=s.organization_id)';
    ELSE
      EXECUTE format('UPDATE %I.interview_live_sessions SET summary_queued_at=updated_at',target.nspname);
    END IF;
    EXECUTE format('CREATE INDEX interview_summary_recovery_queue_idx ON %I.interview_live_sessions(summary_available_at,summary_queued_at,id) WHERE summary_status=''pending''',target.nspname);
    EXECUTE format('CREATE TRIGGER reset_interview_summary_recovery BEFORE UPDATE ON %I.interview_live_sessions FOR EACH ROW EXECUTE FUNCTION public.reset_interview_summary_recovery()',target.nspname);
  END LOOP;
END;
$$;
