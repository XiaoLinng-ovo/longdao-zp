-- Private encrypted state remains in each enterprise schema; never returned by connection APIs.
DO $$
DECLARE target record;
BEGIN
 ALTER TABLE public.channel_browser_connections
  ADD COLUMN credential_revision integer NOT NULL DEFAULT 0 CHECK(credential_revision>=0),
  ADD COLUMN credential_envelope jsonb CHECK(credential_envelope IS NULL OR jsonb_typeof(credential_envelope)='object');
 FOR target IN SELECT organization_id,schema_name FROM public.organization_schemas WHERE schema_name<>'public' LOOP
  IF target.schema_name<>public.organization_schema_name(target.organization_id)
   OR target.schema_name!~'^company_[0-9a-f]{32}$' THEN RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA'; END IF;
  EXECUTE format('ALTER TABLE %I.channel_browser_connections
   ADD COLUMN credential_revision integer NOT NULL DEFAULT 0 CHECK(credential_revision>=0),
   ADD COLUMN credential_envelope jsonb CHECK(credential_envelope IS NULL OR jsonb_typeof(credential_envelope)=''object'')',target.schema_name);
 END LOOP;
END;
$$;

-- Global control-plane reservations, not expiring leases. Never reclaim on time alone.
-- Release only after the owning runtime has confirmed its browser is closed.
CREATE TABLE public.channel_login_runtime_claims (
 slot integer PRIMARY KEY CHECK(slot BETWEEN 1 AND 8),
 session_id uuid NOT NULL UNIQUE,
 runtime_id uuid NOT NULL,
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 connection_id uuid NOT NULL,
 connection_revision integer NOT NULL CHECK(connection_revision>0),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','recovery_required')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(organization_id,owner_user_id) REFERENCES public.organization_members(organization_id,user_id),
 UNIQUE(organization_id,connection_id)
);
CREATE INDEX channel_login_runtime_owner ON public.channel_login_runtime_claims(runtime_id,session_id);
