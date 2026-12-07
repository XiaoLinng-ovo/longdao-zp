-- Dormant foundation only: no account is logged in or opted in by this migration.
CREATE TABLE public.channel_browser_connections (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 provider text NOT NULL CHECK(provider IN ('boss','liepin','51job')),
 label text NOT NULL CHECK(length(btrim(label)) BETWEEN 1 AND 80),
 status text NOT NULL DEFAULT 'login_required'
  CHECK(status IN ('login_required','ready_idle','running','needs_verification','disabled')),
 automation_enabled boolean NOT NULL DEFAULT false,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 last_verified_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,id), UNIQUE(organization_id,id,owner_user_id),
 FOREIGN KEY(organization_id,owner_user_id) REFERENCES public.organization_members(organization_id,user_id)
);
CREATE INDEX channel_browser_connections_owner ON public.channel_browser_connections(organization_id,owner_user_id,created_at,id);

CREATE TABLE public.channel_batch_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 business_date date NOT NULL,
 phase text NOT NULL CHECK(phase IN ('request_resume','collect_resume')),
 timezone text NOT NULL DEFAULT 'Asia/Shanghai' CHECK(timezone='Asia/Shanghai'),
 starts_at timestamptz NOT NULL, dispatch_until timestamptz NOT NULL,
 cutoff_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(dispatch_until>starts_at), CHECK(cutoff_at=starts_at),
 UNIQUE(organization_id,id), UNIQUE(organization_id,business_date,phase)
);

CREATE TABLE public.channel_batch_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 batch_id uuid NOT NULL, connection_id uuid NOT NULL, owner_user_id uuid NOT NULL,
 connection_revision integer NOT NULL CHECK(connection_revision>0),
 status text NOT NULL DEFAULT 'queued'
  CHECK(status IN ('queued','processing','completed','login_required','needs_attention','deferred','cancelled','recovery_required')),
 cursor jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(cursor)='object'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(organization_id,batch_id) REFERENCES public.channel_batch_runs(organization_id,id),
 FOREIGN KEY(organization_id,connection_id,owner_user_id)
  REFERENCES public.channel_browser_connections(organization_id,id,owner_user_id),
 UNIQUE(organization_id,batch_id,connection_id)
);
CREATE INDEX channel_batch_accounts_queue ON public.channel_batch_accounts(organization_id,status,created_at,id);

-- Register all three tables in both initialization and fail-closed readiness.
DO $$
DECLARE definition text; updated text; function_name text;
BEGIN
 FOREACH function_name IN ARRAY ARRAY['public.initialize_organization_schema(uuid)','public.organization_business_tables()'] LOOP
  SELECT pg_get_functiondef(function_name::regprocedure) INTO definition;
  updated:=replace(definition,'''channel_resume_events'',',
   '''channel_browser_connections'', ''channel_batch_runs'', ''channel_batch_accounts'', ''channel_resume_events'',');
  IF updated=definition THEN RAISE EXCEPTION 'CHANNEL_AUTOMATION_SCHEMA_REGISTRATION_FAILED: %',function_name; END IF;
  EXECUTE updated;
 END LOOP;
END;
$$;

-- Existing schemas need explicit tenant checks and local business foreign keys.
DO $$
DECLARE target record; table_name text;
BEGIN
 FOR target IN SELECT organization_id,schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF target.schema_name<>public.organization_schema_name(target.organization_id)
   OR target.schema_name!~'^company_[0-9a-f]{32}$' THEN RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA'; END IF;
  FOREACH table_name IN ARRAY ARRAY['channel_browser_connections','channel_batch_runs','channel_batch_accounts'] LOOP
   EXECUTE format('CREATE TABLE %I.%I (LIKE public.%I INCLUDING ALL)',target.schema_name,table_name,table_name);
   EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN organization_id SET DEFAULT %L::uuid',target.schema_name,table_name,target.organization_id);
   EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT tenant_ownership_check CHECK(organization_id=%L::uuid)',target.schema_name,table_name,target.organization_id);
   EXECUTE format('ALTER TABLE %I.%I ADD FOREIGN KEY(organization_id) REFERENCES public.organizations(id)',target.schema_name,table_name);
  END LOOP;
  EXECUTE format('ALTER TABLE %I.channel_browser_connections ADD FOREIGN KEY(owner_user_id) REFERENCES public.users(id),
   ADD FOREIGN KEY(organization_id,owner_user_id) REFERENCES public.organization_members(organization_id,user_id)',target.schema_name);
  EXECUTE format('ALTER TABLE %I.channel_batch_accounts
   ADD FOREIGN KEY(organization_id,batch_id) REFERENCES %I.channel_batch_runs(organization_id,id),
   ADD FOREIGN KEY(organization_id,connection_id,owner_user_id) REFERENCES %I.channel_browser_connections(organization_id,id,owner_user_id)',
   target.schema_name,target.schema_name,target.schema_name);
 END LOOP;
END;
$$;
