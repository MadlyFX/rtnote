/**
 * A video is stored as an ordinary paragraph holding one link that carries this
 * class. A new node or mark type would make released editors open the whole
 * note as empty; an unfamiliar class is kept and simply shows a link.
 */
export const VIDEO_LINK_CLASS = "rtnote-video-embed";

export type ExternalVideo =
  | { provider: "youtube"; host: string; pageUrl: string; embedUrl: string }
  | { provider: "file"; host: string; fileUrl: string };

const YOUTUBE_HOSTS = new Set([
  "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
  "youtube-nocookie.com", "www.youtube-nocookie.com",
]);
const YOUTUBE_ID = /^[\w-]{11}$/;

/** Reads `90`, `90s` and `1h2m3s`. */
const parseStartSeconds = (value: string | null): number => {
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(value ?? "");
  return match ? Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) : 0;
};

const youTubeId = (url: URL): string | null => {
  const [first, second] = url.pathname.split("/").filter(Boolean);
  if (url.hostname === "youtu.be") return first ?? null;
  if (!YOUTUBE_HOSTS.has(url.hostname)) return null;
  if (first === "watch") return url.searchParams.get("v");
  return first === "embed" || first === "shorts" || first === "live" ? second ?? null : null;
};

/** The only place that decides what may be played. Returns null for anything else. */
export const parseExternalVideoUrl = (value: unknown): ExternalVideo | null => {
  if (typeof value !== "string" || value.length > 2_048) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;

  const id = youTubeId(url);
  if (id && YOUTUBE_ID.test(id) && !url.port) {
    const start = parseStartSeconds(url.searchParams.get("t") ?? url.searchParams.get("start"));
    return {
      provider: "youtube",
      host: "YouTube",
      pageUrl: `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}${start ? `?start=${start}` : ""}`,
    };
  }
  // Uploaded files already have their own attachment view.
  if (/\.(?:mp4|webm)$/i.test(url.pathname) && !url.pathname.includes("/api/v1/resources/")) {
    return { provider: "file", host: url.host, fileUrl: url.href };
  }
  return null;
};
