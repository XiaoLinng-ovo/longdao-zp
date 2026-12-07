-- Durable intent/confirmation ledger. A lost external response must not authorize a replay.
CREATE TABLE public.channel_publication_executions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 connection_id uuid NOT NULL,
 job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
 draft_revision integer NOT NULL CHECK(draft_revision>0),
 source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 session_id uuid,
 state text NOT NULL DEFAULT 'opening' CHECK(state IN ('opening','waiting_login','needs_attention',
  'awaiting_confirmation','submitting','submitted','pending_review','published','unknown','failed','cancelled')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 snapshot jsonb CHECK(snapshot IS NULL OR jsonb_typeof(snapshot)='object'),
 confirmation_digest text CHECK(confirmation_digest IS NULL OR confirmation_digest ~ '^[a-f0-9]{64}$'),
 confirmation_expires_at timestamptz,
 reason text NOT NULL DEFAULT '' CHECK(length(reason)<=1000),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,id),
 FOREIGN KEY(organization_id,connection_id,owner_user_id)
  REFERENCES public.channel_browser_connections(organization_id,id,owner_user_id)
);
CREATE UNIQUE INDEX channel_publication_execution_unresolved ON public.channel_publication_executions
 (organization_id,connection_id,job_id) WHERE state NOT IN ('failed','cancelled');
CREATE INDEX channel_publication_executions_owner_job ON public.channel_publication_executions(organization_id,owner_user_id,job_id);

DO $$
DECLARE definition text; updated text; function_name text; target record;
BEGIN
 FOREACH function_name IN ARRAY ARRAY['public.initialize_organization_schema(uuid)','public.organization_business_tables()'] LOOP
  SELECT pg_get_functiondef(function_name::regprocedure) INTO definition;
  updated:=replace(definition,'''channel_resume_events'',','''channel_publication_executions'', ''channel_resume_events'',');
  IF updated=definition THEN RAISE EXCEPTION 'CHANNEL_PUBLICATION_EXECUTION_REGISTRATION_FAILED: %',function_name; END IF;
  EXECUTE updated;
 END LOOP;
 FOR target IN SELECT organization_id,schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF target.schema_name<>public.organization_schema_name(target.organization_id)
   OR target.schema_name!~'^company_[0-9a-f]{32}$' THEN RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA'; END IF;
  EXECUTE format('CREATE TABLE %I.channel_publication_executions (LIKE public.channel_publication_executions INCLUDING ALL)',target.schema_name);
  EXECUTE format('ALTER TABLE %I.channel_publication_executions ALTER COLUMN organization_id SET DEFAULT %L::uuid',target.schema_name,target.organization_id);
  EXECUTE format('ALTER TABLE %I.channel_publication_executions
   ADD CONSTRAINT tenant_ownership_check CHECK(organization_id=%L::uuid),
   ADD FOREIGN KEY(organization_id) REFERENCES public.organizations(id),
   ADD FOREIGN KEY(owner_user_id) REFERENCES public.users(id),
   ADD FOREIGN KEY(job_id) REFERENCES %I.jobs(id) ON DELETE CASCADE,
   ADD FOREIGN KEY(organization_id,connection_id,owner_user_id)
    REFERENCES %I.channel_browser_connections(organization_id,id,owner_user_id)',
   target.schema_name,target.organization_id,target.schema_name,target.schema_name);
 END LOOP;
END;
$$;
