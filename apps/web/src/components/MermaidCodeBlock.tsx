import { useEffect, useRef, useState } from "react";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useTranslation } from "react-i18next";
import { Check, CircleAlert, Code2, Copy, Maximize2, Trash2 } from "lucide-react";
import { MERMAID_THEME_PALETTES, useMermaidTheme } from "./ThemeProvider";
import { MermaidViewer } from "./MermaidViewer";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { copyTextToClipboard } from "@/lib/clipboard";
import { MermaidRenderSkippedError, renderThemedMermaidSvg } from "@/lib/mermaid-renderer";
import { mermaidDisplayScale } from "@/lib/mermaid-svg";

export const MermaidCodeBlock = ({ deleteNode, editor, node }: NodeViewProps) => {
  const { t } = useTranslation();
  const { mermaidTheme } = useMermaidTheme();
  const language = typeof node.attrs.language === "string" ? node.attrs.language.toLowerCase() : "plaintext";
  const source = node.textContent.trim();
  const isMermaid = language === "mermaid";
  const [svg, setSvg] = useState("");
  const [sourceVisible, setSourceVisible] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [renderState, setRenderState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [isInViewport, setIsInViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const previewRef = useRef<HTMLDivElement>(null);
  const isInViewportRef = useRef(isInViewport);
  const renderedKeyRef = useRef<string | null>(null);
  isInViewportRef.current = isInViewport;

  useEffect(() => {
    if (!isMermaid || !source) {
      const fallback = typeof IntersectionObserver === "undefined";
      isInViewportRef.current = fallback;
      setIsInViewport(fallback);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      isInViewportRef.current = true;
      setIsInViewport(true);
      return;
    }
    const preview = previewRef.current;
    if (!preview) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries.at(-1);
        if (!latest) return;
        isInViewportRef.current = latest.isIntersecting;
        setIsInViewport(latest.isIntersecting);
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(preview);
    return () => observer.disconnect();
  }, [isMermaid, source]);

  useEffect(() => {
    const preview = previewRef.current;
    if (!preview || !svg) return;

    const applySize = () => {
      const root = preview.querySelector("svg");
      const viewBox = root?.viewBox?.baseVal;
      if (!viewBox?.width || !viewBox.height) return;

      const host = preview.parentElement ?? preview;
      const previewStyle = getComputedStyle(preview);
      const available = host.clientWidth
        - Number.parseFloat(previewStyle.paddingLeft)
        - Number.parseFloat(previewStyle.paddingRight)
        - Number.parseFloat(previewStyle.borderLeftWidth)
        - Number.parseFloat(previewStyle.borderRightWidth);
      const scale = mermaidDisplayScale(viewBox.width, available);
      preview.style.setProperty("--mermaid-display-width", `${Math.round(viewBox.width * scale)}px`);
      preview.style.setProperty("--mermaid-display-height", `${Math.round(viewBox.height * scale)}px`);
    };

    applySize();
    const observer = new ResizeObserver(applySize);
    observer.observe(preview.parentElement ?? preview);
    return () => observer.disconnect();
  }, [svg]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const handleCopy = async () => {
    const copied = await copyTextToClipboard(node.textContent);
    setCopyState(copied ? "copied" : "error");
  };

  useEffect(() => {
    if (!isMermaid || !source) {
      renderedKeyRef.current = null;
      setSvg("");
      setRenderState("idle");
      return;
    }
    const renderKey = `${mermaidTheme}\n${source}`;
    if (!isInViewport || renderedKeyRef.current === renderKey) {
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!isInViewportRef.current) return;
      setRenderState("loading");
      const palette = MERMAID_THEME_PALETTES[mermaidTheme];

      const renderPromise = renderThemedMermaidSvg(source, {
        palette,
        font: "Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
        padding: 24,
        shouldStart: () => !cancelled && isInViewportRef.current,
      });

      void renderPromise
        .then((nextSvg) => {
          if (!cancelled) {
            renderedKeyRef.current = renderKey;
            setSvg(nextSvg);
            setRenderState("ready");
          }
        })
        .catch((error) => {
          if (!cancelled) {
            if (error instanceof MermaidRenderSkippedError) {
              setRenderState((current) => (current === "loading" ? "idle" : current));
              return;
            }
            renderedKeyRef.current = renderKey;
            setSvg("");
            setRenderState("error");
          }
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isInViewport, isMermaid, mermaidTheme, source]);

  return (
    <NodeViewWrapper
      className={isMermaid
        ? `rtnote-mermaid-code-block${sourceVisible ? " is-source-visible" : ""}`
        : "rtnote-code-block"}
      data-language={language}
    >
      {isMermaid ? (
        <TooltipProvider delayDuration={0} skipDelayDuration={0}>
          <div className="rtnote-mermaid-toolbar" contentEditable={false}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="rtnote-mermaid-tool-button"
                  data-state={copyState}
                  aria-label={t(copyState === "copied" ? "editorToolbar.codeCopied" : copyState === "error" ? "editorToolbar.codeCopyFailed" : "editorToolbar.copyCode")}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void handleCopy();
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                >
                  {copyState === "copied"
                    ? <Check aria-hidden="true" />
                    : copyState === "error"
                      ? <CircleAlert aria-hidden="true" />
                      : <Copy aria-hidden="true" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t(copyState === "copied" ? "editorToolbar.codeCopied" : copyState === "error" ? "editorToolbar.codeCopyFailed" : "editorToolbar.copyCode")}
              </TooltipContent>
            </Tooltip>
            {editor.isEditable && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="rtnote-mermaid-tool-button"
                    aria-label={t(sourceVisible ? "editorToolbar.mermaidHideSource" : "editorToolbar.mermaidShowSource")}
                    aria-pressed={sourceVisible}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setSourceVisible((visible) => !visible);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    <Code2 aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t(sourceVisible ? "editorToolbar.mermaidHideSource" : "editorToolbar.mermaidShowSource")}
                </TooltipContent>
              </Tooltip>
            )}
            {svg && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="rtnote-mermaid-tool-button"
                    aria-label={t("editorToolbar.mermaidOpenViewer")}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setViewerOpen(true);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    <Maximize2 aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t("editorToolbar.mermaidOpenViewer")}</TooltipContent>
              </Tooltip>
            )}
            {editor.isEditable && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="rtnote-mermaid-tool-button"
                    data-action="delete"
                    aria-label={t("editorToolbar.mermaidDelete")}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      deleteNode();
                      editor.commands.focus();
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t("editorToolbar.mermaidDelete")}</TooltipContent>
              </Tooltip>
            )}
          </div>
        </TooltipProvider>
      ) : (
        <TooltipProvider delayDuration={0} skipDelayDuration={0}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="rtnote-code-copy-button"
                contentEditable={false}
                aria-label={t(copyState === "copied" ? "editorToolbar.codeCopied" : copyState === "error" ? "editorToolbar.codeCopyFailed" : "editorToolbar.copyCode")}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void handleCopy();
                }}
                onMouseDown={(event) => event.preventDefault()}
              >
                {copyState === "copied"
                  ? t("editorToolbar.codeCopied")
                  : copyState === "error"
                    ? t("editorToolbar.codeCopyFailed")
                    : t("editorToolbar.copyCode")}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t(copyState === "copied" ? "editorToolbar.codeCopied" : copyState === "error" ? "editorToolbar.codeCopyFailed" : "editorToolbar.copyCode")}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      {isMermaid && (
        <div
          ref={previewRef}
          className="rtnote-mermaid-preview"
          // Off-screen edits are drawn later; phone preview must not copy an outdated drawing.
          data-current={renderedKeyRef.current === `${mermaidTheme}\n${source}`}
          contentEditable={false}
          aria-label={t("editorToolbar.mermaidPreview")}
          style={{ backgroundColor: MERMAID_THEME_PALETTES[mermaidTheme].bg }}
        >
          {!source && <p className="rtnote-mermaid-message">{t("editorToolbar.mermaidEmpty")}</p>}
          {source && renderState !== "error" && !svg && (
            <p className="rtnote-mermaid-message">{t("editorToolbar.mermaidRendering")}</p>
          )}
          {renderState === "error" && (
            <p className="rtnote-mermaid-error" role="alert">
              {t("editorToolbar.mermaidInvalid")}
            </p>
          )}
          {svg && (
            <div
              className="rtnote-mermaid-svg"
              role="img"
              aria-label={t("editorToolbar.mermaidPreview")}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          )}
        </div>
      )}
      <NodeViewContent
        className={isMermaid ? "rtnote-code-source rtnote-mermaid-source" : "rtnote-code-source"}
        role="textbox"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-label={isMermaid ? t("editorToolbar.mermaidSource") : undefined}
        aria-multiline="true"
        aria-readonly={!editor.isEditable}
      />
      {isMermaid && svg && (
        <MermaidViewer
          closeLabel={t("editorToolbar.mermaidCloseViewer")}
          fallbackBackgroundColor={MERMAID_THEME_PALETTES[mermaidTheme].bg}
          open={viewerOpen}
          resetZoomLabel={t("editorToolbar.mermaidResetZoom")}
          svg={svg}
          viewerLabel={t("editorToolbar.mermaidViewer")}
          zoomInLabel={t("editorToolbar.mermaidZoomIn")}
          zoomOutLabel={t("editorToolbar.mermaidZoomOut")}
          onClose={() => setViewerOpen(false)}
        />
      )}
    </NodeViewWrapper>
  );
};
