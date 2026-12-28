import { describe, expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { MemoryImportIndex, NoteImportSession } from "./index.ts";
import { IMPORT_LIMITS } from "./types.ts";

const zip = async (entries) => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [path, content] of entries) await writer.add(path, new Uint8ArrayReader(new TextEncoder().encode(content)));
  return writer.close();
};
/** Rewrite the unpacked size in every central directory record. */
const declareSize = (bytes, size) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 46 <= bytes.length; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, size, true);
  return bytes;
};
const scan = async (format, files) => {
  const session = new NoteImportSession(format, files, new MemoryImportIndex());
  const summary = await session.scan();
  const issues = await session.index.page("issue");
  return { session, summary, issues };
};
const archive = (bytes) => [{ path: "vault.zip", file: new File([bytes], "vault.zip") }];

describe("untrusted import selections", () => {
  test("an archive that claims to unpack to far more than its size is refused", async () => {
    const bytes = declareSize(await zip([["A.md", "Body"], ["B.md", "Body"]]), 0xfffffff0);
    const { summary, issues } = await scan("obsidian", archive(bytes));
    expect(summary.errors).toBeGreaterThan(0);
    expect(issues).toContainEqual(expect.objectContaining({ code: "archiveLimit", severity: "error" }));
  });

  test("a member that unpacks past its declared size is never read to the end", async () => {
    const bytes = declareSize(await zip([["A.md", "x".repeat(5_000_000)]]), 10);
    const { summary, issues } = await scan("obsidian", archive(bytes));
    expect(summary.errors).toBeGreaterThan(0);
    expect(issues).toContainEqual(expect.objectContaining({ code: "invalidArchive" }));
  });

  test("paths that leave the archive or nest without end are reported, not used", async () => {
    const deep = `${"d/".repeat(IMPORT_LIMITS.pathDepth)}A.md`;
    const files = [["../../evil.md", "Body"], [deep, "Body"], ["Good.md", "Body"]].map(([path, content]) => ({ path, file: new File([content], "x.md"), expandArchive: false }));
    const { session, issues } = await scan("obsidian", files);
    expect(issues.map(issue => issue.code)).toEqual(expect.arrayContaining(["outsideRoot", "pathTooDeep"]));
    expect((await session.index.page("note")).map(note => note.path)).toEqual(["Good.md"]);
    // The ZIP reader refuses such an archive as a whole.
    expect((await scan("obsidian", archive(await zip([["../../evil.md", "Body"], ["Good.md", "Body"]])))).summary.errors).toBeGreaterThan(0);
  });

  test("a selection with too many files stops the scan", async () => {
    const file = new File([""], "x.txt");
    const files = Array.from({ length: IMPORT_LIMITS.entries + 1 }, (_, i) => ({ path: `${i}.txt`, file, expandArchive: false }));
    const { issues } = await scan("markdown", files);
    expect(issues).toContainEqual(expect.objectContaining({ code: "archiveLimit" }));
  }, 30_000);

  test("a file too large to be a note is skipped with a warning", async () => {
    const huge = new File([new Uint8Array(IMPORT_LIMITS.noteBytes + 1)], "Huge.md");
    const { summary, issues } = await scan("markdown", [{ path: "Huge.md", file: huge }, { path: "Good.md", file: new File(["Body"], "Good.md") }]);
    expect(summary).toMatchObject({ notes: 1, errors: 0, warnings: 1 });
    expect(issues[0]).toMatchObject({ code: "noteTooLarge", path: "Huge.md" });
  });
});
