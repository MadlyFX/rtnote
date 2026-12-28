import type { TFunction } from "i18next";
import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { parseExternalVideoUrl, VIDEO_LINK_CLASS, type ExternalVideo } from "@rtnote/shared";

export type VideoEmbedLabels = {
  load: (host: string) => string;
  open: (host: string) => string;
  hint: (host: string) => string;
  player: string;
  failed: string;
  showAsLink: string;
};

export const videoEmbedLabels = (t: TFunction): VideoEmbedLabels => ({
  load: (host) => t("videoEmbed.load", { host }),
  open: (host) => t("videoEmbed.open", { host }),
  hint: (host) => t("videoEmbed.hint", { host }),
  player: t("videoEmbed.player"),
  failed: t("videoEmbed.failed"),
  showAsLink: t("videoEmbed.showAsLink"),
});

/** The video of a paragraph that holds nothing but one marked, playable link. */
export const videoOfParagraph = (node: ProseMirrorNode): ExternalVideo | null => {
  if (node.type.name !== "paragraph" || !node.childCount) return null;
  let href: string | null = null;
  for (let index = 0; index < node.childCount; index += 1) {
    const link = node.child(index).marks.find((mark) => mark.type.name === "link");
    if (!link || !node.child(index).isText || link.attrs.class !== VIDEO_LINK_CLASS) return null;
    if (href !== null && link.attrs.href !== href) return null;
    href = link.attrs.href as string;
  }
  return parseExternalVideoUrl(href);
};

const createPlayer = (video: ExternalVideo, labels: VideoEmbedLabels, onError: () => void): HTMLElement => {
  if (video.provider === "youtube") {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
    frame.setAttribute("allow", "encrypted-media; picture-in-picture; fullscreen");
    // YouTube refuses to play without a referrer. This sends the site's origin
    // only, never the address of a note or the token of a shared page.
    frame.referrerPolicy = "strict-origin";
    frame.allowFullscreen = true;
    frame.setAttribute("aria-label", labels.player);
    frame.src = video.embedUrl;
    return frame;
  }
  const player = document.createElement("video");
  player.controls = true;
  player.preload = "metadata";
  player.setAttribute("aria-label", labels.player);
  player.addEventListener("error", onError, { once: true });
  player.src = video.fileUrl;
  return player;
};

/** Nothing here contacts the video's host until the button is pressed. */
const createVideoCard = (video: ExternalVideo, labels: VideoEmbedLabels, onShowAsLink: (() => void) | null) => {
  const card = document.createElement("div");
  card.className = "rtnote-video";
  card.contentEditable = "false";

  // The packaged desktop app has no web origin, and YouTube rejects players without one.
  const opensPage = video.provider === "youtube" && !/^https?:$/.test(window.location.protocol);
  const load = document.createElement("button");
  load.type = "button";
  load.className = "rtnote-video-load";
  load.textContent = opensPage ? labels.open(video.host) : labels.load(video.host);
  const status = document.createElement("p");
  status.className = "rtnote-video-hint";
  status.setAttribute("role", "status");
  status.textContent = labels.hint(video.host);

  load.addEventListener("click", () => {
    if (opensPage && video.provider === "youtube") {
      window.open(video.pageUrl, "_blank", "noopener,noreferrer");
      return;
    }
    const player = createPlayer(video, labels, () => {
      status.textContent = labels.failed;
      card.insertBefore(load, player);
      card.insertBefore(status, player);
      player.remove();
      load.focus();
    });
    card.insertBefore(player, load);
    load.remove();
    status.remove();
    player.tabIndex = 0;
    player.focus();
  });
  card.appendChild(load);
  card.appendChild(status);

  if (onShowAsLink) {
    const showAsLink = document.createElement("button");
    showAsLink.type = "button";
    showAsLink.className = "rtnote-video-as-link";
    showAsLink.textContent = labels.showAsLink;
    showAsLink.addEventListener("click", onShowAsLink);
    card.appendChild(showAsLink);
  }
  return card;
};

/** Drops the marker from the video link just above `position`. */
const showVideoAsLink = (view: EditorView, position: number | undefined) => {
  const paragraph = position === undefined ? null : view.state.doc.resolve(position).nodeBefore;
  if (!view.editable || position === undefined || !paragraph || !videoOfParagraph(paragraph)) return;
  const from = position - paragraph.nodeSize + 1;
  const link = paragraph.firstChild!.marks.find((mark) => mark.type.name === "link")!;
  view.dispatch(view.state.tr.addMark(from, position - 1, link.type.create({ ...link.attrs, class: null })));
  view.focus();
};

export const createVideoEmbedExtension = (getLabels: () => VideoEmbedLabels) => Extension.create({
  name: "rtnoteVideoEmbed",
  addProseMirrorPlugins() {
    const { editor } = this;
    const decorate = (doc: ProseMirrorNode) => {
      const decorations: Decoration[] = [];
      const labels = getLabels();
      doc.descendants((node, position) => {
        if (!node.isTextblock) return true;
        const video = videoOfParagraph(node);
        if (video) {
          const source = video.provider === "youtube" ? video.embedUrl : video.fileUrl;
          decorations.push(Decoration.widget(
            position + node.nodeSize,
            (view, getPosition) => createVideoCard(
              video,
              getLabels(),
              editor.isEditable ? () => showVideoAsLink(view, getPosition()) : null,
            ),
            // A stable key keeps a playing video in place while the note is edited.
            { key: `${source}|${editor.isEditable}|${labels.showAsLink}`, side: -1, stopEvent: () => true, ignoreSelection: true },
          ));
        }
        return false;
      });
      return DecorationSet.create(doc, decorations);
    };
    let cached: { doc: ProseMirrorNode; editable: boolean; label: string; set: DecorationSet } | null = null;
    return [new Plugin({
      props: {
        decorations: (state) => {
          const label = getLabels().showAsLink;
          if (!cached || cached.doc !== state.doc || cached.editable !== editor.isEditable || cached.label !== label) {
            cached = { doc: state.doc, editable: editor.isEditable, label, set: decorate(state.doc) };
          }
          return cached.set;
        },
      },
    })];
  },
});

/** Pasting only a video address into an empty paragraph makes a video of it. */
export const pasteVideoUrl = (
  view: { state: EditorState; dispatch: (transaction: Transaction) => void },
  data: DataTransfer | null,
): boolean => {
  // As in pasteBlockMarkdown: Cmd/Ctrl+Shift+V keeps the literal text.
  const input = (view as { input?: { shiftKey?: boolean; lastKeyCode?: number | null } }).input;
  if (input?.shiftKey && input.lastKeyCode !== 45) return false;
  if (!data || data.getData("vscode-editor-data")) return false;
  const url = data.getData("text/plain").trim();
  const { state } = view;
  const { $from, empty } = state.selection;
  const link = state.schema.marks.link;
  if (!link || !empty || $from.parent.type.name !== "paragraph" || $from.parent.content.size || !parseExternalVideoUrl(url)) return false;

  const transaction = state.tr.insert($from.pos, state.schema.text(url, [link.create({ href: url, class: VIDEO_LINK_CLASS })]));
  // Leave the caret on a line below the video.
  const after = transaction.mapping.map($from.after());
  if (!transaction.doc.resolve(after).nodeAfter?.isTextblock) transaction.insert(after, state.schema.nodes.paragraph!.create());
  transaction.setSelection(TextSelection.near(transaction.doc.resolve(after + 1)));
  view.dispatch(transaction.scrollIntoView().setMeta("paste", true).setMeta("preventAutolink", true));
  return true;
};
