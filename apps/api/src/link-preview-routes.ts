import type { LinkPreview } from "@rtnote/shared";
import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppEnv, Bindings } from "./api-context";
import { apiError } from "./http-errors";
import { decodeHtml, parseLinkPreviewHtml } from "./link-preview-html";
import { validatePublicUrl } from "./public-network-policy";
import { getWorkspaceId, requireUser } from "./request-auth";

const TIMEOUT_MS = 6_000;
/** The head of a page is at its start, so a longer page is cut off, not refused. */
const MAX_BYTES = 512 * 1_024;
const MAX_REDIRECTS = 3;
const MAX_CONCURRENT = 4;

type PublicFetch = NonNullable<Bindings["publicNetworkFetch"]>;

const readStart = async (response: Response, signal: AbortSignal) => {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0;
  try {
    while (size < MAX_BYTES) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, MAX_BYTES - size);
      bytes.set(chunk, size);
      size += chunk.byteLength;
    }
    signal.throwIfAborted();
    return bytes.subarray(0, size);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
};

const publicPageUrl = (value: string, base?: string) => {
  const url = new URL(value, base);
  url.hash = "";
  return validatePublicUrl(url.href);
};

/**
 * Fetches a public page and returns its title, description and site name. The
 * address rules apply again to every redirect. The transport checks the
 * resolved addresses as well: see `nodePublicFetch`, and the platform's
 * public-only egress on Cloudflare.
 */
export const fetchLinkPreview = async (address: URL, fetchPublic: PublicFetch, signal: AbortSignal): Promise<LinkPreview> => {
  let url = address;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchPublic(url.href, {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml", "user-agent": "RTNote-LinkPreview/1.0" },
      redirect: "manual",
      credentials: "omit",
      signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const isPage = response.ok && /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(contentType);
    if (isPage) return parseLinkPreviewHtml(decodeHtml(await readStart(response, signal), contentType));

    void response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location || redirects >= MAX_REDIRECTS) {
      throw new Error("The address is not a readable page.");
    }
    url = publicPageUrl(location, url.href);
  }
};

export function registerLinkPreviewRoutes(app: Hono<AppEnv>, dependencies: { isDemoMode: (env: Bindings) => boolean }) {
  // Per app instance, like the plugin network route.
  const active = new Map<string, number>();

  app.post(
    "/api/v1/links/preview",
    async (c, next) => requireUser(c) ?? next(),
    bodyLimit({ maxSize: 16_384 }),
    // In the body, not the query, so addresses stay out of request logs.
    zValidator("json", z.object({ url: z.string().min(1).max(4_096) }).strict()),
    async (c) => {
      if (dependencies.isDemoMode(c.env)) {
        return apiError(c, "link_preview_demo_disabled", "Link previews are turned off in the public demo.", 403);
      }
      let url: URL;
      try {
        url = publicPageUrl(c.req.valid("json").url);
      } catch {
        return apiError(c, "link_preview_invalid_url", "Only public HTTPS pages can be previewed.", 400);
      }
      const fetchPublic = c.env.publicNetworkFetch;
      if (!fetchPublic) return apiError(c, "link_preview_unavailable", "This server cannot fetch public pages.", 503);

      const workspaceId = getWorkspaceId(c);
      const count = active.get(workspaceId) ?? 0;
      if (count >= MAX_CONCURRENT) return apiError(c, "link_preview_busy", "Too many previews at once. Try again shortly.", 429);
      active.set(workspaceId, count + 1);
      try {
        const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(TIMEOUT_MS)]);
        c.header("Cache-Control", "no-store");
        return c.json({ preview: await fetchLinkPreview(url, fetchPublic, signal) });
      } catch {
        // One answer for every failure, so replies do not describe the network.
        return apiError(c, "link_preview_failed", "This page could not be previewed.", 502);
      } finally {
        const left = (active.get(workspaceId) ?? 1) - 1;
        if (left) active.set(workspaceId, left);
        else active.delete(workspaceId);
      }
    },
  );
}
