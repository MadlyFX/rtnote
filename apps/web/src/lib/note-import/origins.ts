import type { createRTNoteClient } from "@rtnote/client";
import type { ImportFormat, ImportIndex, ImportNote, ImportOriginMatch } from "@rtnote/shared/note-import/types";
import { IMPORT_ORIGIN_LOOKUP_LIMIT } from "../../../../../packages/shared/src/note-import/origins";

type OriginClient = Pick<ReturnType<typeof createRTNoteClient>, "findImportOrigins">;

/** Scanned notes that an earlier import completed and that still exist outside the trash. */
export async function* findImportedNotes(index: ImportIndex, client: OriginClient, format: ImportFormat) {
  for (let offset = 0; ; offset += IMPORT_ORIGIN_LOOKUP_LIMIT) {
    const notes = await index.page<ImportNote>("note", offset, IMPORT_ORIGIN_LOOKUP_LIMIT);
    if (!notes.length) return;
    const keys = [...new Set(notes.flatMap(note => note.originKey ? [note.originKey] : []))];
    if (!keys.length) continue;
    const { matches } = await client.findImportOrigins(format, keys);
    const memos = new Map(matches.map(match => [match.key, match.memo]));
    for (const note of notes) {
      const memo: ImportOriginMatch["memo"] | undefined = note.originKey ? memos.get(note.originKey) : undefined;
      if (memo) yield { note, memo };
    }
  }
}
