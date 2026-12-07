-- Exact account-scoped job mappings. This migration does not publish or bind platform accounts.
CREATE TABLE public.channel_job_bindings (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 connection_id uuid NOT NULL,
 job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE RESTRICT,
 external_job_id text NOT NULL CHECK(length(external_job_id) BETWEEN 1 AND 256 AND external_job_id=btrim(external_job_id)),
 filter_policy jsonb NOT NULL CHECK(jsonb_typeof(filter_policy)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(organization_id,connection_id,owner_user_id)
  REFERENCES public.channel_browser_connections(organization_id,id,owner_user_id),
 UNIQUE(organization_id,id),
 UNIQUE(organization_id,connection_id,external_job_id)
);
CREATE INDEX channel_job_bindings_owner ON public.channel_job_bindings(organization_id,owner_user_id,job_id);

DO $$
DECLARE definition text; updated text; function_name text; target record;
BEGIN
 FOREACH function_name IN ARRAY ARRAY['public.initialize_organization_schema(uuid)','public.organization_business_tables()'] LOOP
  SELECT pg_get_functiondef(function_name::regprocedure) INTO definition;
  updated:=replace(definition,'''channel_resume_events'',','''channel_job_bindings'', ''channel_resume_events'',');
  IF updated=definition THEN RAISE EXCEPTION 'CHANNEL_JOB_BINDING_SCHEMA_REGISTRATION_FAILED: %',function_name; END IF;
  EXECUTE updated;
 END LOOP;
 FOR target IN SELECT organization_id,schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF target.schema_name<>public.organization_schema_name(target.organization_id)
   OR target.schema_name!~'^company_[0-9a-f]{32}$' THEN RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA'; END IF;
  EXECUTE format('CREATE TABLE %I.channel_job_bindings (LIKE public.channel_job_bindings INCLUDING ALL)',target.schema_name);
  EXECUTE format('ALTER TABLE %I.channel_job_bindings ALTER COLUMN organization_id SET DEFAULT %L::uuid',target.schema_name,target.organization_id);
  EXECUTE format('ALTER TABLE %I.channel_job_bindings
   ADD CONSTRAINT tenant_ownership_check CHECK(organization_id=%L::uuid),
   ADD FOREIGN KEY(organization_id) REFERENCES public.organizations(id),
   ADD FOREIGN KEY(owner_user_id) REFERENCES public.users(id),
   ADD FOREIGN KEY(job_id) REFERENCES %I.jobs(id) ON DELETE RESTRICT,
   ADD FOREIGN KEY(organization_id,connection_id,owner_user_id)
    REFERENCES %I.channel_browser_connections(organization_id,id,owner_user_id)',
   target.schema_name,target.organization_id,target.schema_name,target.schema_name);
 END LOOP;
END;
$$;
