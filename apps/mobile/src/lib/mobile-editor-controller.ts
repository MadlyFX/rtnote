import type { MutableRefObject } from "react";
import { getResourceIdFromUrl, type TiptapDoc } from "@rtnote/shared";
import { NEW_IMAGE_WIDTH_PERCENT } from "@rtnote/shared/image-display";
import type { LocalTiptapEditorRef } from "../components/LocalTiptapEditor";
import { getMobileAttachmentLinkClass } from "./mobile-attachment-content";
import { safeDomCall } from "./safe-dom-call";

type EditorRef = MutableRefObject<LocalTiptapEditorRef | null>;
type FlushResolverRef = MutableRefObject<(() => void) | null>;

export const flushMobileEditor = async (
  editorRef: EditorRef,
  resolverRef: FlushResolverRef,
  timeoutMs = 1000,
) => {
  if (!editorRef.current) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeout !== null) clearTimeout(timeout);
      // A later flush may already be waiting on its own resolver.
      if (resolverRef.current === finish) resolverRef.current = null;
      resolve();
    };

    resolverRef.current = finish;
    safeDomCall(() => editorRef.current?.flush());
    timeout = setTimeout(finish, timeoutMs);
  });
};

export type UploadedEditorResource = {
  id?: string | null;
  kind: string;
  url: string;
  filename?: string | null;
  mimeType?: string | null;
  byteSize?: number | null;
};

export type UploadedEditorEntry = { fallbackFilename: string; resource: UploadedEditorResource };

export const applyMobileEditorUpload = (
  editorRef: EditorRef,
  resource: UploadedEditorResource,
  uploadId: string | null,
  fallbackFilename: string,
) => {
  const filename = resource.filename || fallbackFilename;
  if (resource.kind === "image") {
    // Without a placeholder to fill, the editor inserts the image at the caret.
    safeDomCall(() => editorRef.current?.completeImageUpload(uploadId ?? "", resource.url, filename));
    return;
  }
  safeDomCall(() => editorRef.current?.appendAttachment(
    resource.url,
    filename,
    resource.mimeType || "",
    resource.byteSize || 0,
  ));
};

export const editorDocContainsResource = (
  doc: TiptapDoc,
  resource: Pick<UploadedEditorResource, "id" | "url">,
): boolean => {
  const serialized = JSON.stringify(doc);
  const resourceId = resource.id?.trim() || getResourceIdFromUrl(resource.url);
  return serialized.includes(resource.url) || Boolean(resourceId && serialized.includes(resourceId));
};

/**
 * The note with every uploaded file in it. The editor normally inserts them,
 * but its WebView can be suspended before it reports back; then the missing
 * ones are appended here so the saved note never loses a finished upload.
 * Returns the same document when nothing is missing.
 */
export const ensureUploadedResourcesInDoc = (
  doc: TiptapDoc,
  entries: readonly UploadedEditorEntry[],
  attachmentPrefix: string,
): TiptapDoc => {
  const missing = entries.filter(({ resource }) => resource.url && !editorDocContainsResource(doc, resource));
  if (missing.length === 0) return doc;

  const blocks = missing.map(({ fallbackFilename, resource }): TiptapDoc["content"][number] => {
    const filename = resource.filename || fallbackFilename;
    if (resource.kind === "image") {
      return {
        type: "image",
        attrs: { src: resource.url, alt: filename, title: null, width: NEW_IMAGE_WIDTH_PERCENT },
      };
    }
    const mimeType = resource.mimeType || "";
    return {
      type: "paragraph",
      content: [{
        type: "text",
        text: `${attachmentPrefix}${filename}`,
        marks: [{
          type: "link",
          attrs: {
            href: resource.url,
            target: "_blank",
            class: getMobileAttachmentLinkClass(filename, mimeType),
            attachmentFilename: filename,
            attachmentMimeType: mimeType,
            attachmentByteSize: resource.byteSize || null,
          },
        }],
      }],
    };
  });

  const isBlank = doc.content.every((node) => node.type === "paragraph" && !node.content?.length);
  return { ...doc, content: [...(isBlank ? [] : doc.content), ...blocks] };
};

export const cancelMobileEditorUpload = (editorRef: EditorRef, uploadId: string | null) => {
  if (!uploadId) return;
  safeDomCall(() => editorRef.current?.cancelImageUpload(uploadId));
};
