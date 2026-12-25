CREATE TABLE browser_operators (
  operator_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  scope text NOT NULL DEFAULT 'demo' CHECK (scope='demo'),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  password_salt bytea NOT NULL CHECK (octet_length(password_salt)=16),
  password_hash bytea NOT NULL CHECK (octet_length(password_hash)=32),
  disabled_at timestamptz,
  UNIQUE (tenant_id,operator_id),
  FOREIGN KEY (tenant_id,scope) REFERENCES tenants(tenant_id,scope)
);

CREATE TABLE browser_operator_sessions (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest)=32),
  tenant_id text NOT NULL,
  operator_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id,operator_id) REFERENCES browser_operators(tenant_id,operator_id)
);
CREATE INDEX browser_operator_sessions_expiry ON browser_operator_sessions(expires_at,token_digest);
CREATE INDEX browser_operator_sessions_owner ON browser_operator_sessions(tenant_id,operator_id);

CREATE TABLE browser_customer_grants (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest)=32),
  tenant_id text NOT NULL,
  scope text NOT NULL DEFAULT 'demo' CHECK (scope='demo'),
  conversation_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id,scope) REFERENCES tenants(tenant_id,scope),
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,conversation_id)
);
CREATE INDEX browser_customer_grants_expiry ON browser_customer_grants(expires_at,token_digest);
CREATE INDEX browser_customer_grants_owner ON browser_customer_grants(tenant_id,conversation_id);

CREATE TABLE browser_customer_sessions (
  token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest)=32),
  tenant_id text NOT NULL,
  scope text NOT NULL DEFAULT 'demo' CHECK (scope='demo'),
  conversation_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (tenant_id,scope) REFERENCES tenants(tenant_id,scope),
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES conversations(tenant_id,conversation_id)
);
CREATE INDEX browser_customer_sessions_expiry ON browser_customer_sessions(expires_at,token_digest);
CREATE INDEX browser_customer_sessions_owner ON browser_customer_sessions(tenant_id,conversation_id);

CREATE TABLE browser_login_limits (
  bucket smallint PRIMARY KEY CHECK (bucket BETWEEN 0 AND 256),
  reset_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 30)
);
