-- SaaS administration metadata. This migration intentionally adds no access
-- to restaurant orders, menu contents, customers, or restaurant sales/payment records.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS created_by_admin BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS saas_usage_daily (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_date DATE NOT NULL DEFAULT CURRENT_DATE,
  action_count INTEGER NOT NULL DEFAULT 0,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, activity_date)
);

CREATE TABLE IF NOT EXISTS saas_restaurant_usage_daily (
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  activity_date DATE NOT NULL DEFAULT CURRENT_DATE,
  action_count INTEGER NOT NULL DEFAULT 0,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (restaurant_id, activity_date)
);

CREATE TABLE IF NOT EXISTS saas_admin_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id UUID NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS saas_admin_audit_log_created_idx
  ON saas_admin_audit_log (created_at DESC);

CREATE TABLE IF NOT EXISTS saas_subscription_overrides (
  owner_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_restaurants INTEGER,
  max_tables_per_restaurant INTEGER,
  max_users_per_restaurant INTEGER,
  custom_price_fcfa INTEGER,
  custom_features JSONB,
  expires_at TIMESTAMPTZ,
  reason TEXT NOT NULL,
  updated_by UUID NOT NULL REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE saas_subscription_overrides
  ADD COLUMN IF NOT EXISTS custom_price_fcfa INTEGER,
  ADD COLUMN IF NOT EXISTS custom_features JSONB;

CREATE TABLE IF NOT EXISTS saas_subscription_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
  plan_name TEXT NOT NULL,
  amount_fcfa BIGINT NOT NULL CHECK (amount_fcfa > 0),
  payment_method TEXT NOT NULL
    CHECK (payment_method IN ('cash', 'mobile_money', 'bank_transfer', 'other')),
  reference TEXT,
  note TEXT,
  paid_at TIMESTAMPTZ NOT NULL,
  recorded_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS saas_subscription_payments_paid_at_idx
  ON saas_subscription_payments (paid_at DESC);
CREATE INDEX IF NOT EXISTS saas_subscription_payments_owner_paid_at_idx
  ON saas_subscription_payments (owner_id, paid_at DESC);
