import type { Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";

/**
 * "Tap the note to edit" for the Android and iOS read views. Both run TipTap in
 * a WebView, so gesture detection and position mapping are shared here.
 */

type EditorDocNode = Editor["state"]["doc"];

/** Where the reader tapped, in a form another editor instance can restore. */
export type MobileBodyFocusTarget = {
  pos: number;
  /** Characters before `pos`, used when the two documents do not line up exactly. */
  textOffset: number;
  viewportOffsetY?: number;
  scrollTop?: number;
};

/** Anything here already reacts to a tap in the read view and must keep doing so. */
export const VIEWER_INTERACTIVE_TARGET_SELECTOR = [
  "a",
  "button",
  "img",
  "input",
  "textarea",
  "select",
  "label",
  "summary",
  "audio",
  "video",
  "iframe",
  "[role=button]",
  "[role=link]",
  "[role=checkbox]",
  "[role=slider]",
  ".rtnote-image-node",
  ".rtnote-native-image-gallery",
  ".rtnote-file-attachment",
  ".rtnote-attachment-link",
  ".rtnote-pdf-attachment",
  ".rtnote-native-voice-memo",
  ".rtnote-voice-memo",
  ".rtnote-mermaid",
  ".rtnote-mermaid-preview",
  ".rtnote-x6-diagram",
  ".rtnote-x6-document",
  ".rtnote-diagram-reader-host",
  ".rtnote-plugin-embed",
  ".rtnote-unsupported-content",
].join(", ");

export const VIEWER_TAP_MAX_MOVE_PX = 10;
/** Long enough for a slow tap, short of a long press. */
export const VIEWER_TAP_MAX_DURATION_MS = 450;

export const isInteractiveViewerBodyTarget = (target: EventTarget | null): boolean => {
  if (!target || typeof (target as { closest?: unknown }).closest !== "function") return false;
  return Boolean((target as Element).closest(VIEWER_INTERACTIVE_TARGET_SELECTOR));
};

export const isViewerTapWithinThreshold = ({ startX, startY, endX, endY, durationMs }: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  durationMs: number;
}): boolean =>
  Math.hypot(endX - startX, endY - startY) <= VIEWER_TAP_MAX_MOVE_PX
  && durationMs >= 0
  && durationMs <= VIEWER_TAP_MAX_DURATION_MS;

/** The closest position that can hold a text caret, looking forward first. */
export const snapEditorTextPosition = (doc: EditorDocNode, rawPos: number): number => {
  const bounded = Math.min(Math.max(Math.round(Number.isFinite(rawPos) ? rawPos : doc.content.size), 0), doc.content.size);
  const resolved = doc.resolve(bounded);
  if (resolved.parent.inlineContent) return bounded;
  const caret = Selection.findFrom(resolved, 1, true) ?? Selection.findFrom(resolved, -1, true);
  return caret ? caret.head : bounded;
};

const countTextBefore = (doc: EditorDocNode, pos: number) => doc.textBetween(0, pos, "\n", "").length;

export const findEditorPosForTextOffset = (doc: EditorDocNode, targetTextOffset: number): number => {
  const target = Math.max(0, Math.round(targetTextOffset));
  let consumed = 0;
  let firstBlock = true;
  let found: number | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.isTextblock) {
      if (!firstBlock) consumed += 1;
      firstBlock = false;
      if (consumed >= target) found = pos + 1;
      return found === null;
    }
    if (node.isText) {
      const length = node.text?.length ?? 0;
      if (target <= consumed + length) found = pos + (target - consumed);
      consumed += length;
      return false;
    }
    return true;
  });
  return found ?? Selection.atEnd(doc).to;
};

/** Start of the top-level block nearest to a point that hit no text. */
const findNearestBlockStart = (editor: Editor, clientY: number): number => {
  const { doc } = editor.state;
  let nearest = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;
  let lastBottom = Number.NEGATIVE_INFINITY;
  doc.forEach((_node, offset) => {
    const dom = editor.view.nodeDOM(offset);
    if (!dom || typeof (dom as Element).getBoundingClientRect !== "function") return;
    const rect = (dom as Element).getBoundingClientRect();
    lastBottom = Math.max(lastBottom, rect.bottom);
    const distance = clientY < rect.top ? rect.top - clientY : Math.max(0, clientY - rect.bottom);
    if (distance < nearestDistance) {
      nearest = offset;
      nearestDistance = distance;
    }
  });
  // Empty space under the note means "continue writing".
  return clientY > lastBottom ? doc.content.size : nearest;
};

export const resolveViewerBodyFocusTarget = (
  editor: Editor,
  { clientX, clientY, container }: { clientX: number; clientY: number; container?: HTMLElement | null },
): MobileBodyFocusTarget => {
  const { doc } = editor.state;
  let rawPos: number;
  try {
    rawPos = editor.view.posAtCoords({ left: clientX, top: clientY })?.pos ?? findNearestBlockStart(editor, clientY);
  } catch {
    rawPos = doc.content.size;
  }
  const pos = snapEditorTextPosition(doc, rawPos);
  const target: MobileBodyFocusTarget = { pos, textOffset: countTextBefore(doc, pos) };
  if (container) {
    target.viewportOffsetY = Math.max(0, Math.round(clientY - container.getBoundingClientRect().top));
    target.scrollTop = Math.max(0, Math.round(container.scrollTop));
  }
  return target;
};

export const resolveEditorFocusPosition = (editor: Editor, target: MobileBodyFocusTarget): number => {
  const { doc } = editor.state;
  const snapped = snapEditorTextPosition(doc, target.pos);
  return countTextBefore(doc, snapped) === target.textOffset
    ? snapped
    : findEditorPosForTextOffset(doc, target.textOffset);
};

/** Reads a target that crossed the native bridge; null when it is not usable. */
export const parseMobileBodyFocusTarget = (value: unknown): MobileBodyFocusTarget | null => {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const { pos, textOffset, viewportOffsetY, scrollTop } = raw as Record<string, unknown>;
  const isNumber = (candidate: unknown): candidate is number => typeof candidate === "number" && Number.isFinite(candidate);
  if (!isNumber(pos) || !isNumber(textOffset)) return null;
  return {
    pos,
    textOffset,
    ...(isNumber(viewportOffsetY) ? { viewportOffsetY } : {}),
    ...(isNumber(scrollTop) ? { scrollTop } : {}),
  };
};

export type ViewerBodyEditGestureOptions = {
  editor: Editor;
  container: HTMLElement;
  /** Single tap opens the editor (the "Tap body to edit" setting). */
  canTap: () => boolean;
  canDoubleTap: () => boolean;
  onTap: (target: MobileBodyFocusTarget) => void;
  onDoubleTap: (target: MobileBodyFocusTarget) => void;
};

export const attachViewerBodyEditGestures = ({
  editor,
  container,
  canTap,
  canDoubleTap,
  onTap,
  onDoubleTap,
}: ViewerBodyEditGestureOptions): (() => void) => {
  let gesture: { startX: number; startY: number; startTime: number; moved: boolean; hadSelection: boolean } | null = null;

  const hasTextSelection = () => {
    const selection = container.ownerDocument.getSelection();
    return Boolean(selection && !selection.isCollapsed && selection.toString());
  };
  const begin = (point: { clientX: number; clientY: number }, moved = false) => {
    // The browser clears a selection before `click`, so remember it here:
    // a tap that only dismisses selected text must not open the editor.
    gesture = { startX: point.clientX, startY: point.clientY, startTime: Date.now(), moved, hadSelection: hasTextSelection() };
  };

  const onTouchStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (touch) begin(touch, event.touches.length > 1);
  };
  const onTouchMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!gesture || !touch) return;
    if (
      event.touches.length > 1
      || Math.hypot(touch.clientX - gesture.startX, touch.clientY - gesture.startY) > VIEWER_TAP_MAX_MOVE_PX
    ) {
      gesture.moved = true;
    }
  };
  const onTouchCancel = () => { gesture = null; };
  const onMouseDown = (event: MouseEvent) => {
    // Touch also produces mousedown, after the touch handlers already ran.
    if (!gesture) begin(event);
  };

  const open = (event: MouseEvent, report: (target: MobileBodyFocusTarget) => void) => {
    const target = resolveViewerBodyFocusTarget(editor, { clientX: event.clientX, clientY: event.clientY, container });
    event.preventDefault();
    event.stopPropagation();
    report(target);
  };

  const onClick = (event: MouseEvent) => {
    const tap = gesture;
    gesture = null;
    if (editor.isDestroyed || !canTap() || event.defaultPrevented || isInteractiveViewerBodyTarget(event.target)) return;
    if (tap && (tap.moved || tap.hadSelection || !isViewerTapWithinThreshold({
      startX: tap.startX,
      startY: tap.startY,
      endX: event.clientX,
      endY: event.clientY,
      durationMs: Date.now() - tap.startTime,
    }))) return;
    if (hasTextSelection()) return;
    open(event, onTap);
  };

  const onDoubleClick = (event: MouseEvent) => {
    // No selection check: a double tap selects the word under it.
    if (editor.isDestroyed || canTap() || !canDoubleTap() || event.defaultPrevented) return;
    if (isInteractiveViewerBodyTarget(event.target)) return;
    open(event, onDoubleTap);
  };

  container.addEventListener("touchstart", onTouchStart, { passive: true });
  container.addEventListener("touchmove", onTouchMove, { passive: true });
  container.addEventListener("touchcancel", onTouchCancel, { passive: true });
  container.addEventListener("mousedown", onMouseDown);
  container.addEventListener("click", onClick);
  container.addEventListener("dblclick", onDoubleClick);
  return () => {
    container.removeEventListener("touchstart", onTouchStart);
    container.removeEventListener("touchmove", onTouchMove);
    container.removeEventListener("touchcancel", onTouchCancel);
    container.removeEventListener("mousedown", onMouseDown);
    container.removeEventListener("click", onClick);
    container.removeEventListener("dblclick", onDoubleClick);
  };
};
