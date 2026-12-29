import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createPublicLookup } from "@rtnote/public-network/node";
import { parseLinkPreviewHtml } from "./link-preview-html.ts";
import { registerLinkPreviewRoutes } from "./link-preview-routes.ts";

const page = (html, headers = {}) => new Response(html, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const redirect = (location) => new Response(null, { status: 302, headers: { location } });

const fixture = ({ kind = "user", demo = false, fetch = async () => page("<title>Page</title>"), transport = true } = {}) => {
  const calls = [];
  const app = new Hono();
  app.use("*", async (c, next) => { if (kind) c.set("auth", { kind, workspaceId: "workspace", scopes: [] }); await next(); });
  registerLinkPreviewRoutes(app, { isDemoMode: () => demo });
  const env = transport ? { publicNetworkFetch: async (url, init) => { calls.push({ url, init }); return fetch(url, init); } } : {};
  const preview = async (url, signal) => {
    const response = await app.request("/api/v1/links/preview", {
      method: "POST", headers: { "content-type": "application/json", cookie: "session=secret" }, body: JSON.stringify({ url }), signal,
    }, env);
    return { status: response.status, body: await response.json() };
  };
  return { calls, preview };
};

const BLOCKED = [
  "http://public.example.org/", "https://127.0.0.1/", "https://127.1/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/",
  "https://10.0.0.1/", "https://192.168.1.1/", "https://172.16.0.1/", "https://169.254.169.254/latest/meta-data/", "https://100.100.100.200/",
  "https://0.0.0.0/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:a9fe:a9fe]/", "https://[fd00:ec2::254]/", "https://[fe80::1]/",
  "https://8.8.8.8/", "https://localhost/", "https://app.localhost/", "https://localhost./", "https://metadata.google.internal/", "https://printer.local/",
  "https://intranet/", "https://public.example.org:8443/", "https://public.example.org:22/", "https://user:pw@public.example.org/",
  "file:///etc/passwd", "ftp://public.example.org/", "javascript:alert(1)", "data:text/html,<title>x</title>", "not a url",
];

describe("link preview requests", () => {
  test("need an interactive sign-in and are off in the demo", async () => {
    for (const options of [{ kind: null }, { kind: "agent" }, { demo: true }]) {
      const { calls, preview } = fixture(options);
      expect((await preview("https://public.example.org/")).status).toBe(403);
      expect(calls).toHaveLength(0);
    }
  });

  test("refuse non-public addresses before any request", async () => {
    const { calls, preview } = fixture();
    for (const url of BLOCKED) expect([url, (await preview(url)).status]).toEqual([url, 400]);
    expect(calls).toHaveLength(0);
  });

  test("apply the same rules to every redirect", async () => {
    for (const target of [...BLOCKED.filter((url) => url.includes("://")), "//127.0.0.1/", "/\\127.0.0.1/"]) {
      const { calls, preview } = fixture({ fetch: async () => redirect(target) });
      expect([target, (await preview("https://public.example.org/")).status]).toEqual([target, 502]);
      expect(calls).toHaveLength(1);
    }
  });

  test("follow at most three redirects, without cookies or credentials", async () => {
    const looping = fixture({ fetch: async () => redirect("/again") });
    expect((await looping.preview("https://public.example.org/")).status).toBe(502);
    expect(looping.calls).toHaveLength(4);

    const { calls, preview } = fixture({ fetch: async (url) => url.endsWith("/end") ? page("<title>End</title>") : redirect("https://other.example.org/end#part") });
    expect((await preview("https://public.example.org/start#part")).body.preview.title).toBe("End");
    expect(calls.map((call) => call.url)).toEqual(["https://public.example.org/start", "https://other.example.org/end"]);
    for (const { init } of calls) {
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      expect(Object.keys(init.headers).sort()).toEqual(["accept", "user-agent"]);
    }
  });

  test("read HTML pages only and never pass bytes through", async () => {
    for (const type of ["image/png", "application/json", "text/plain", "application/pdf", "text/html-fake", ""]) {
      const { preview } = fixture({ fetch: async () => page("<title>secret</title>", { "content-type": type }) });
      const { status, body } = await preview("https://public.example.org/");
      expect([type, status]).toEqual([type, 502]);
      expect(JSON.stringify(body)).not.toContain("secret");
    }
    const failing = fixture({ fetch: async () => new Response("<title>secret</title>", { status: 500, headers: { "content-type": "text/html" } }) });
    expect((await failing.preview("https://public.example.org/")).status).toBe(502);
  });

  test("stop reading an endless page", async () => {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) { sent += 65_536; controller.enqueue(new TextEncoder().encode((sent === 65_536 ? "<title>Long</title>" : "").padEnd(65_536, " "))); },
      cancel() { cancelled = true; },
    });
    const { preview } = fixture({ fetch: async () => new Response(body, { headers: { "content-type": "text/html" } }) });
    expect((await preview("https://public.example.org/")).body.preview.title).toBe("Long");
    expect(sent).toBeLessThanOrEqual(512 * 1_024 + 2 * 65_536);
    expect(cancelled).toBe(true);
  });

  test("stop when the caller leaves or the page stalls", async () => {
    const controller = new AbortController();
    const { preview } = fixture({ fetch: async () => new Response(new ReadableStream({}), { headers: { "content-type": "text/html" } }) });
    const pending = preview("https://public.example.org/", controller.signal);
    setTimeout(() => controller.abort(), 20);
    expect((await pending).status).toBe(502);
  });

  test("limit how many run at once", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { calls, preview } = fixture({ fetch: async () => { await gate; return page("<title>x</title>"); } });
    const pending = Array.from({ length: 4 }, () => preview("https://public.example.org/"));
    while (calls.length < 4) await new Promise((resolve) => setTimeout(resolve, 1));
    expect((await preview("https://public.example.org/")).status).toBe(429);
    release();
    expect((await Promise.all(pending)).map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect((await preview("https://public.example.org/")).status).toBe(200);
  });

  test("never fall back to an unchecked fetch", async () => {
    expect((await fixture({ transport: false }).preview("https://public.example.org/")).status).toBe(503);
  });

  test("the self-hosted transport refuses names that resolve to private addresses", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::ffff:192.168.0.1", "fe80::1", "fc00::1", "64:ff9b::7f00:1"]) {
      const lookup = createPublicLookup((_host, _options, callback) => callback(null, [
        { address: "93.184.215.14", family: 4 }, { address, family: address.includes(":") ? 6 : 4 },
      ]));
      const error = await new Promise((resolve) => lookup("rebind.example.org", { all: true }, resolve));
      expect([address, error instanceof Error]).toEqual([address, true]);
    }
  });
});

describe("link preview text", () => {
  test("prefers Open Graph and falls back to the plain title", () => {
    expect(parseLinkPreviewHtml(`<html><head><title>Plain</title>
      <meta content='Tom &amp; &quot;Jo&#39;s&quot; &#x1F600;' property="og:title">
      <META NAME=description CONTENT="A > B"><meta property="og:site_name" content="Site" />`)).toEqual({
      title: "Tom & \"Jo's\" \u{1F600}", description: "A > B", siteName: "Site",
    });
    expect(parseLinkPreviewHtml("<title>\n Plain\t title </title>").title).toBe("Plain title");
  });

  test("ignores comments, scripts and the body", () => {
    expect(parseLinkPreviewHtml(`<!-- <title>no</title> --><script>"<title>no</title>"</script><title>Yes</title>
      <body><meta property="og:title" content="no">`).title).toBe("Yes");
  });

  test("returns bounded text without control or direction characters", () => {
    const { title } = parseLinkPreviewHtml(`<title>&#0;a\u202Eb\u200Bc&#x202E;&#27;&lt;script&gt; ${"x".repeat(5_000)}</title>`);
    expect(title.startsWith("abc<script> x")).toBe(true);
    expect(Array.from(title)).toHaveLength(200);
  });

  test("takes linear time on hostile markup", () => {
    const started = performance.now();
    for (const part of ["<", "<meta ", "<meta a=\"", "<!--", "<title>", "<script>", "<meta property=og:title content='", "&#", "<meta =", "<meta a = "]) {
      parseLinkPreviewHtml(part.repeat(Math.ceil(524_288 / part.length)));
      parseLinkPreviewHtml(`<title>${part.repeat(Math.ceil(524_288 / part.length))}</title>`);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
