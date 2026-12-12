-- An explicit request to see a product demo can start a sales conversation.
-- Each organization chooses whether to map the template to its funnel.
INSERT INTO signal_category
  (code, pack_code, block_code, family, label_ru, definition_ru, boundary_ru,
   cues_prompt_ru, example_ru, counter_example_ru, weight, score_rule, class,
   kind, effort, asks_us, inbound_only, recipient_role)
VALUES
  ('SALES_DEMO_REQUESTED', 'base', 'A', 'offer', 'Запрошена демонстрация продукта',
   'Клиент просит нас показать продукт или дать демо для оценки перед покупкой.',
   'Предложение поставщика показать свой продукт, отказ от демо и упоминание прошедшего показа не являются запросом.',
   ARRAY['можно демо?', 'покажите продукт в работе', 'can we schedule a demo?'],
   'Хотим попробовать вашу CRM. Можно демо?', 'Предлагаем показать вам нашу CRM.',
   7, 'fixed', 'chance', 'event', 'medium', true, true, 'account')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO signal_stage_rule
  (id, pack_code, code, effect, target_stage_meaning, deal_types, guards, enabled, sort)
VALUES
  ('tpl:base:demo-request', 'base', 'SALES_DEMO_REQUESTED', 'create_deal', 'S1',
   '{}'::text[], '{"minConfidence":"medium","minScore":5}'::jsonb, true, 1)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DO $$
DECLARE v integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM signal_registry_change WHERE id = 'demo-request:category') THEN
    SELECT coalesce(max(version), 0) + 1 INTO v FROM signal_taxonomy_version;
    INSERT INTO signal_taxonomy_version (version, summary)
    VALUES (v, 'Запрос демонстрации продукта и шаблон правила создания сделки');
    INSERT INTO signal_registry_change (id, version, entity, entity_key, action, after) VALUES
      ('demo-request:category', v, 'category', 'SALES_DEMO_REQUESTED', 'create',
       '{"labelRu":"Запрошена демонстрация продукта","weight":7}'::jsonb),
      ('demo-request:stage-rule', v, 'stage_rule', 'tpl:base:demo-request', 'create',
       '{"code":"SALES_DEMO_REQUESTED","effect":"create_deal","targetStageMeaning":"S1"}'::jsonb);
  END IF;
END $$;
