-- Batch metadata is public control-plane data; every access must include organization_id.
CREATE TABLE public.interview_summary_recovery_batches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 created_by uuid NOT NULL REFERENCES public.users(id),
 state text NOT NULL DEFAULT 'preview' CHECK(state IN ('preview','running','paused','completed')),
 items jsonb NOT NULL CHECK(jsonb_typeof(items)='array' AND jsonb_array_length(items)<=100),
 audit jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(audit)='array'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX interview_summary_recovery_batch_org_idx ON public.interview_summary_recovery_batches(organization_id,created_at DESC);
CREATE UNIQUE INDEX interview_summary_recovery_one_active_idx ON public.interview_summary_recovery_batches(organization_id) WHERE state IN ('running','paused');
DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind='r' AND c.relname='interview_live_sessions'
 AND (n.nspname='public' OR n.nspname IN (SELECT schema_name FROM public.organization_schemas)) LOOP
  EXECUTE format('ALTER TABLE %I.interview_live_sessions
   ADD COLUMN summary_priority smallint NOT NULL DEFAULT 0 CHECK(summary_priority IN (0,10)),
   ADD COLUMN summary_preanalysis jsonb NOT NULL DEFAULT ''{}''::jsonb CHECK(jsonb_typeof(summary_preanalysis)=''object''),
   ADD COLUMN summary_preanalysis_claim uuid,
   ADD COLUMN summary_preanalysis_available_at timestamptz NOT NULL DEFAULT now()',target.nspname);
 END LOOP;
END;
$$;
