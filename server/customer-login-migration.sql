-- Comptes clients du marketplace : code OTP par email, sans mot de passe.
-- Les comptes clients sont des lignes de users (global_role = 'customer').
CREATE TABLE IF NOT EXISTS customer_login_codes (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup','login')),
  full_name TEXT,
  phone TEXT,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  remember BOOLEAN NOT NULL DEFAULT true,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS customer_login_codes_email_created_idx
  ON customer_login_codes (lower(email), created_at DESC);
