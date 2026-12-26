import type { DocumentInitParameters } from "pdfjs-dist/types/src/display/api";
import type { PdfDocumentSource } from "./pdf-document-source";

export const PDFJS_WASM_DIR = "pdfjs-wasm/";

export const resolvePdfWasmUrl = (
  baseUrl: string = import.meta.env?.BASE_URL || "/",
  locationHref: string | undefined = typeof window === "undefined" ? undefined : window.location?.href,
): string | undefined => {
  if (!locationHref) return undefined;
  try {
    const resolvedBase = new URL(baseUrl || "/", locationHref);
    return new URL(PDFJS_WASM_DIR, resolvedBase).href;
  } catch {
    return undefined;
  }
};

const readBinaryWithXhr = (url: string) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("GET", url, true);
    request.responseType = "arraybuffer";
    request.onload = () => {
      if ((request.status === 200 || request.status === 0) && request.response instanceof ArrayBuffer) {
        resolve(new Uint8Array(request.response));
        return;
      }
      reject(new Error(`Unable to load wasm data at: ${url} (${request.status})`));
    };
    request.onerror = () => reject(new Error(`Unable to load wasm data at: ${url}`));
    request.send();
  });

export type PdfBinaryFetch = (input: string) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

/**
 * Fetches PDF.js auxiliary WASM decoders via Fetch API even on Electron's
 * `rtnote-app://` scheme, avoiding PDF.js's HTTP(S)-only `isValidFetchUrl`
 * fallback to XHR.
 */
export const createPdfBinaryDataFactory = (
  fetchImpl: PdfBinaryFetch | undefined = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined,
) =>
  class PdfBinaryDataFactory {
    readonly wasmUrl: string | null;

    constructor(options: { wasmUrl?: string | null } = {}) {
      this.wasmUrl = options.wasmUrl ?? null;
    }

    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      if (kind !== "wasmUrl") {
        throw new Error(`Unsupported PDF binary data kind: ${kind}`);
      }
      if (!this.wasmUrl) {
        throw new Error("Ensure that the `wasmUrl` API parameter is provided.");
      }
      const url = `${this.wasmUrl}${filename}`;
      if (!url.startsWith("file:") && fetchImpl) {
        const response = await fetchImpl(url);
        if (!response.ok) {
          throw new Error(`Unable to load wasm data at: ${url} (${response.status})`);
        }
        return new Uint8Array(await response.arrayBuffer());
      }
      return readBinaryWithXhr(url);
    }
  };

const DefaultPdfBinaryDataFactory = createPdfBinaryDataFactory();

export const createPdfDocumentOptions = (
  source: PdfDocumentSource,
  wasmUrl: string | undefined = resolvePdfWasmUrl(),
): DocumentInitParameters =>
  wasmUrl
    ? {
        ...source,
        wasmUrl,
        useWorkerFetch: false,
        BinaryDataFactory: DefaultPdfBinaryDataFactory,
      }
    : source;

/**
 * PDF.js reports an image it could not decode as an empty object and skips it.
 * Call this after rendering a page, when all of its images are settled.
 */
export const hasFailedPdfPageImages = (page: {
  objs: Iterable<unknown[]>;
  commonObjs: Iterable<unknown[]>;
}): boolean =>
  [page.objs, page.commonObjs].some((objects) => {
    for (const [, data] of objects) if (data == null) return true;
    return false;
  });
