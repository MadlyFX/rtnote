import { describe, expect, test } from "bun:test";
import {
  createPdfBinaryDataFactory,
  createPdfDocumentOptions,
  hasFailedPdfPageImages,
  resolvePdfWasmUrl,
} from "./pdf-wasm-options.ts";

describe("pdfjs wasm options and image decode helpers", () => {
  test("resolves wasmUrl with trailing slash for web subpaths and packaged desktop protocols", () => {
    expect(resolvePdfWasmUrl("/", "https://notes.example.com/share/abc")).toBe(
      "https://notes.example.com/pdfjs-wasm/",
    );
    expect(resolvePdfWasmUrl("./", "rtnote-app://app/index.html")).toBe(
      "rtnote-app://app/pdfjs-wasm/",
    );
    expect(resolvePdfWasmUrl("./", "file:///Applications/RTNote.app/Contents/Resources/web/index.html")).toBe(
      "file:///Applications/RTNote.app/Contents/Resources/web/pdfjs-wasm/",
    );
    expect(resolvePdfWasmUrl("/", undefined)).toBeUndefined();
  });

  test("adds wasmUrl, useWorkerFetch: false, and BinaryDataFactory when wasmUrl is available", () => {
    const options = createPdfDocumentOptions({ url: "/api/v1/resources/res_1/blob" }, "https://notes.example.com/pdfjs-wasm/");
    expect(options.wasmUrl).toBe("https://notes.example.com/pdfjs-wasm/");
    expect(options.useWorkerFetch).toBe(false);
    expect(typeof options.BinaryDataFactory).toBe("function");

    const plain = createPdfDocumentOptions({ data: new Uint8Array([1, 2]) }, undefined);
    expect(plain).toEqual({ data: new Uint8Array([1, 2]) });
  });

  test("BinaryDataFactory fetches jbig2.wasm through fetchImpl on custom desktop schemes", async () => {
    const requested = [];
    const Factory = createPdfBinaryDataFactory(async (url) => {
      requested.push(url);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([0, 97, 115, 109]).buffer,
      };
    });
    const factory = new Factory({ wasmUrl: "rtnote-app://app/pdfjs-wasm/" });
    const bytes = await factory.fetch({ kind: "wasmUrl", filename: "jbig2.wasm" });
    expect(requested).toEqual(["rtnote-app://app/pdfjs-wasm/jbig2.wasm"]);
    expect(bytes).toEqual(new Uint8Array([0, 97, 115, 109]));

    await expect(factory.fetch({ kind: "cMapUrl", filename: "test" })).rejects.toThrow("Unsupported");
  });

  test("detects images that PDF.js could not decode", () => {
    const decoded = new Map([["img_p0_1", { width: 100, height: 100 }]]);
    const failed = new Map([["img_p0_1", { width: 100, height: 100 }], ["img_p0_2", null]]);
    expect(hasFailedPdfPageImages({ objs: new Map(), commonObjs: new Map() })).toBe(false);
    expect(hasFailedPdfPageImages({ objs: decoded, commonObjs: decoded })).toBe(false);
    expect(hasFailedPdfPageImages({ objs: failed, commonObjs: decoded })).toBe(true);
    expect(hasFailedPdfPageImages({ objs: decoded, commonObjs: failed })).toBe(true);
  });
});
