import { McpOAuthAuthorizeSchema, type McpOAuthClientMetadata, type McpOAuthGrant } from "@rtnote/shared";
import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppContext, AppEnv, Bindings } from "./api-context";
import { validateNotebookIds } from "./api-token-routes";
import { AppError } from "./app-error";
import { auditStatement } from "./audit";
import { randomToken } from "./auth-crypto";
import { createId, isoNow, parseJsonArray } from "./entity-utils";
import { apiError, forbidden, notFound } from "./http-errors";
import {
  fetchAndVerifyClientMetadata,
  isLoopbackRedirectUrl,
  isSupportedSigningAlg,
  MCP_OAUTH_SUPPORTED_SCOPES,
  MCP_OAUTH_SUPPORTED_SIGNING_ALGS,
  MCP_OAUTH_SUPPORTED_TOKEN_AUTH_METHODS,
  resolveOAuthResource,
  validateCodeChallenge,
  verifyPkceS256,
} from "./mcp-oauth-cimd";
import {
  ACTIVE_MCP_OAUTH_GRANT_SQL,
  MCP_OAUTH_ACCESS_TOKEN_PREFIX,
  MCP_OAUTH_CODE_PREFIX,
  MCP_OAUTH_REFRESH_TOKEN_PREFIX,
  type McpOAuthGrantRow,
} from "./mcp-oauth-grants";
import {
  extractClientIdFromAssertion,
  parseStoredJwksJson,
  verifyPrivateKeyJwtClientAssertion,
} from "./mcp-oauth-jwt";
import { ALL_TOKEN_SCOPES, getWorkspaceId, normalizeTokenScopes, requireUser } from "./request-auth";
import { resolvePublicRequestOrigin } from "./request-origin";
import { parseNotebookAccessLevel, parseNotebookIdsJson } from "./token-notebook-access";

/**
 * Sign-in for MCP clients (OAuth 2.1 with PKCE). A client identifies itself
 * with the https address of a public metadata document, so nobody registers
 * clients or hands out secrets. A signed-in person approves each connection on
 * the /oauth/authorize page; the client then holds a grant that works like an
 * API token with the same scopes and notebook limit.
 */

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FORM_BYTES = 64 * 1024;

/**
 * A client that lost the reply to a refresh, or refreshed twice at once, may
 * send the replaced token again within moments. That is refused. Later reuse
 * means the token leaked, and revokes the grant.
 */
const REFRESH_REUSE_GRACE_MS = 60 * 1000;

type McpOAuthRouteDependencies = {
  sha256: (value: string) => Promise<string>;
  isDemoMode: (environment: Bindings) => boolean;
};

type ClientAuthColumns = Pick<
  McpOAuthGrantRow,
  "client_id" | "token_endpoint_auth_method" | "client_jwks_uri" | "client_jwks_json" | "client_auth_signing_alg"
>;

type ClientKeys = Pick<McpOAuthGrantRow, "client_jwks_uri" | "client_jwks_json" | "client_auth_signing_alg">;

type McpOAuthCodeRow = ClientAuthColumns & Pick<
  McpOAuthGrantRow,
  "workspace_id" | "user_id" | "client_name" | "redirect_uri" | "scopes_json" | "notebook_ids_json" | "notebook_access_level"
> & {
  code_challenge: string;
  grant_id: string | null;
  used_at: string | null;
};

const TOKEN_PATH = "/api/v1/oauth/token";
const REVOKE_PATH = "/api/v1/oauth/revoke";

/** Called by clients, not by signed-in people: a code or token in the body is the credential. */
export const isPublicOAuthPath = (path: string) => path === TOKEN_PATH || path === REVOKE_PATH;

// Clients that run in a browser read these endpoints from their own site. None
// of them uses cookies: possession of a code or token is the only credential.
const allowAnyOrigin = (context: AppContext, methods: string) => {
  context.header("Access-Control-Allow-Origin", "*");
  context.header("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
  context.header("Access-Control-Allow-Methods", methods);
};

const preflight = (methods: string) => (context: AppContext) => {
  allowAnyOrigin(context, methods);
  return context.body(null, 204);
};

const oauthJson = (context: AppContext, body: Record<string, unknown>, status: 200 | 400 | 413 = 200) => {
  allowAnyOrigin(context, "POST, OPTIONS");
  context.header("Cache-Control", "no-store");
  context.header("Pragma", "no-cache");
  return context.json(body, status);
};

/** An error in the shape that RFC 6749 clients expect. */
class OAuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const invalidGrant = (message: string) => new OAuthError("invalid_grant", message);

const oauthEndpoint = (handler: (context: AppContext, body: Record<string, string>) => Promise<Record<string, unknown>>) =>
  async (context: AppContext) => {
    try {
      return oauthJson(context, await handler(context, await readFormBody(context)));
    } catch (error) {
      if (error instanceof OAuthError || (error instanceof AppError && error.status < 500)) {
        return oauthJson(context, { error: error.code, error_description: error.message }, 400);
      }
      throw error;
    }
  };

const readFormBody = async (context: AppContext): Promise<Record<string, string>> => {
  const raw = await context.req.text();
  if (!(context.req.header("content-type") ?? "").toLowerCase().includes("application/json")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OAuthError("invalid_request", "The request body must be a form or a JSON object.");
  }
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
};

const isReadOnlyRequest = (requestedScopes: string[]) =>
  requestedScopes.includes("mcp:read") && !requestedScopes.includes("mcp:write");

const grantedOAuthScope = (row: Pick<McpOAuthGrantRow, "scopes_json" | "notebook_ids_json" | "notebook_access_level">) => {
  const limitedToReading = row.notebook_ids_json !== null && parseNotebookAccessLevel(row.notebook_access_level) === "read";
  const canWrite = !limitedToReading && parseJsonArray(row.scopes_json).some((scope) => scope.startsWith("write:"));
  return canWrite ? "mcp:read mcp:write" : "mcp:read";
};

const toPublicGrant = (row: McpOAuthGrantRow): McpOAuthGrant => ({
  id: row.id,
  clientId: row.client_id,
  clientName: row.client_name,
  scopes: parseJsonArray(row.scopes_json),
  notebookIds: parseNotebookIdsJson(row.notebook_ids_json),
  notebookAccessLevel: parseNotebookAccessLevel(row.notebook_access_level),
  lastUsedAt: row.last_used_at,
  createdAt: row.created_at,
});

export const registerMcpOAuthRoutes = (
  app: Hono<AppEnv>,
  { sha256, isDemoMode }: McpOAuthRouteDependencies,
) => {
  /** Only a person who signed in may approve a client, and there must be an account to tie the grant to. */
  const requireApprover = (context: AppContext) => {
    const userOnly = requireUser(context);
    if (userOnly) return userOnly;
    if (isDemoMode(context.env)) return forbidden(context, "The demo does not connect MCP clients.");
    return context.get("auth").actorId
      ? null
      : forbidden(context, "Turn on sign-in for this server before you connect MCP clients this way.");
  };

  const revokeGrant = async (context: AppContext, grantId: string, reason: string) => {
    const now = isoNow();
    const revoked = await context.env.storage.db.prepare(
      `UPDATE mcp_oauth_grants SET revoked_at = ?, updated_at = ?
       WHERE id = ? AND revoked_at IS NULL
       RETURNING id`,
    ).bind(now, now, grantId).first<{ id: string }>();
    if (!revoked) return;
    await auditStatement(
      context.env.storage.db, "agent", grantId, "mcp_oauth.grant_revoke", "mcp_oauth_grant", grantId, { reason },
    ).run();
  };

  /**
   * Checks the signature of a client that proves its identity with a key.
   * Returns the keys to store when the client has changed them, else null.
   */
  const authenticateClient = async (
    context: AppContext,
    client: ClientAuthColumns,
    body: Record<string, string>,
  ): Promise<ClientKeys | null> => {
    if (client.token_endpoint_auth_method !== "private_key_jwt") return null;

    const origin = resolvePublicRequestOrigin(context);
    const verified = await verifyPrivateKeyJwtClientAssertion({
      clientAssertionType: body.client_assertion_type ?? "",
      clientAssertion: body.client_assertion ?? "",
      expectedClientId: client.client_id,
      expectedAudiences: [`${origin}${TOKEN_PATH}`, `${origin}${REVOKE_PATH}`, origin],
      jwksUri: client.client_jwks_uri,
      jwks: parseStoredJwksJson(client.client_jwks_json),
      expectedSigningAlg: isSupportedSigningAlg(client.client_auth_signing_alg) ? client.client_auth_signing_alg : null,
      publicNetworkFetch: context.env.publicNetworkFetch,
    });

    const { db } = context.env.storage;
    await db.prepare(
      `DELETE FROM mcp_oauth_assertion_jtis
       WHERE jti_hash IN (SELECT jti_hash FROM mcp_oauth_assertion_jtis WHERE expires_at <= ? LIMIT 50)`,
    ).bind(isoNow()).run();
    const firstUse = await db.prepare(
      `INSERT INTO mcp_oauth_assertion_jtis (jti_hash, expires_at) VALUES (?, ?)
       ON CONFLICT(jti_hash) DO NOTHING
       RETURNING jti_hash`,
    ).bind(await sha256(`${client.client_id}\0${verified.jti}`), verified.expiresAt).first<{ jti_hash: string }>();
    if (!firstUse) throw new OAuthError("invalid_client", "This client assertion was already used.");

    const changed = verified.refreshedAuthMetadata;
    return changed && {
      client_jwks_uri: changed.jwksUri,
      client_jwks_json: changed.jwks ? JSON.stringify(changed.jwks) : null,
      client_auth_signing_alg: changed.signingAlg,
    };
  };

  const createTokenPair = async () => {
    const accessToken = `${MCP_OAUTH_ACCESS_TOKEN_PREFIX}${randomToken(32)}`;
    const refreshToken = `${MCP_OAUTH_REFRESH_TOKEN_PREFIX}${randomToken(32)}`;
    const [accessHash, refreshHash] = await Promise.all([sha256(accessToken), sha256(refreshToken)]);
    const now = Date.now();
    return {
      accessToken,
      refreshToken,
      accessHash,
      refreshHash,
      accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
    };
  };

  const tokenResponse = (
    tokens: Awaited<ReturnType<typeof createTokenPair>>,
    row: Parameters<typeof grantedOAuthScope>[0],
  ) => ({
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: tokens.refreshToken,
    scope: grantedOAuthScope(row),
  });

  const exchangeCode = async (context: AppContext, body: Record<string, string>) => {
    const clientId = body.client_id || extractClientIdFromAssertion(body.client_assertion ?? "") || "";
    if (!body.code || !body.redirect_uri || !clientId || !body.code_verifier) {
      throw new OAuthError("invalid_request", "code, redirect_uri, client_id, and code_verifier are required.");
    }
    resolveOAuthResource(body.resource, resolvePublicRequestOrigin(context));

    const { db } = context.env.storage;
    const codeHash = await sha256(body.code);
    const now = isoNow();
    const code = await db.prepare(
      `SELECT * FROM mcp_oauth_codes WHERE code_hash = ? AND expires_at > ?`,
    ).bind(codeHash, now).first<McpOAuthCodeRow>();
    if (!code) throw invalidGrant("The authorization code is invalid or expired.");
    if (code.used_at) {
      // Two parties hold this code, so whoever used it first may be the thief.
      if (code.grant_id) await revokeGrant(context, code.grant_id, "authorization code used twice");
      throw invalidGrant("The authorization code was already used.");
    }
    // Before the code is spent, so that a stranger cannot spend it for this client.
    const changedKeys = await authenticateClient(context, code, body);

    // Every other mistake spends the code: it leaves no second guess.
    const grantId = createId("oauth");
    const claimed = await db.prepare(
      `UPDATE mcp_oauth_codes SET used_at = ?, grant_id = ?
       WHERE code_hash = ? AND used_at IS NULL
       RETURNING code_hash`,
    ).bind(now, grantId, codeHash).first<{ code_hash: string }>();
    if (!claimed) throw invalidGrant("The authorization code was already used.");
    if (code.client_id !== clientId || code.redirect_uri !== body.redirect_uri) {
      throw invalidGrant("client_id or redirect_uri does not match the authorization.");
    }
    if (!(await verifyPkceS256(body.code_verifier, code.code_challenge))) {
      throw invalidGrant("code_verifier does not match the authorization.");
    }

    const tokens = await createTokenPair();
    const keys = changedKeys ?? code;
    await db.batch([
      // Connections that ended would otherwise pile up. The audit log keeps their history.
      db.prepare(
        `DELETE FROM mcp_oauth_grants
         WHERE workspace_id = ? AND (revoked_at IS NOT NULL OR refresh_token_expires_at <= ?)`,
      ).bind(code.workspace_id, now),
      db.prepare(
        `INSERT INTO mcp_oauth_grants (
           id, workspace_id, user_id, client_id, client_name, redirect_uri,
           scopes_json, notebook_ids_json, notebook_access_level,
           token_endpoint_auth_method, client_jwks_uri, client_jwks_json, client_auth_signing_alg,
           access_token_hash, access_token_expires_at, refresh_token_hash, refresh_token_expires_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        grantId, code.workspace_id, code.user_id, code.client_id, code.client_name, code.redirect_uri,
        code.scopes_json, code.notebook_ids_json, code.notebook_access_level,
        code.token_endpoint_auth_method, keys.client_jwks_uri, keys.client_jwks_json, keys.client_auth_signing_alg,
        tokens.accessHash, tokens.accessExpiresAt, tokens.refreshHash, tokens.refreshExpiresAt,
        now, now,
      ),
      auditStatement(db, "agent", grantId, "mcp_oauth.grant_create", "mcp_oauth_grant", grantId, {
        clientId: code.client_id, clientName: code.client_name,
      }),
    ]);
    return tokenResponse(tokens, code);
  };

  const refresh = async (context: AppContext, body: Record<string, string>) => {
    const refreshToken = body.refresh_token ?? "";
    if (!refreshToken) throw new OAuthError("invalid_request", "refresh_token is required.");

    const { db } = context.env.storage;
    const refreshHash = await sha256(refreshToken);
    const now = isoNow();
    const grant = await db.prepare(
      `SELECT g.* FROM mcp_oauth_grants g
       WHERE g.refresh_token_hash = ? AND g.refresh_token_expires_at > ? AND ${ACTIVE_MCP_OAUTH_GRANT_SQL}`,
    ).bind(refreshHash, now).first<McpOAuthGrantRow>();

    if (!grant) {
      const reused = await db.prepare(
        `SELECT id FROM mcp_oauth_grants
         WHERE previous_refresh_token_hash = ? AND refresh_rotated_at <= ? AND revoked_at IS NULL`,
      ).bind(refreshHash, new Date(Date.now() - REFRESH_REUSE_GRACE_MS).toISOString()).first<{ id: string }>();
      if (reused) await revokeGrant(context, reused.id, "replaced refresh token used again");
      throw invalidGrant("The refresh token is invalid, expired, or revoked.");
    }
    if (body.client_id && body.client_id !== grant.client_id) {
      throw invalidGrant("The refresh token belongs to another client.");
    }

    const keys = await authenticateClient(context, grant, body) ?? grant;
    const tokens = await createTokenPair();
    const updated = await db.prepare(
      `UPDATE mcp_oauth_grants
       SET access_token_hash = ?, access_token_expires_at = ?,
           refresh_token_hash = ?, refresh_token_expires_at = ?,
           previous_refresh_token_hash = ?, refresh_rotated_at = ?,
           client_jwks_uri = ?, client_jwks_json = ?, client_auth_signing_alg = ?,
           updated_at = ?
       WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL
       RETURNING id`,
    ).bind(
      tokens.accessHash, tokens.accessExpiresAt,
      tokens.refreshHash, tokens.refreshExpiresAt,
      refreshHash, now,
      keys.client_jwks_uri, keys.client_jwks_json, keys.client_auth_signing_alg,
      now, grant.id, refreshHash,
    ).first<{ id: string }>();
    if (!updated) throw invalidGrant("The refresh token was already used.");
    return tokenResponse(tokens, grant);
  };

  for (const suffix of ["", "/mcp"]) {
    const describe = (path: string, build: (origin: string) => Record<string, unknown>) => {
      app.options(`${path}${suffix}`, preflight("GET, OPTIONS"));
      app.get(`${path}${suffix}`, (context) => {
        allowAnyOrigin(context, "GET, OPTIONS");
        return context.json(build(resolvePublicRequestOrigin(context)));
      });
    };
    describe("/.well-known/oauth-protected-resource", (origin) => ({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [...MCP_OAUTH_SUPPORTED_SCOPES],
    }));
    describe("/.well-known/oauth-authorization-server", (origin) => ({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}${TOKEN_PATH}`,
      revocation_endpoint: `${origin}${REVOKE_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: [...MCP_OAUTH_SUPPORTED_TOKEN_AUTH_METHODS],
      token_endpoint_auth_signing_alg_values_supported: [...MCP_OAUTH_SUPPORTED_SIGNING_ALGS],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...MCP_OAUTH_SUPPORTED_SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }));
  }

  /** Verifies the request that the client put in the /oauth/authorize address. */
  const verifyAuthorizationRequest = async (context: AppContext, request: {
    clientId: string;
    redirectUri: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
    resource?: string | null;
    scope?: string | null;
  }) => {
    validateCodeChallenge(request.codeChallenge, request.codeChallengeMethod);
    resolveOAuthResource(request.resource, resolvePublicRequestOrigin(context));
    return fetchAndVerifyClientMetadata({
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      scope: request.scope,
      publicNetworkFetch: context.env.publicNetworkFetch,
    });
  };

  app.get("/api/v1/oauth/client-metadata", async (context) => {
    const denied = requireApprover(context);
    if (denied) return denied;

    try {
      const client = await verifyAuthorizationRequest(context, {
        clientId: context.req.query("client_id") ?? "",
        redirectUri: context.req.query("redirect_uri") ?? "",
        codeChallenge: context.req.query("code_challenge"),
        codeChallengeMethod: context.req.query("code_challenge_method"),
        resource: context.req.query("resource"),
        scope: context.req.query("scope"),
      });
      return context.json({
        clientId: client.clientId,
        clientHost: new URL(client.clientId).host,
        clientName: client.clientName,
        redirectUri: client.redirectUri,
        redirectsToThisDevice: isLoopbackRedirectUrl(new URL(client.redirectUri)),
        requestedScopes: client.requestedScopes,
        defaultGrantedScopes: isReadOnlyRequest(client.requestedScopes)
          ? ALL_TOKEN_SCOPES.filter((scope) => scope.startsWith("read:"))
          : [...ALL_TOKEN_SCOPES],
      } satisfies McpOAuthClientMetadata);
    } catch (error) {
      if (error instanceof AppError) return apiError(context, error.code, error.message, error.status);
      throw error;
    }
  });

  // zValidator only reads a body declared as JSON. A page on another site
  // cannot send that type without a CORS preflight, which it does not pass.
  app.post("/api/v1/oauth/authorize", zValidator("json", McpOAuthAuthorizeSchema), async (context) => {
    const denied = requireApprover(context);
    if (denied) return denied;

    const input = context.req.valid("json");
    const { db } = context.env.storage;
    const auth = context.get("auth");
    const workspaceId = getWorkspaceId(context);

    let client: Awaited<ReturnType<typeof verifyAuthorizationRequest>>;
    try {
      client = await verifyAuthorizationRequest(context, input);
    } catch (error) {
      if (error instanceof AppError) return apiError(context, error.code, error.message, error.status);
      throw error;
    }

    const sendBack = (params: Record<string, string>) => {
      const target = new URL(client.redirectUri);
      for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
      if (input.state) target.searchParams.set("state", input.state);
      // Lets a client that talks to several servers tell which one answered.
      target.searchParams.set("iss", resolvePublicRequestOrigin(context));
      return context.json({ redirectUrl: target.toString() });
    };

    if (input.decision === "deny") {
      return sendBack({ error: "access_denied", error_description: "The request was denied." });
    }

    const scopes = normalizeTokenScopes(input.scopes ?? []);
    if (!scopes?.length) return apiError(context, "validation_error", "Token scope is not supported.", 400);
    const notebookIds = input.notebookIds ?? null;
    const notebookDenied = await validateNotebookIds(context, workspaceId, notebookIds ?? []);
    if (notebookDenied) return notebookDenied;
    const notebookAccessLevel = notebookIds ? input.notebookAccessLevel ?? "read" : null;

    const code = `${MCP_OAUTH_CODE_PREFIX}${randomToken(32)}`;
    const now = Date.now();
    await db.batch([
      db.prepare(
        `DELETE FROM mcp_oauth_codes
         WHERE code_hash IN (SELECT code_hash FROM mcp_oauth_codes WHERE expires_at <= ? LIMIT 50)`,
      ).bind(new Date(now).toISOString()),
      db.prepare(
        `INSERT INTO mcp_oauth_codes (
           code_hash, workspace_id, user_id, client_id, client_name, redirect_uri, code_challenge,
           scopes_json, notebook_ids_json, notebook_access_level,
           token_endpoint_auth_method, client_jwks_uri, client_jwks_json, client_auth_signing_alg,
           expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        await sha256(code), workspaceId, auth.actorId, client.clientId, client.clientName, client.redirectUri,
        input.codeChallenge, JSON.stringify(scopes), notebookIds ? JSON.stringify(notebookIds) : null, notebookAccessLevel,
        client.tokenEndpointAuthMethod, client.jwksUri, client.jwks ? JSON.stringify(client.jwks) : null,
        client.tokenEndpointAuthSigningAlg,
        new Date(now + CODE_TTL_MS).toISOString(), new Date(now).toISOString(),
      ),
      auditStatement(db, auth.actorType, auth.actorId, "mcp_oauth.authorize", "mcp_oauth_client", client.clientId, {
        clientName: client.clientName, redirectUri: client.redirectUri, scopes, notebookIds, notebookAccessLevel,
      }),
    ]);
    return sendBack({ code });
  });

  for (const path of [TOKEN_PATH, REVOKE_PATH]) {
    app.options(path, preflight("POST, OPTIONS"));
    app.use(path, bodyLimit({
      maxSize: MAX_FORM_BYTES,
      onError: (context) => oauthJson(
        context as AppContext, { error: "invalid_request", error_description: "The request body is too large." }, 413,
      ),
    }));
  }

  app.post(TOKEN_PATH, oauthEndpoint(async (context, body) => {
    if (body.grant_type === "authorization_code") return exchangeCode(context, body);
    if (body.grant_type === "refresh_token") return refresh(context, body);
    throw new OAuthError("unsupported_grant_type", "Use the authorization_code or refresh_token grant type.");
  }));

  app.post(REVOKE_PATH, oauthEndpoint(async (context, body) => {
    if (!body.token) throw new OAuthError("invalid_request", "token is required.");
    const tokenHash = await sha256(body.token);
    const grant = await context.env.storage.db.prepare(
      `SELECT * FROM mcp_oauth_grants
       WHERE revoked_at IS NULL AND (access_token_hash = ? OR refresh_token_hash = ?)`,
    ).bind(tokenHash, tokenHash).first<McpOAuthGrantRow>();
    // An unknown token gets the same answer, as RFC 7009 requires.
    if (grant) {
      await authenticateClient(context, grant, body);
      await revokeGrant(context, grant.id, "revoked by the client");
    }
    return {};
  }));

  app.get("/api/v1/oauth/grants", async (context) => {
    const userOnly = requireUser(context);
    if (userOnly) return userOnly;

    const rows = await context.env.storage.db.prepare(
      `SELECT * FROM mcp_oauth_grants
       WHERE workspace_id = ? AND revoked_at IS NULL AND refresh_token_expires_at > ?
       ORDER BY created_at DESC
       LIMIT 200`,
    ).bind(getWorkspaceId(context), isoNow()).all<McpOAuthGrantRow>();
    return context.json({ grants: rows.results.map(toPublicGrant) });
  });

  app.delete("/api/v1/oauth/grants/:id", async (context) => {
    const userOnly = requireUser(context);
    if (userOnly) return userOnly;

    const { db } = context.env.storage;
    const auth = context.get("auth");
    const now = isoNow();
    const revoked = await db.prepare(
      `UPDATE mcp_oauth_grants SET revoked_at = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL
       RETURNING id, client_id, client_name`,
    ).bind(now, now, context.req.param("id"), getWorkspaceId(context))
      .first<Pick<McpOAuthGrantRow, "id" | "client_id" | "client_name">>();
    if (!revoked) return notFound(context, "Connected client not found");
    await auditStatement(
      db, auth.actorType, auth.actorId, "mcp_oauth.grant_revoke", "mcp_oauth_grant", revoked.id,
      { clientId: revoked.client_id, clientName: revoked.client_name },
    ).run();
    return context.json({ ok: true });
  });
};
