import {
  ApiTokenCreateSchema,
  ApiTokenUpdateSchema,
  type ApiToken,
  type CreatedApiToken,
} from "@rtnote/shared";
import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { auditStatement } from "./audit";
import type { AppContext, AppEnv } from "./api-context";
import { encryptApiTokenValue, resolveReadableApiTokenValue } from "./api-token-encryption";
import { randomToken } from "./auth-crypto";
import { createId, isoNow, parseJsonArray } from "./entity-utils";
import { apiError, badRequest, notFound } from "./http-errors";
import { notebookIdsBind, parseNotebookAccessLevel, parseNotebookIdsJson } from "./token-notebook-access";
import {
  ALL_TOKEN_SCOPES,
  getAuditActor,
  getWorkspaceId,
  normalizeTokenScopes,
  requireUser,
} from "./request-auth";
import type { DatabaseAdapter } from "./storage-contract";

const API_TOKEN_BYTES = 32;
const API_TOKEN_PREFIX = "eev";

export type ApiTokenRow = {
  id: string;
  name: string;
  token_hash?: string;
  token_value: string | null;
  token_value_encrypted?: string | null;
  scopes_json: string;
  notebook_ids_json: string | null;
  notebook_access_level: string | null;
  last_used_at: string | null;
  expires_at: string | null;
  is_revoked: number;
  created_at: string;
  workspace_id: string;
};

type ApiTokenRouteDependencies = {
  sha256: (value: string) => Promise<string>;
};

export const mapApiToken = (row: ApiTokenRow, resolvedToken?: string | null): ApiToken => ({
  id: row.id,
  name: row.name,
  token: resolvedToken !== undefined ? resolvedToken : row.token_value,
  scopes: parseJsonArray(row.scopes_json),
  notebookIds: parseNotebookIdsJson(row.notebook_ids_json),
  notebookAccessLevel: parseNotebookAccessLevel(row.notebook_access_level),
  lastUsedAt: row.last_used_at,
  expiresAt: row.expires_at,
  isRevoked: Boolean(row.is_revoked),
  createdAt: row.created_at,
});

const getApiTokenRow = (
  database: DatabaseAdapter,
  id: string,
  workspaceId: string,
) => database.prepare(
  `SELECT id, name, token_hash, token_value, token_value_encrypted, scopes_json, notebook_ids_json, notebook_access_level, last_used_at, expires_at, is_revoked, created_at, workspace_id
   FROM api_tokens
   WHERE id = ? AND workspace_id = ?`,
).bind(id, workspaceId).first<ApiTokenRow>();

/**
 * Rejects ids that are not live notebooks of the workspace, so a typo cannot
 * silently grant nothing. Deleting a listed notebook later just narrows the
 * token. Returns an error response, or null when every id is valid.
 */
export const validateNotebookIds = async (
  context: AppContext,
  workspaceId: string,
  ids: string[],
): Promise<Response | null> => {
  if (ids.length === 0) return null;
  // One JSON bind through json_each keeps large grant lists within D1's
  // per-statement bound-parameter limit.
  const rows = await context.env.storage.db.prepare(
    `SELECT id FROM notebooks WHERE workspace_id = ? AND is_deleted = 0 AND id IN (SELECT value FROM json_each(?))`,
  ).bind(workspaceId, notebookIdsBind(ids)).all<{ id: string }>();
  const known = new Set(rows.results.map((row) => row.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length === 0) return null;
  return apiError(
    context,
    "unknown_notebook",
    `notebookIds references unknown notebooks: ${unknown.join(", ")}`,
    400,
  );
};

export const registerApiTokenRoutes = (
  app: Hono<AppEnv>,
  dependencies: ApiTokenRouteDependencies,
) => {
  app.get("/api/v1/api-tokens", async (context) => {
    const userOnly = requireUser(context);
    if (userOnly) return userOnly;

    const rows = await context.env.storage.db.prepare(
      `SELECT id, name, token_hash, token_value, token_value_encrypted, scopes_json, notebook_ids_json, notebook_access_level, last_used_at, expires_at, is_revoked, created_at, workspace_id
       FROM api_tokens
       WHERE workspace_id = ?
       ORDER BY is_revoked ASC, created_at DESC
       LIMIT 200`,
    ).bind(getWorkspaceId(context)).all<ApiTokenRow>();

    const apiTokens = await Promise.all(
      rows.results.map(async (row) => {
        const resolvedToken = await resolveReadableApiTokenValue(row, context.env, {
          db: context.env.storage.db,
          sha256: dependencies.sha256,
        });
        return mapApiToken(row, resolvedToken);
      }),
    );

    return context.json({
      apiTokens,
      availableScopes: ALL_TOKEN_SCOPES,
    });
  });

  app.post(
    "/api/v1/api-tokens",
    zValidator("json", ApiTokenCreateSchema),
    async (context) => {
      const userOnly = requireUser(context);
      if (userOnly) return userOnly;

      const input = context.req.valid("json");
      const scopes = normalizeTokenScopes(input.scopes);
      if (!scopes) return badRequest(context, "Token scope is not supported.");

      // Clients that predate notebook limits omit the field and get a token
      // that reaches every notebook, as before.
      const notebookIds = input.notebookIds ?? null;
      const notebookAccessLevel = notebookIds ? input.notebookAccessLevel ?? "read" : null;
      const notebookDenied = await validateNotebookIds(context, getWorkspaceId(context), notebookIds ?? []);
      if (notebookDenied) return notebookDenied;

      const id = createId("tok");
      const token = `${API_TOKEN_PREFIX}_${randomToken(API_TOKEN_BYTES)}`;
      const tokenHash = await dependencies.sha256(token);
      const encryptedToken = await encryptApiTokenValue(token, id, context.env);
      const now = isoNow();
      const actor = getAuditActor(context);
      const workspaceId = getWorkspaceId(context);
      await context.env.storage.db.batch([
        context.env.storage.db.prepare(
          `INSERT INTO api_tokens (id, workspace_id, name, token_hash, token_value, token_value_encrypted, scopes_json, notebook_ids_json, notebook_access_level, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          workspaceId,
          input.name,
          tokenHash,
          null,
          encryptedToken,
          JSON.stringify(scopes),
          notebookIds ? JSON.stringify(notebookIds) : null,
          notebookAccessLevel,
          input.expiresAt ?? null,
          now,
        ),
        auditStatement(
          context.env.storage.db,
          actor.actorType,
          actor.actorId,
          "api_token.create",
          "api_token",
          id,
          { name: input.name, scopes, expiresAt: input.expiresAt ?? null, notebookIds, notebookAccessLevel },
        ),
      ]);

      const row = await getApiTokenRow(context.env.storage.db, id, workspaceId);
      if (!row) return notFound(context, "API token not found");
      return context.json(
        { token, apiToken: mapApiToken(row, encryptedToken ? token : null) } satisfies CreatedApiToken,
        201,
      );
    },
  );

  app.patch(
    "/api/v1/api-tokens/:id",
    zValidator("json", ApiTokenUpdateSchema),
    async (context) => {
      const userOnly = requireUser(context);
      if (userOnly) return userOnly;

      const id = context.req.param("id");
      const workspaceId = getWorkspaceId(context);
      const current = await getApiTokenRow(context.env.storage.db, id, workspaceId);
      if (!current) return notFound(context, "API token not found");

      const input = context.req.valid("json");
      // Only the fields the request explicitly changes are updated, so a
      // metadata-only PATCH can never overwrite a concurrent permission
      // change, and unchanged grants referencing deleted notebooks are not
      // re-validated (only newly set grants are).
      const scopes = input.scopes !== undefined
        ? normalizeTokenScopes(input.scopes)
        : null;
      if (input.scopes !== undefined && !scopes) {
        return badRequest(context, "Token scope is not supported.");
      }

      // Omitted = keep the stored value untouched, even a damaged one, which
      // still means no access. Null = every notebook.
      const notebookIds = input.notebookIds;
      if (notebookIds) {
        const notebookDenied = await validateNotebookIds(context, workspaceId, notebookIds);
        if (notebookDenied) return notebookDenied;
      }

      const assignments: string[] = [];
      const binds: (string | null)[] = [];
      const assign = (column: string, value: string | null) => {
        assignments.push(`${column} = ?`);
        binds.push(value);
      };
      if (input.name !== undefined) assign("name", input.name);
      if (scopes) assign("scopes_json", JSON.stringify(scopes));
      if (input.expiresAt !== undefined) assign("expires_at", input.expiresAt);
      if (notebookIds !== undefined) assign("notebook_ids_json", notebookIds ? JSON.stringify(notebookIds) : null);
      if (notebookIds === null) assign("notebook_access_level", null);
      else if (input.notebookAccessLevel !== undefined) assign("notebook_access_level", input.notebookAccessLevel);

      const actor = getAuditActor(context);
      await context.env.storage.db.batch([
        context.env.storage.db.prepare(
          `UPDATE api_tokens SET ${assignments.join(", ")} WHERE id = ? AND workspace_id = ?`,
        ).bind(...binds, id, workspaceId),
        auditStatement(
          context.env.storage.db,
          actor.actorType,
          actor.actorId,
          "api_token.update",
          "api_token",
          id,
          {
            changes: { ...input, ...(scopes ? { scopes } : {}) },
            previous: {
              name: current.name,
              scopes: parseJsonArray(current.scopes_json),
              expiresAt: current.expires_at,
              notebookIds: parseNotebookIdsJson(current.notebook_ids_json),
              notebookAccessLevel: parseNotebookAccessLevel(current.notebook_access_level),
            },
          },
        ),
      ]);

      const row = await getApiTokenRow(context.env.storage.db, id, workspaceId);
      if (!row) return notFound(context, "API token not found");
      const token = await resolveReadableApiTokenValue(row, context.env, {
        db: context.env.storage.db,
        sha256: dependencies.sha256,
      });
      return context.json({ apiToken: mapApiToken(row, token) });
    },
  );

  app.delete("/api/v1/api-tokens/:id", async (context) => {
    const userOnly = requireUser(context);
    if (userOnly) return userOnly;

    const id = context.req.param("id");
    const actor = getAuditActor(context);
    await context.env.storage.db.batch([
      context.env.storage.db.prepare(
        `DELETE FROM api_tokens WHERE id = ? AND workspace_id = ?`,
      ).bind(id, getWorkspaceId(context)),
      auditStatement(
        context.env.storage.db,
        actor.actorType,
        actor.actorId,
        "api_token.delete",
        "api_token",
        id,
        {},
      ),
    ]);
    return context.json({ ok: true });
  });
};
