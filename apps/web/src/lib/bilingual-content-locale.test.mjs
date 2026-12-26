import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bilingualContentLocale, prefersChineseContent } from "./bilingual-content-locale.ts";

describe("bilingual content locale", () => {
  test("reads Chinese content only for Chinese UI locales", () => {
    expect(bilingualContentLocale("zh-CN")).toBe("zh-CN");
    expect(bilingualContentLocale("zh")).toBe("zh-CN");
    expect(bilingualContentLocale("zh-TW")).toBe("zh-CN");
    expect(prefersChineseContent("zh-CN")).toBe(true);
  });

  test("routes every other UI locale to the English variant", () => {
    for (const locale of ["en-US", "en", "ja", "pl", "ru", "de", "", null, undefined]) {
      expect(bilingualContentLocale(locale)).toBe("en-US");
      expect(prefersChineseContent(locale)).toBe(false);
    }
  });

  test("the import guide and the demo notebook are English-only for every UI language", () => {
    const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
    expect(read("../components/EvernoteImportGuidePane.tsx"))
      .not.toContain("prefersChineseContent");
    const workspace = read("../components/WorkspaceApp.tsx");
    expect(workspace).toContain('notebook.slug === "feature-demos"');
    expect(workspace).toContain('"nb_demo_features_en"');
    expect(workspace).not.toContain('"nb_demo_features"');
  });
});
