-- One durable challenge binds the six-digit code and high-entropy email link.
-- Verification material is HMAC-SHA-256 keyed with BETTER_AUTH_SECRET.
CREATE TABLE auth_email_signin_challenges (
  id TEXT PRIMARY KEY NOT NULL,
  address_hash TEXT NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  link_token_hash TEXT NOT NULL,
  callback_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'consumed', 'superseded', 'locked', 'expired', 'delivery_failed')),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE UNIQUE INDEX ux_auth_email_signin_link_token
  ON auth_email_signin_challenges(link_token_hash);
CREATE UNIQUE INDEX ux_auth_email_signin_active_address
  ON auth_email_signin_challenges(address_hash)
  WHERE status = 'active';
CREATE INDEX ix_auth_email_signin_expiry
  ON auth_email_signin_challenges(expires_at);

-- The key is an HMAC of an address or Cloudflare connecting IP. Rows are
-- updated atomically with UPSERT so limits apply across Worker instances.
CREATE TABLE auth_email_signin_rate_limits (
  key_hash TEXT PRIMARY KEY NOT NULL,
  bucket_type TEXT NOT NULL CHECK (bucket_type IN ('email', 'ip')),
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count >= 1),
  last_sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX ix_auth_email_signin_rate_expiry
  ON auth_email_signin_rate_limits(expires_at);
