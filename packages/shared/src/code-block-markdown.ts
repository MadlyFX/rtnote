import type { JSONContent, MarkdownRendererHelpers } from "@tiptap/core";

/** Longer than every backtick run of three or more in the code, so that none of them closes the block. */
const outerFence = (code: string): string => {
  let length = 3;
  for (const [run] of code.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1);
  return "`".repeat(length);
};

/** TipTap always writes a three-backtick fence, which a fence inside the code would close early. */
export const renderCodeBlockMarkdown = (node: JSONContent, helpers: MarkdownRendererHelpers): string => {
  const code = node.content ? helpers.renderChildren(node.content) : "";
  const fence = outerFence(code);
  return `${fence}${node.attrs?.language || ""}\n${code}\n${fence}`;
};
