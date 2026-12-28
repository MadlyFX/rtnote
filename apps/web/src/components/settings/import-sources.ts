import { FileText, FileType, type LucideIcon } from "lucide-react";
import evernoteLogo from "@/assets/import-logos/evernote.svg?url";
import joplinLogo from "@/assets/import-logos/joplin.svg?url";
import notionLogo from "@/assets/import-logos/notion.png?url";
import obsidianLogo from "@/assets/import-logos/obsidian.svg?url";
import type { ImportFormat } from "@rtnote/shared/note-import/types";

export type ImportSourceMeta = {
  label: string;
  /** Shown on the source tile. */
  formatHint: string;
  /** Shown under the drop zone. */
  dropHint: string;
  accept: string;
} & ({ logo: string } | { icon: LucideIcon });

/** File formats use a generic document icon; product logos are for products. */
export const IMPORT_SOURCES: Record<ImportFormat, ImportSourceMeta> = {
  markdown: { label: "Markdown", icon: FileText, formatHint: ".md · .markdown", dropHint: ".md · .markdown", accept: ".md,.markdown" },
  notion: { label: "Notion", logo: notionLogo, formatHint: "Markdown & CSV · .zip", dropHint: "Markdown & CSV · .zip", accept: ".zip,.md,.markdown,.csv" },
  evernote: { label: "Evernote", logo: evernoteLogo, formatHint: ".enex · .zip", dropHint: ".enex · .zip", accept: ".enex,.zip,.notes" },
  obsidian: { label: "Obsidian", logo: obsidianLogo, formatHint: "Vault folder · .zip", dropHint: "Vault · .zip", accept: ".zip" },
  joplin: { label: "Joplin", logo: joplinLogo, formatHint: ".jex · RAW · .zip", dropHint: ".jex · RAW · .zip", accept: ".zip,.jex" },
  docx: { label: "Word", icon: FileType, formatHint: ".docx · .zip", dropHint: ".docx · .zip", accept: ".docx,.zip,.doc" },
};
