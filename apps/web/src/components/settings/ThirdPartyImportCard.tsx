import { useSyncExternalStore } from "react";
import { Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import type { NoteImportController } from "@/lib/note-import/controller";
import { IMPORT_SOURCES } from "./import-sources";
import { SETTINGS_CARD_HEADER_CLASSNAME, SETTINGS_CARD_ICON_CLASSNAME, SETTINGS_CARD_TITLE_CLASSNAME } from "./settings-ui";

export const ThirdPartyImportCard = ({ controller, defaultNotebookId }: { controller: NoteImportController; defaultNotebookId: string | null }) => {
  const { t } = useTranslation();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const running = state.phase === "running" || state.phase === "scanning";
  return <Card className="w-full min-w-0 shadow-none">
    <CardHeader className={SETTINGS_CARD_HEADER_CLASSNAME}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <CardTitle className={SETTINGS_CARD_TITLE_CLASSNAME}><Upload className={SETTINGS_CARD_ICON_CLASSNAME} />{t("noteImport.title")}</CardTitle>
          <div className="flex flex-wrap gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
            {Object.entries(IMPORT_SOURCES).map(([format, source]) => (
              <span key={format} className="inline-flex items-center gap-1.5 rounded bg-muted px-2 py-0.5">
                {"logo" in source
                  ? <img src={source.logo} alt="" className="size-3 shrink-0 object-contain" />
                  : <source.icon aria-hidden="true" className="size-3 shrink-0" />}
                {source.label}
              </span>
            ))}
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={() => controller.open(undefined, defaultNotebookId ?? "")}>{t(running ? "noteImport.viewProgress" : "noteImport.open")}</Button>
      </div>
    </CardHeader>
  </Card>;
};
