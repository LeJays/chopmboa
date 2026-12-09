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
ALTER TABLE saas_subscription_payments
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS corrected_by UUID REFERENCES users(id);

CREATE INDEX IF NOT EXISTS saas_subscription_payments_paid_at_idx
  ON saas_subscription_payments (paid_at DESC);
CREATE INDEX IF NOT EXISTS saas_subscription_payments_owner_paid_at_idx
  ON saas_subscription_payments (owner_id, paid_at DESC);

CREATE TABLE IF NOT EXISTS saas_support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS saas_support_tickets_status_idx ON saas_support_tickets (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS saas_support_replies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES saas_support_tickets(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saas_runtime_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  severity TEXT NOT NULL,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inventory_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL, unit TEXT NOT NULL, quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
  min_quantity NUMERIC(14,3) NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(restaurant_id,name)
);
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id);
CREATE TABLE IF NOT EXISTS inventory_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id), quantity_delta NUMERIC(14,3) NOT NULL, reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS movement_type TEXT NOT NULL DEFAULT 'adjustment',
  ADD COLUMN IF NOT EXISTS service_day_id UUID,
  ADD COLUMN IF NOT EXISTS balance_after NUMERIC(14,3);
ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS source_order_id UUID REFERENCES orders(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS inventory_service_days (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  service_date DATE NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('live','summary','mixed')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
  opened_by UUID NOT NULL REFERENCES users(id), closed_by UUID REFERENCES users(id),
  opening_note TEXT, closing_note TEXT, opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), closed_at TIMESTAMPTZ,
  UNIQUE(restaurant_id,service_date)
);
CREATE TABLE IF NOT EXISTS inventory_service_day_items (
  service_day_id UUID NOT NULL REFERENCES inventory_service_days(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  opening_quantity NUMERIC(14,3) NOT NULL, closing_quantity NUMERIC(14,3),
  logged_usage_quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
  reported_usage_quantity NUMERIC(14,3), variance_quantity NUMERIC(14,3),
  PRIMARY KEY(service_day_id,inventory_item_id)
);
DO $$ BEGIN ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_service_day_fk FOREIGN KEY(service_day_id) REFERENCES inventory_service_days(id) ON DELETE SET NULL; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS inventory_movements_item_created_idx ON inventory_movements(item_id,created_at DESC);
CREATE INDEX IF NOT EXISTS inventory_movements_service_day_idx ON inventory_movements(service_day_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_movements_order_recipe_once_idx ON inventory_movements(source_order_id,item_id) WHERE source_order_id IS NOT NULL AND movement_type='recipe_consumption';
CREATE INDEX IF NOT EXISTS inventory_service_days_restaurant_date_idx ON inventory_service_days(restaurant_id,service_date DESC);
CREATE TABLE IF NOT EXISTS menu_recipes (
  menu_item_id UUID NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  quantity NUMERIC(14,3) NOT NULL CHECK(quantity>0), PRIMARY KEY(menu_item_id,inventory_item_id)
);
CREATE TABLE IF NOT EXISTS restaurant_staff_permissions (
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL, allowed BOOLEAN NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(restaurant_id,user_id,permission)
);
CREATE TABLE IF NOT EXISTS kitchen_stations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(restaurant_id,name)
);
CREATE TABLE IF NOT EXISTS menu_item_kitchen_stations (
  menu_item_id UUID PRIMARY KEY REFERENCES menu_items(id) ON DELETE CASCADE,
  station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS order_item_kitchen_status (
  order_item_id UUID PRIMARY KEY REFERENCES order_items(id) ON DELETE CASCADE,
  station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','ready')),
  started_at TIMESTAMPTZ, ready_at TIMESTAMPTZ
);

-- Clé d'idempotence pour empêcher les commandes en double après une coupure réseau.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS orders_restaurant_client_request_uidx
  ON orders(restaurant_id, client_request_id) WHERE client_request_id IS NOT NULL;
