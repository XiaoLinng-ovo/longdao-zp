-- Control-plane binding; CLI credentials are stored only on the execution host.
CREATE TABLE public.channel_boss_cli_bindings (
 organization_id uuid NOT NULL,
 owner_user_id uuid NOT NULL,
 connection_id uuid NOT NULL UNIQUE,
 account_key text NOT NULL UNIQUE CHECK(account_key ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY (organization_id,owner_user_id),
 FOREIGN KEY (organization_id,owner_user_id) REFERENCES public.organization_members(organization_id,user_id) ON DELETE CASCADE
);

DO $$
DECLARE target record;
BEGIN
 FOR target IN SELECT 'public'::text AS schema_name, NULL::uuid AS organization_id
     UNION ALL SELECT schema_name, organization_id FROM public.organization_schemas WHERE schema_name <> 'public'
 LOOP
  IF target.schema_name <> 'public' AND (target.schema_name !~ '^company_[0-9a-f]{32}$'
   OR target.schema_name <> public.organization_schema_name(target.organization_id)) THEN
   RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA';
  END IF;
  EXECUTE format('ALTER TABLE %I.channel_publication_executions ADD COLUMN boss_receipt_job_id text
    CHECK(boss_receipt_job_id ~ ''^[A-Za-z0-9_-]{1,160}$'')',target.schema_name);
 END LOOP;
END;
$$;
