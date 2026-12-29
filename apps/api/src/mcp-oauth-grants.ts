import type { McpOAuthTokenAuthMethod } from "./mcp-oauth-cimd";

export const MCP_OAUTH_ACCESS_TOKEN_PREFIX = "rto_";
export const MCP_OAUTH_REFRESH_TOKEN_PREFIX = "rtr_";
export const MCP_OAUTH_CODE_PREFIX = "rtc_";

export type McpOAuthGrantRow = {
  id: string;
  workspace_id: string;
  user_id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scopes_json: string;
  notebook_ids_json: string | null;
  notebook_access_level: string | null;
  token_endpoint_auth_method: McpOAuthTokenAuthMethod;
  client_jwks_uri: string | null;
  client_jwks_json: string | null;
  client_auth_signing_alg: string | null;
  access_token_expires_at: string;
  refresh_token_expires_at: string;
  last_used_at: string | null;
  created_at: string;
};

/**
 * SQL predicate on table alias `g`: the grant is live and the person who
 * approved it can still use the workspace. Disabling or removing the account
 * therefore stops its connected clients at once.
 */
export const ACTIVE_MCP_OAUTH_GRANT_SQL = `g.revoked_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM users u
    INNER JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = g.workspace_id
    WHERE u.id = g.user_id AND u.is_disabled = 0
  )`;
