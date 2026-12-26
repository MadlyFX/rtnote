import type { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import type { AppContext, AppEnv } from "./api-context";
import {
  IMPORT_ORIGIN_KEY_PATTERN,
  IMPORT_ORIGIN_LOOKUP_LIMIT,
  IMPORT_ORIGIN_RECORD_LIMIT,
} from "@rtnote/shared/note-import/origins";
import { AppError } from "./app-error";
import { apiError } from "./http-errors";
import { findImportOrigins, recordImportOrigins } from "./import-origin-service";
import { importMemosRecord } from "./memo-service";
import { getActorLabel, getAuditActor, getWorkspaceId, requireScopes } from "./request-auth";
import {
  assertNotebookAccess,
  resolveRequestNotebookAccess,
} from "./token-notebook-access";

const IMPORT_FORMATS = ["evernote", "obsidian", "joplin", "docx", "markdown", "notion"] as const;

const importSchema = z.object({
  importId: z.uuid(),
  format: z.enum(IMPORT_FORMATS),
  notebookId: z.string().trim().min(1),
  items: z.array(z.unknown()).min(1).max(25),
  dryRun: z.boolean().default(false),
});

const originKey = z.string().regex(IMPORT_ORIGIN_KEY_PATTERN);
const originLookupSchema = z.object({
  format: z.enum(IMPORT_FORMATS),
  keys: z.array(originKey).min(1).max(IMPORT_ORIGIN_LOOKUP_LIMIT),
});
const originRecordSchema = z.object({
  format: z.enum(IMPORT_FORMATS),
  items: z.array(z.object({ key: originKey, memoId: z.string().trim().min(1).max(200) })).min(1).max(IMPORT_ORIGIN_RECORD_LIMIT),
});

const importContext = (context: AppContext) => {
  const auth = context.get("auth");
  return JSON.stringify([auth.workspaceId, auth.actorType, auth.actorId]);
};

/** Opt-in guard for import requests, including ordinary folder/resource writes. */
export const registerImportContextGuard = (app: Hono<AppEnv>) => {
  app.use("/api/v1/*", async (context, next) => {
    const expected = context.req.header("x-rtnote-import-context");
    if (expected !== undefined && expected !== importContext(context)) {
      return apiError(context, "import_identity_changed", "The import account or workspace changed.", 409);
    }
    return next();
  });
};

/** Native import uses the same business service and permissions as MCP. */
export const registerImportRoutes = (app: Hono<AppEnv>) => {
  app.get("/api/v1/imports/capabilities", (context) => {
    const denied = requireScopes(context, "read:memos");
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    return context.json({ protocolVersion: 1, maxBatchSize: 25, formats: IMPORT_FORMATS, importContext: importContext(context), accountId: context.get("auth").actorId });
  });
  // Which source notes did an earlier, separate import already complete?
  app.post("/api/v1/imports/origins/lookup", zValidator("json", originLookupSchema), async (context) => {
    const denied = requireScopes(context, "read:memos");
    if (denied) return denied;
    const { format, keys } = context.req.valid("json");
    return context.json({ matches: await findImportOrigins(context.env.storage.db, getWorkspaceId(context), format, keys, await resolveRequestNotebookAccess(context)) });
  });
  app.post("/api/v1/imports/origins", zValidator("json", originRecordSchema), async (context) => {
    const denied = requireScopes(context, "write:memos");
    if (denied) return denied;
    const { format, items } = context.req.valid("json");
    await recordImportOrigins(context.env.storage.db, getWorkspaceId(context), format, items, await resolveRequestNotebookAccess(context));
    return context.json({ ok: true });
  });
  app.post("/api/v1/imports/memos", zValidator("json", importSchema), async (context) => {
    const denied = requireScopes(context, "write:memos");
    if (denied) return denied;
    const input = context.req.valid("json");
    try {
      assertNotebookAccess(
        await resolveRequestNotebookAccess(context),
        "write",
        input.notebookId,
        "import memos",
      );
      return context.json(await importMemosRecord(context.env.storage.db, getWorkspaceId(context), {
        source: `third-party-${input.format}-${input.importId}`,
        notebookId: input.notebookId,
        items: input.items,
        dryRun: input.dryRun,
        actor: getAuditActor(context),
        actorLabel: getActorLabel(context),
        notebookAccess: await resolveRequestNotebookAccess(context),
      }));
    } catch (error) {
      if (error instanceof AppError) return apiError(context, error.code, error.message, error.status);
      throw error;
    }
  });
};
