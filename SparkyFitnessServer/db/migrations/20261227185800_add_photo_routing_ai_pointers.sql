ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS fast_vision_ai_service_id UUID
    REFERENCES public.ai_service_settings(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS gate_ai_service_id UUID
    REFERENCES public.ai_service_settings(id) ON DELETE SET NULL;
