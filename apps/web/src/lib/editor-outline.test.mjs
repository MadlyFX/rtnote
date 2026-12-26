import { describe, expect, test } from "bun:test";
import { buildOutlineTree, findActiveOutlineItem } from "./editor-outline";

const heading = (level, pos, text) => ({ level, pos, text });

describe("editor outline hierarchy", () => {
  test("nests headings beneath the closest preceding shallower heading", () => {
    const tree = buildOutlineTree([
      heading(1, 0, "Project"),
      heading(2, 10, "Plan"),
      heading(3, 20, "Draft"),
      heading(2, 30, "Review"),
      heading(1, 40, "Archive"),
    ]);

    expect(tree.map((item) => item.text)).toEqual(["Project", "Archive"]);
    expect(tree[0]?.children.map((item) => item.text)).toEqual(["Plan", "Review"]);
    expect(tree[0]?.children[0]?.children.map((item) => item.text)).toEqual(["Draft"]);
  });

  test("keeps skipped heading levels attached to the nearest valid ancestor", () => {
    const tree = buildOutlineTree([
      heading(2, 0, "Standalone"),
      heading(4, 10, "Detail"),
      heading(3, 20, "Sibling detail"),
      heading(2, 30, "Next section"),
    ]);

    expect(tree.map((item) => item.text)).toEqual(["Standalone", "Next section"]);
    expect(tree[0]?.children.map((item) => item.text)).toEqual(["Detail", "Sibling detail"]);
  });
});

describe("active outline heading lookup", () => {
  test("finds the last heading at or above the threshold with logarithmic probes", () => {
    const items = Array.from({ length: 128 }, (_, index) => heading(2, index * 10, `Chapter ${index + 1}`));
    let probes = 0;

    const active = findActiveOutlineItem(
      items,
      (_item, index) => {
        probes += 1;
        return (index - 73) * 120;
      },
      96,
    );

    expect(active?.pos).toBe(730);
    expect(probes).toBeLessThanOrEqual(10);
  });

  test("returns null when all headings are below the threshold", () => {
    const items = [heading(2, 0, "A"), heading(2, 10, "B"), heading(2, 20, "C")];
    const active = findActiveOutlineItem(items, (_item, index) => 120 + index * 100, 96);
    expect(active).toBeNull();
  });

  test("skips hidden or detached headings whose top measurement is null", () => {
    const items = [heading(2, 0, "A"), heading(2, 10, "Hidden 1"), heading(2, 20, "B"), heading(2, 30, "C")];
    const tops = [10, null, 80, 220];

    expect(findActiveOutlineItem(items, (_item, index) => tops[index] ?? null, 96)?.pos).toBe(20);
    expect(findActiveOutlineItem(items, () => null, 96)).toBeNull();
  });
});
