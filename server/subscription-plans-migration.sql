-- Monthly SaaS plans and enforceable per-restaurant quotas.
ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS current_period_start TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS billing_months INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS billing_total_fcfa BIGINT;

ALTER TABLE subscription_plans
  ADD COLUMN IF NOT EXISTS max_users_per_restaurant INTEGER,
  ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE saas_subscription_overrides
  ADD COLUMN IF NOT EXISTS max_users_per_restaurant INTEGER,
  ADD COLUMN IF NOT EXISTS custom_features JSONB;

INSERT INTO subscription_plans
  (code, name, price_fcfa, max_restaurants, max_tables_per_restaurant,
   max_users_per_restaurant, features, is_active)
VALUES
  ('discovery', 'Découverte', 5000, 2, 6, 6,
   '["qr_orders","service","cash_payment","mobile_money","basic_reports"]'::jsonb, true),
  ('pro', 'Pro', 10000, 5, 8, 8,
   '["qr_orders","service","cash_payment","mobile_money","full_reports","inventory","delivery","ai_suggestions"]'::jsonb, true),
  ('business', 'Business', 30000, NULL, NULL, NULL,
   '["qr_orders","service","cash_payment","mobile_money","full_reports","inventory","delivery","ai_suggestions","advanced_kds","custom_permissions"]'::jsonb, true)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  price_fcfa = EXCLUDED.price_fcfa,
  max_restaurants = EXCLUDED.max_restaurants,
  max_tables_per_restaurant = EXCLUDED.max_tables_per_restaurant,
  max_users_per_restaurant = EXCLUDED.max_users_per_restaurant,
  features = EXCLUDED.features,
  is_active = true;

UPDATE subscription_plans SET is_active = false WHERE code = 'free';

UPDATE subscriptions AS s
SET plan_id = discovery.id,
    status = 'expired',
    trial_ends_at = NULL,
    current_period_end = NULL
FROM subscription_plans AS old_plan,
     subscription_plans AS discovery
WHERE s.plan_id = old_plan.id
  AND old_plan.code = 'free'
  AND discovery.code = 'discovery';
