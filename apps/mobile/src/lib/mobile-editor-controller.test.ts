import { describe, expect, test } from "bun:test";
import type { TiptapDoc } from "@rtnote/shared";
import {
  applyMobileEditorUpload,
  cancelMobileEditorUpload,
  ensureUploadedResourcesInDoc,
  flushMobileEditor,
} from "./mobile-editor-controller";

const ref = <T>(current: T) => ({ current });

describe("mobile editor controller", () => {
  test("resolves a flush when the editor acknowledges it", async () => {
    const resolver = ref<(() => void) | null>(null);
    let flushCount = 0;
    const editor = ref({
      flush: () => {
        flushCount += 1;
        resolver.current?.();
      },
    } as never);

    await flushMobileEditor(editor, resolver, 50);
    expect(flushCount).toBe(1);
    expect(resolver.current).toBeNull();
  });

  test("times out a flush when the WebView does not acknowledge it", async () => {
    const resolver = ref<(() => void) | null>(null);
    const editor = ref({ flush: () => {} } as never);

    await flushMobileEditor(editor, resolver, 0);
    expect(resolver.current).toBeNull();
  });

  test("routes image and attachment uploads to the matching editor command", () => {
    const calls: string[] = [];
    const editor = ref({
      completeImageUpload: (id: string, url: string, name: string) => calls.push(`image:${id}:${url}:${name}`),
      appendAttachment: (url: string, name: string, mimeType: string, byteSize: number) =>
        calls.push(`attachment:${url}:${name}:${mimeType}:${byteSize}`),
      cancelImageUpload: (id: string) => calls.push(`cancel:${id}`),
    } as never);

    applyMobileEditorUpload(editor, { kind: "image", url: "/image", filename: "photo.jpg" }, "upload-1", "fallback");
    applyMobileEditorUpload(editor, { kind: "image", url: "/sniffed" }, null, "sniffed.jpg");
    applyMobileEditorUpload(editor, {
      kind: "file",
      url: "/file",
      mimeType: "application/pdf",
      byteSize: 2048,
    }, null, "document.pdf");
    cancelMobileEditorUpload(editor, "upload-2");
    cancelMobileEditorUpload(editor, null);

    expect(calls).toEqual([
      "image:upload-1:/image:photo.jpg",
      "image::/sniffed:sniffed.jpg",
      "attachment:/file:document.pdf:application/pdf:2048",
      "cancel:upload-2",
    ]);
  });

  test("a flush that times out does not drop a later flush", async () => {
    const resolver = ref<(() => void) | null>(null);
    const editor = ref({ flush: () => {} } as never);
    const first = flushMobileEditor(editor, resolver, 0);
    const second = flushMobileEditor(editor, resolver, 1000);
    await first;
    expect(resolver.current).not.toBeNull();
    resolver.current?.();
    await second;
  });

  const photo = { fallbackFilename: "fallback.jpg", resource: { id: "res_1", kind: "image", url: "/api/v1/resources/res_1/blob", filename: "photo.jpg" } };
  const report = { fallbackFilename: "report.docx", resource: { id: "res_2", kind: "file", url: "/api/v1/resources/res_2/blob", byteSize: 2048 } };

  test("leaves a note alone when the editor already holds the uploads", () => {
    const doc: TiptapDoc = { type: "doc", content: [{ type: "image", attrs: { src: "https://notes.example/api/v1/resources/res_1/blob", width: 30 } }] };
    expect(ensureUploadedResourcesInDoc(doc, [photo], "Attachment: ")).toBe(doc);
  });

  test("appends uploads a suspended editor did not report and keeps the rest of the JSON", () => {
    const styled = { type: "paragraph", attrs: { textAlign: "center" }, content: [{ type: "text", text: "Hi", marks: [{ type: "textStyle", attrs: { color: "#f26b1d" } }] }] };
    const doc = ensureUploadedResourcesInDoc({ type: "doc", content: [styled] }, [photo, report], "Attachment: ");
    expect(doc.content[0]).toBe(styled as never);
    expect(doc.content[1]).toMatchObject({ type: "image", attrs: { src: photo.resource.url, alt: "photo.jpg" } });
    expect(doc.content[2]).toMatchObject({
      type: "paragraph",
      content: [{ text: "Attachment: report.docx", marks: [{ type: "link", attrs: { href: report.resource.url } }] }],
    });

    const blank: TiptapDoc = { type: "doc", content: [{ type: "paragraph" }] };
    expect(ensureUploadedResourcesInDoc(blank, [photo], "").content.map((node) => node.type)).toEqual(["image"]);
  });
});
