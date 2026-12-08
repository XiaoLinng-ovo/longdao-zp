INSERT INTO public.system_settings (key, value) VALUES
  ('runtime.payment_bill_auto_enabled', 'true'::jsonb)
ON CONFLICT (key) DO NOTHING;
