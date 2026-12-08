INSERT INTO public.system_settings (key, value) VALUES
  ('platform_runtime:channel_integrations', '{"values":{"CHANNEL_BOSS_ENABLED":"false","CHANNEL_LIEPIN_ENABLED":"false","CHANNEL_51JOB_ENABLED":"false","CHANNEL_OFFICIAL_SITE_ENABLED":"false"},"secrets_ciphertext":null}'::jsonb),
  ('platform_runtime:dingtalk', '{"values":{},"secrets_ciphertext":null}'::jsonb),
  ('platform_runtime:smtp', '{"values":{},"secrets_ciphertext":null}'::jsonb),
  ('platform_runtime:resume_security', '{"values":{"virusScanEnabled":false},"secrets_ciphertext":null}'::jsonb),
  ('platform_runtime:channel_publication', '{"values":{"enabled":false},"secrets_ciphertext":null}'::jsonb)
ON CONFLICT (key) DO NOTHING;
