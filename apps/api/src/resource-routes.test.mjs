import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { fetchRTNoteApp } from "./index.ts";
import { registerResourceRoutes } from "./resource-routes.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

const resourceRow = {
  id: "res_1",
  memo_id: "memo_1",
  original_memo_id: null,
  bucket_name: "resources",
  object_key: "resource-key",
  storage_config_id: "builtin",
  kind: "attachment",
  mime_type: "application/pdf",
  filename: "report.pdf",
  byte_size: 256,
  sha256: "checksum",
  width: null,
  height: null,
  created_at: "2026-08-08T00:00:00.000Z",
  updated_at: "2026-08-08T00:00:00.000Z",
  memo_title: "Report",
  memo_excerpt: "Quarterly report",
  memo_is_deleted: 0,
};

const agentAuth = {
  kind: "agent",
  actorType: "agent",
  actorId: "token_1",
  username: "automation",
  displayName: null,
  scopes: ["read:resources"],
  workspaceId: "ws_1",
  role: "member",
};

const createEnvironment = () => ({
  storage: {
    db: {
      prepare: (sql) => ({
        first: async () => null,
        bind: () => ({
          all: async () => ({ results: sql.includes("ORDER BY r.created_at") ? [resourceRow] : [] }),
          first: async () => sql.includes("COUNT(*)") ? {
            total_count: 1,
            total_bytes: 256,
            image_count: 0,
            attachment_count: 1,
          } : null,
        }),
      }),
      batch: async () => [],
    },
    resources: {},
  },
});

const createApp = (auth = agentAuth, getResourceRow = async () => null, overrides = {}) => {
  const app = new Hono();
  app.onError((error, context) => context.json({ error: { message: error.message } }, 500));
  app.use("/api/v1/*", async (context, next) => {
    context.set("auth", auth);
    await next();
  });
  registerResourceRoutes(app, {
    clampNumber: (value, min, max) => Math.min(Math.max(value, min), max),
    createAttachmentResource: async () => { throw new Error("Unexpected upload"); },
    createImageResource: async () => { throw new Error("Unexpected upload"); },
    getMemoDetail: async () => null,
    getResourceRow,
    initiateResourceUpload: async () => { throw new Error("Unexpected multipart initialization"); },
    uploadResourcePart: async () => { throw new Error("Unexpected multipart part"); },
    completeResourceUpload: async () => { throw new Error("Unexpected multipart completion"); },
    abortResourceUpload: async () => { throw new Error("Unexpected multipart abort"); },
    replaceResourceContent: async () => { throw new Error("Unexpected resource replacement"); },
    ...overrides,
  });
  return app;
};

describe("resource route contracts", () => {
  test("returns mapped resources and aggregate storage usage", async () => {
    const response = await createApp().request(
      "/api/v1/resources?limit=9999",
      {},
      createEnvironment(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resources: [{
        id: "res_1",
        memoId: "memo_1",
        filename: "report.pdf",
        memoTitle: "Report",
      }],
      summary: {
        totalCount: 1,
        totalBytes: 256,
        imageCount: 0,
        attachmentCount: 1,
      },
    });
  });

  test("enforces write scope before parsing an upload", async () => {
    const response = await createApp().request(
      "/api/v1/memos/memo_1/resources",
      { method: "POST" },
      createEnvironment(),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
  });

  test("lets a memo writer attach an image without the attachment-management scope", async () => {
    const form = new FormData();
    form.append("file", new File([Uint8Array.of(0xff, 0xd8, 0xff)], "cat.jpg", { type: "image/jpeg" }));
    let uploaded = null;
    const response = await createApp(
      { ...agentAuth, scopes: ["write:memos"] },
      async () => null,
      {
        getMemoDetail: async () => ({ id: "memo_1" }),
        createImageResource: async (_context, input) => {
          uploaded = input;
          return { id: "res_1" };
        },
      },
    ).request(
      "/api/v1/memos/memo_1/resources",
      { method: "POST", body: form },
      createEnvironment(),
    );

    expect(response.status).toBe(201);
    expect(uploaded.memoId).toBe("memo_1");
    expect(uploaded.filename).toBe("cat.jpg");
    expect(await response.json()).toMatchObject({ resource: { id: "res_1" } });
  });

  test("replaces resource content with an explicit optimistic-concurrency baseline", async () => {
    let replacement;
    const form = new FormData();
    form.append("file", new File(["scene"], "drawing.excalidraw", { type: "application/vnd.excalidraw+json" }));
    form.append("expectedContentHash", "checksum");
    form.append("mimeType", "application/vnd.excalidraw+json");
    form.append("filename", "drawing.excalidraw");
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => resourceRow,
      {
        replaceResourceContent: async (_context, input) => {
          replacement = input;
          return { ...resourceRow, sha256: "next-checksum", byte_size: 5 };
        },
      },
    ).request(
      "/api/v1/resources/res_1/blob",
      { method: "PUT", body: form },
      createEnvironment(),
    );

    expect(response.status).toBe(200);
    expect(replacement).toMatchObject({
      resourceId: "res_1",
      expectedContentHash: "checksum",
      filename: "drawing.excalidraw",
      mimeType: "application/vnd.excalidraw+json",
    });
    expect(new TextDecoder().decode(replacement.bytes)).toBe("scene");
    expect(await response.json()).toMatchObject({ resource: { id: "res_1", sha256: "next-checksum" } });
  });

  test("only authorized writers can discover safe writeback support", async () => {
    expect((await createApp().request("/api/v1/resources/writeback-capabilities", {}, createEnvironment())).status).toBe(403);
    const response = await createApp({ ...agentAuth, scopes: ["write:resources"] })
      .request("/api/v1/resources/writeback-capabilities", {}, createEnvironment());
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ preserveFilename: true });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  test("the dedicated writeback route always preserves filenames even if the optional field is disabled", async () => {
    let replacement;
    const form = new FormData(); form.append("file", new File(["edit"], "local-copy.xlsx"));
    form.append("expectedContentHash", "checksum"); form.append("preserveFilename", "false");
    const response = await createApp({ ...agentAuth, scopes: ["write:resources"] }, async () => resourceRow, {
      replaceResourceContent: async (_context, input) => { replacement = input; return resourceRow; },
    }).request("/api/v1/resources/res_1/blob/writeback", { method: "PUT", body: form }, createEnvironment());
    expect(response.status).toBe(200); expect(replacement.preserveFilename).toBe(true);
    expect(response.headers.get("X-RTNote-Writeback")).toBe("preserve-filename");
  });

  test("initializes a bounded multipart upload after memo authorization", async () => {
    let input;
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => null,
      {
        getMemoDetail: async () => ({ id: "memo_1" }),
        initiateResourceUpload: async (_context, value) => {
          input = value;
          return {
            id: "upload_1",
            resourceId: "res_1",
            partSize: 8 * 1024 * 1024,
            partCount: 2,
            byteSize: 9 * 1024 * 1024,
            expiresAt: "2026-09-01T00:00:00.000Z",
          };
        },
      },
    ).request(
      "/api/v1/memos/memo_1/resource-uploads",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: "archive.zip",
          mimeType: "application/zip",
          byteSize: 9 * 1024 * 1024,
        }),
      },
      createEnvironment(),
    );

    expect(response.status).toBe(201);
    expect(input).toEqual({
      memoId: "memo_1",
      filename: "archive.zip",
      mimeType: "application/zip",
      byteSize: 9 * 1024 * 1024,
    });
    expect(await response.json()).toMatchObject({ upload: { id: "upload_1", partCount: 2 } });
  });

  test("streams an exact-sized upload part to the multipart service", async () => {
    let streamed = "";
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => null,
      {
        uploadResourcePart: async (_context, uploadId, partNumber, body, byteSize) => {
          streamed = await new Response(body).text();
          expect({ uploadId, partNumber, byteSize }).toEqual({ uploadId: "upload_1", partNumber: 2, byteSize: 4 });
          return { partNumber, byteSize };
        },
      },
    ).request(
      "/api/v1/resource-uploads/upload_1/parts/2",
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "Content-Length": "4" },
        body: "part",
      },
      createEnvironment(),
    );

    expect(response.status).toBe(200);
    expect(streamed).toBe("part");
  });

  test("returns active upload status with uploaded part numbers", async () => {
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => null,
      {
        getResourceUploadStatus: async (_context, uploadId) => ({
          id: uploadId,
          resourceId: "res_1",
          memoId: "memo_1",
          partSize: 5 * 1024 * 1024,
          partCount: 3,
          byteSize: 12 * 1024 * 1024,
          expiresAt: "2026-09-01T00:00:00.000Z",
          uploadedParts: [{ partNumber: 1, contentMd5: null }, { partNumber: 2, contentMd5: null }],
          uploadedBytes: 10 * 1024 * 1024,
        }),
      },
    ).request("/api/v1/resource-uploads/upload_1", {}, createEnvironment());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      upload: {
        id: "upload_1",
        resourceId: "res_1",
        memoId: "memo_1",
        partSize: 5 * 1024 * 1024,
        partCount: 3,
        byteSize: 12 * 1024 * 1024,
        expiresAt: "2026-09-01T00:00:00.000Z",
        uploadedParts: [{ partNumber: 1, contentMd5: null }, { partNumber: 2, contentMd5: null }],
        uploadedBytes: 10 * 1024 * 1024,
      },
    });
  });

  test("serves PDF attachments with UTF-8 filenames inline using an ASCII-safe header", async () => {
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({
        body: new Blob([new Uint8Array(256)]).stream(),
        size: 256,
        writeHttpMetadata: () => {},
      }),
    };
    const response = await createApp(agentAuth, async () => ({
      ...resourceRow,
      filename: "отчёт.pdf",
      storage_config_id: null,
    })).request(
      "/api/v1/resources/res_1/blob",
      {},
      environment,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toBe(
      "inline; filename=\"download.pdf\"; filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82.pdf",
    );
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  });

  test("serves a validated PDF byte range without reading the whole object", async () => {
    const environment = createEnvironment();
    let requestedOptions;
    environment.storage.resources = {
      get: async (_key, options) => {
        requestedOptions = options;
        return {
          body: new Blob([new TextEncoder().encode("2345")]).stream(),
          size: 256,
          range: { offset: 2, length: 4 },
          writeHttpMetadata: () => {},
        };
      },
    };
    const response = await createApp(agentAuth, async () => ({ ...resourceRow, storage_config_id: null })).request(
      "/api/v1/resources/res_1/blob",
      { headers: { Range: "bytes=2-5" } },
      environment,
    );

    expect(requestedOptions).toEqual({ range: { offset: 2, length: 4 } });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 2-5/256");
    expect(response.headers.get("Content-Length")).toBe("4");
    expect(await response.text()).toBe("2345");
  });

  test("serves filename-detected audio inline with a playable MIME type", async () => {
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({
        body: new Blob([new Uint8Array(256)]).stream(),
        size: 256,
        writeHttpMetadata: () => {},
      }),
    };
    const response = await createApp(agentAuth, async () => ({
      ...resourceRow,
      filename: "интервью.flac",
      mime_type: "application/octet-stream",
      storage_config_id: null,
    })).request(
      "/api/v1/resources/res_1/blob",
      {},
      environment,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("audio/flac");
    expect(response.headers.get("Content-Disposition")).toBe(
      "inline; filename=\"download.flac\"; filename*=UTF-8''%D0%B8%D0%BD%D1%82%D0%B5%D1%80%D0%B2%D1%8C%D1%8E.flac",
    );
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  });

  test("serves filename-detected video inline with a playable MIME type", async () => {
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({
        body: new Blob([new Uint8Array(256)]).stream(),
        size: 256,
        writeHttpMetadata: () => {},
      }),
    };
    const response = await createApp(agentAuth, async () => ({
      ...resourceRow,
      filename: "запись.mp4",
      mime_type: "application/octet-stream",
      storage_config_id: null,
    })).request(
      "/api/v1/resources/res_1/blob",
      {},
      environment,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(response.headers.get("Content-Disposition")).toBe(
      "inline; filename=\"download.mp4\"; filename*=UTF-8''%D0%B7%D0%B0%D0%BF%D0%B8%D1%81%D1%8C.mp4",
    );
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  });

  test("rejects unsatisfiable ranges before object storage is read", async () => {
    const environment = createEnvironment();
    let reads = 0;
    environment.storage.resources = { get: async () => { reads += 1; return null; } };
    const response = await createApp(agentAuth, async () => ({ ...resourceRow, storage_config_id: null })).request(
      "/api/v1/resources/res_1/blob",
      { headers: { Range: "bytes=999-" } },
      environment,
    );

    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */256");
    expect(reads).toBe(0);
  });

  test("deletes object bytes before marking the resource deleted", async () => {
    const events = [];
    const environment = createEnvironment();
    environment.storage.resources = {
      delete: async (key) => { events.push(`object:${key}`); },
    };
    environment.storage.db.batch = async () => { events.push("database"); return []; };
    let includeDeleted = false;
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async (_database, _workspaceId, _resourceId, requestedIncludeDeleted) => {
        includeDeleted = requestedIncludeDeleted;
        return { ...resourceRow, storage_config_id: null, is_deleted: 0 };
      },
    ).request(
      "/api/v1/resources/res_1",
      { method: "DELETE" },
      environment,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(includeDeleted).toBe(true);
    expect(events).toEqual(["object:resource-key", "database"]);
  });

  test("leaves the database active when object deletion fails so the request can be retried", async () => {
    const environment = createEnvironment();
    let batches = 0;
    environment.storage.resources = {
      delete: async () => { throw new Error("storage unavailable"); },
    };
    environment.storage.db.batch = async () => { batches += 1; return []; };
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => ({ ...resourceRow, storage_config_id: null, is_deleted: 0 }),
    ).request(
      "/api/v1/resources/res_1",
      { method: "DELETE" },
      environment,
    );

    expect(response.status).toBe(500);
    expect(batches).toBe(0);
  });

  test("retries object cleanup for an already deleted resource without duplicating its audit event", async () => {
    const environment = createEnvironment();
    let deletes = 0;
    let batches = 0;
    environment.storage.resources = {
      delete: async () => { deletes += 1; },
    };
    environment.storage.db.batch = async () => { batches += 1; return []; };
    const response = await createApp(
      { ...agentAuth, scopes: ["write:resources"] },
      async () => ({ ...resourceRow, storage_config_id: null, is_deleted: 1 }),
    ).request(
      "/api/v1/resources/res_1",
      { method: "DELETE" },
      environment,
    );

    expect(response.status).toBe(200);
    expect(deletes).toBe(1);
    expect(batches).toBe(0);
  });
});


test("SVG image and legacy attachment responses are sandboxed without changing original bytes", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  for (const kind of ["image", "attachment"]) {
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({ body: new Blob([svg]).stream(), writeHttpMetadata: () => {} }),
    };
    const response = await createApp(agentAuth, async () => ({
      ...resourceRow, kind, mime_type: "image/svg+xml", filename: "diagram.svg",
      byte_size: new TextEncoder().encode(svg).length, storage_config_id: null,
    })).request("/api/v1/resources/res_1/blob", {}, environment);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox");
    expect(response.headers.get("content-disposition")).toStartWith(kind === "image" ? "inline;" : "attachment;");
    expect(await response.text()).toBe(svg);
  }
});

describe("self-hosted HTTP range and validator headers", () => {
  test("serves 200, 206, and HEAD over Bun.serve with Content-Length, ETag, Last-Modified, and no chunked encoding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rtnote-948-test-"));
    const database = new Database(":memory:");
    let server;
    try {
      database.exec("PRAGMA foreign_keys = ON");
      const migrations = new URL("../../../migrations/", import.meta.url);
      for (const name of (await readdir(migrations)).filter((item) => item.endsWith(".sql")).sort()) {
        database.exec(await readFile(new URL(name, migrations), "utf8"));
      }
      database.run("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_default', 'Personal', 1)");
      const storage = createSelfHostedStorageAdapter(database, directory);
      const payload = new Uint8Array(16384);
      for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
      await storage.resources.put("video/sample.mp4", payload);
      database.run("INSERT INTO notebooks (id, workspace_id, name, created_at, updated_at) VALUES ('nb_1', 'ws_default', 'NB', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')");
      database.run("INSERT INTO memos (id, workspace_id, notebook_id, title, created_at, updated_at) VALUES ('memo_1', 'ws_default', 'nb_1', 'Video', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')");
      database.run("INSERT INTO resources (id, memo_id, kind, mime_type, filename, byte_size, object_key, created_at) VALUES ('res_video', 'memo_1', 'attachment', 'video/mp4', 'sample.mp4', 16384, 'video/sample.mp4', '2026-01-01T00:00:00Z')");

      const environment = {
        storage,
        RTNOTE_ALLOW_UNAUTHENTICATED: "true",
        RTNOTE_RUNTIME: "self-hosted-bun",
      };
      const executionContext = { waitUntil() {}, passThroughOnException() {} };
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => fetchRTNoteApp(request, environment, executionContext),
      });
      const blobUrl = `${server.url}api/v1/resources/res_video/blob`;

      const headResponse = await fetch(blobUrl, { method: "HEAD" });
      expect(headResponse.status).toBe(200);
      expect(headResponse.headers.get("content-length")).toBe("16384");
      expect(headResponse.headers.get("etag")).toMatch(/^"16384-\d+"$/);
      expect(headResponse.headers.get("last-modified")).toBeTruthy();

      const fullResponse = await fetch(blobUrl);
      expect(fullResponse.status).toBe(200);
      expect(fullResponse.headers.get("content-length")).toBe("16384");
      expect(fullResponse.headers.get("transfer-encoding")).toBeNull();
      expect(fullResponse.headers.get("etag")).toBe(headResponse.headers.get("etag"));
      expect(new Uint8Array(await fullResponse.arrayBuffer())).toEqual(payload);

      const cases = [
        { header: "bytes=0-1023", start: 0, end: 1023 },
        { header: "bytes=15000-", start: 15000, end: 16383 },
        { header: "bytes=-128", start: 16256, end: 16383 },
      ];
      for (const item of cases) {
        const expectedLength = item.end - item.start + 1;
        const rangeResponse = await fetch(blobUrl, { headers: { Range: item.header } });
        expect(rangeResponse.status).toBe(206);
        expect(rangeResponse.headers.get("content-length")).toBe(String(expectedLength));
        expect(rangeResponse.headers.get("content-range")).toBe(`bytes ${item.start}-${item.end}/16384`);
        expect(rangeResponse.headers.get("transfer-encoding")).toBeNull();
        expect(rangeResponse.headers.get("etag")).toBe(headResponse.headers.get("etag"));
        expect(rangeResponse.headers.get("last-modified")).toBe(headResponse.headers.get("last-modified"));
        const body = new Uint8Array(await rangeResponse.arrayBuffer());
        expect(body).toEqual(payload.subarray(item.start, item.end + 1));
      }
    } finally {
      server?.stop(true);
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("propagates R2-style httpEtag and uploaded validators when writeHttpMetadata omits them", async () => {
    const uploaded = new Date("2026-12-02T08:00:00.000Z");
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({
        body: new Blob([new TextEncoder().encode("2345")]).stream(),
        blob: async () => new Blob([new TextEncoder().encode("2345")]),
        size: 256,
        range: { offset: 2, length: 4 },
        httpEtag: "\"r2-etag\"",
        uploaded,
        writeHttpMetadata: () => {},
      }),
    };
    const response = await createApp(agentAuth, async () => ({ ...resourceRow, storage_config_id: null })).request(
      "/api/v1/resources/res_1/blob",
      { headers: { Range: "bytes=2-5" } },
      environment,
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe("4");
    expect(response.headers.get("etag")).toBe("\"r2-etag\"");
    expect(response.headers.get("last-modified")).toBe(uploaded.toUTCString());
    expect(await response.text()).toBe("2345");
  });

  test("ignores native R2ObjectBody.blob() method and streams actual resource bytes on 200", async () => {
    const payload = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const environment = createEnvironment();
    environment.storage.resources = {
      get: async () => ({
        body: new Blob([payload]).stream(),
        // Cloudflare R2ObjectBody inherits a Body-style blob() method.
        blob() {
          return Promise.resolve(new Blob([payload]));
        },
        size: payload.byteLength,
        httpEtag: "\"r2-webp-etag\"",
        writeHttpMetadata: (headers) => headers.set("Content-Type", "image/webp"),
      }),
    };
    const response = await createApp(agentAuth, async () => ({
      ...resourceRow,
      kind: "image",
      mime_type: "image/webp",
      filename: "shared.webp",
      byte_size: payload.byteLength,
      storage_config_id: null,
    })).request("/api/v1/resources/res_1/blob", {}, environment);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
  });
});
