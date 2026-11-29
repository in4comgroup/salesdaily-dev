-- The pilot gateway is enabled explicitly after its adapter and credentials
-- are deployed. Preserve the existing default and all process assignments.
INSERT INTO "ai_gateway" (
  "id", "name", "adapter", "catalog_sources", "is_enabled", "is_default", "credentials_env"
) VALUES (
  'yandex', 'Yandex AI Studio', 'yandex-ai-studio', ARRAY['gateway-api'],
  false, false, 'YANDEX_AI_API_KEY'
) ON CONFLICT ("id") DO NOTHING;
