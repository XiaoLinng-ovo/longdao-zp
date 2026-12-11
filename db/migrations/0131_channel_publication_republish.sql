-- Keep the original outcome and allow only one unsuperseded, non-cancelled attempt.
DO $$
DECLARE target record; old_index text; old_predicate text;
BEGIN
 SELECT pg_get_expr(indpred,indrelid) INTO STRICT old_predicate FROM pg_index
 WHERE indexrelid='public.channel_publication_execution_unresolved'::regclass;
 FOR target IN SELECT 'public'::text AS schema_name, NULL::uuid AS organization_id
     UNION ALL SELECT schema_name, organization_id FROM public.organization_schemas WHERE schema_name <> 'public'
 LOOP
  IF target.schema_name <> 'public' AND (target.schema_name !~ '^company_[0-9a-f]{32}$'
   OR target.schema_name <> public.organization_schema_name(target.organization_id)) THEN
   RAISE EXCEPTION 'INVALID_ORGANIZATION_SCHEMA';
  END IF;
  EXECUTE format('ALTER TABLE %I.channel_publication_executions ADD COLUMN superseded_at timestamptz',target.schema_name);
  SELECT i.relname INTO STRICT old_index FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
  WHERE x.indrelid=format('%I.channel_publication_executions',target.schema_name)::regclass AND x.indisunique
   AND x.indnatts=3 AND pg_get_indexdef(x.indexrelid,1,false)='organization_id'
   AND pg_get_indexdef(x.indexrelid,2,false)='connection_id' AND pg_get_indexdef(x.indexrelid,3,false)='job_id'
   AND pg_get_expr(x.indpred,x.indrelid)=old_predicate;
  EXECUTE format('CREATE UNIQUE INDEX channel_publication_execution_current ON %I.channel_publication_executions
   (organization_id,connection_id,job_id) WHERE superseded_at IS NULL AND state NOT IN (''failed'',''cancelled'')',target.schema_name);
  EXECUTE format('DROP INDEX %I.%I',target.schema_name,old_index);
 END LOOP;
END;
$$;
