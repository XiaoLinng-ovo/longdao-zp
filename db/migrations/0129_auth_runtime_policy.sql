INSERT INTO public.system_settings (key, value) VALUES
  ('runtime.auth_mfa_required', 'false'::jsonb),
  ('runtime.auth_mfa_exempt_emails', '""'::jsonb),
  ('runtime.turnstile_enabled', 'false'::jsonb),
  ('runtime.turnstile_site_key', '""'::jsonb),
  ('runtime.resume_upload_relax_origin', 'false'::jsonb),
  ('runtime.idempotency_enabled', 'true'::jsonb),
  ('platform_runtime:auth_security', '{"values":{},"secrets_ciphertext":null}'::jsonb)
ON CONFLICT (key) DO NOTHING;
