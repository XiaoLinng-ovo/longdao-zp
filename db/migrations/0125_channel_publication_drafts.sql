-- Preparation only. A draft never asserts a platform publication or opts into automation.
CREATE TABLE public.channel_publication_drafts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 connection_id uuid NOT NULL,
 job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
 source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 content jsonb NOT NULL CHECK(jsonb_typeof(content)='object'),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(organization_id,connection_id,owner_user_id)
  REFERENCES public.channel_browser_connections(organization_id,id,owner_user_id),
 UNIQUE(organization_id,id),
 UNIQUE(organization_id,owner_user_id,connection_id,job_id)
);
CREATE INDEX channel_publication_drafts_owner_job ON public.channel_publication_drafts(organization_id,owner_user_id,job_id);

DO $$
DECLARE definition text; updated text; function_name text; target record;
BEGIN
 FOREACH function_name IN ARRAY ARRAY['public.initialize_organization_schema(uuid)','public.organization_business_tables()'] LOOP
  SELECT pg_get_functiondef(function_name::regprocedure) INTO definition;
  updated:=replace(definition,'''channel_resume_events'',','''channel_publication_drafts'', ''channel_resume_events'',');
  IF updated=definition THEN RAISE EXCEPTION 'CHANNEL_PUBLICATION_SCHEMA_REGISTRATION_FAILED: %',function_name; END IF;
  EXECUTE updated;
 END LOOP;
 FOR target IN SELECT organization_id,schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF target.schema_name<>public.organization_schema_name(target.organization_id)
   OR target.schema_name!~'^company_[0-9a-f]{32}$' THEN RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA'; END IF;
  EXECUTE format('CREATE TABLE %I.channel_publication_drafts (LIKE public.channel_publication_drafts INCLUDING ALL)',target.schema_name);
  EXECUTE format('ALTER TABLE %I.channel_publication_drafts ALTER COLUMN organization_id SET DEFAULT %L::uuid',target.schema_name,target.organization_id);
  EXECUTE format('ALTER TABLE %I.channel_publication_drafts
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
