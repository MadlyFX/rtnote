-- Sign-in for MCP clients: short-lived authorization codes, the access people
-- grant to clients, and the one-time ids of signed client assertions. Only
-- hashes of codes and tokens are stored.
CREATE TABLE mcp_oauth_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON UPDATE CASCADE ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  -- NULL = every notebook, as in api_tokens.
  notebook_ids_json TEXT,
  notebook_access_level TEXT CHECK (notebook_access_level IN ('read', 'write')),
  token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method IN ('none', 'private_key_jwt')),
  client_jwks_uri TEXT,
  client_jwks_json TEXT,
  client_auth_signing_alg TEXT,
  access_token_hash TEXT NOT NULL UNIQUE,
  access_token_expires_at TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  refresh_token_expires_at TEXT NOT NULL,
  -- The refresh token that the current one replaced. Seeing it again after the
  -- rotation means that two parties hold the grant, so the grant is revoked.
  previous_refresh_token_hash TEXT,
  refresh_rotated_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_mcp_oauth_grants_workspace_created
  ON mcp_oauth_grants(workspace_id, created_at DESC);

CREATE INDEX idx_mcp_oauth_grants_user
  ON mcp_oauth_grants(user_id);

CREATE INDEX idx_mcp_oauth_grants_previous_refresh
  ON mcp_oauth_grants(previous_refresh_token_hash)
  WHERE previous_refresh_token_hash IS NOT NULL;

CREATE TABLE mcp_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON UPDATE CASCADE ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
  notebook_ids_json TEXT,
  notebook_access_level TEXT CHECK (notebook_access_level IN ('read', 'write')),
  token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method IN ('none', 'private_key_jwt')),
  client_jwks_uri TEXT,
  client_jwks_json TEXT,
  client_auth_signing_alg TEXT,
  -- Set when the code is used, so that a second use can revoke that grant.
  grant_id TEXT,
  used_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_mcp_oauth_codes_expires
  ON mcp_oauth_codes(expires_at);

CREATE TABLE mcp_oauth_assertion_jtis (
  jti_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_mcp_oauth_assertion_jtis_expires
  ON mcp_oauth_assertion_jtis(expires_at);
