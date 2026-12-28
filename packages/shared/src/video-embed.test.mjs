import { describe, expect, test } from "bun:test";
import { docToMarkdown, markdownToDoc } from "./content.ts";
import { parseExternalVideoUrl, VIDEO_LINK_CLASS } from "./video-embed.ts";

const ID = "dQw4w9WgXcQ";
const embed = (url) => parseExternalVideoUrl(url)?.embedUrl;

describe("external video URLs", () => {
  test("recognise YouTube addresses and only ever embed the no-cookie player", () => {
    for (const url of [
      `https://www.youtube.com/watch?v=${ID}&list=PL1`, `http://youtube.com/watch?v=${ID}`, `https://m.youtube.com/shorts/${ID}`,
      `https://youtu.be/${ID}?si=tracking`, `https://www.youtube.com/live/${ID}`, `https://www.youtube-nocookie.com/embed/${ID}?autoplay=1`,
    ]) expect(embed(url)).toBe(`https://www.youtube-nocookie.com/embed/${ID}`);
    expect(embed(`https://youtu.be/${ID}?t=1m30s`)).toBe(`https://www.youtube-nocookie.com/embed/${ID}?start=90`);
    expect(embed(`https://youtu.be/${ID}?t=45`)).toBe(`https://www.youtube-nocookie.com/embed/${ID}?start=45`);
    expect(embed(`https://youtu.be/${ID}?t=1%26autoplay%3D1`)).toBe(`https://www.youtube-nocookie.com/embed/${ID}`);
  });

  test("recognise direct video files", () => {
    expect(parseExternalVideoUrl("https://cdn.example.com/a/clip.MP4?x=1")).toEqual({
      provider: "file", host: "cdn.example.com", fileUrl: "https://cdn.example.com/a/clip.MP4?x=1",
    });
  });

  test("refuse everything else", () => {
    for (const url of [
      null, "", "clip.mp4", "javascript:alert(1)//a.mp4", "data:video/mp4;base64,AA", "file:///c:/a.mp4", "blob:https://a.example/a.mp4",
      "https://user:pw@example.com/a.mp4", "https://example.com/page?file=a.mp4", "https://notes.example/api/v1/resources/r1/a.mp4",
      `https://youtube.com.evil.example/watch?v=${ID}`, `https://evil.example/embed/${ID}`, "https://www.youtube.com/watch?v=short",
      `https://www.youtube.com:8443/watch?v=${ID}`, "https://www.youtube.com/@channel", `https://youtu.be/${ID}"onload=x`,
    ]) expect(parseExternalVideoUrl(url)).toBeNull();
  });

  test("export as an ordinary link", () => {
    const url = `https://youtu.be/${ID}`;
    const markdown = docToMarkdown({ type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "Talk", marks: [{ type: "link", attrs: { href: url, class: VIDEO_LINK_CLASS } }] },
    ] }] });
    expect(markdown).toBe(`[Talk](${url})`);
    expect(markdownToDoc(markdown).content[0].content[0].marks[0].attrs.href).toBe(url);
  });
});
