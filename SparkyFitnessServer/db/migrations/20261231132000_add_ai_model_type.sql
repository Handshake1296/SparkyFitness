ALTER TABLE public.ai_service_settings
  ADD COLUMN IF NOT EXISTS model_type TEXT NOT NULL DEFAULT 'conversation';

ALTER TABLE public.ai_service_settings
  DROP CONSTRAINT IF EXISTS ai_service_settings_model_type_check;

ALTER TABLE public.ai_service_settings
  ADD CONSTRAINT ai_service_settings_model_type_check
  CHECK (model_type = 'conversation' OR (model_type = 'decision' AND service_type = 'openrouter'));
