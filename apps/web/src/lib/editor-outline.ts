export type OutlineItem = {
  level: number;
  pos: number;
  text: string;
};

export type OutlineTreeItem = OutlineItem & {
  children: OutlineTreeItem[];
};

/**
 * Find the last outline heading at or above `threshold` using binary search.
 * Skips detached or hidden headings (`getTop` returning `null`) without scanning
 * the entire document on every scroll frame.
 */
export const findActiveOutlineItem = (
  items: readonly OutlineItem[],
  getTop: (item: OutlineItem, index: number) => number | null,
  threshold: number,
): OutlineItem | null => {
  let low = 0;
  let high = items.length - 1;
  let active: OutlineItem | null = null;

  while (low <= high) {
    const mid = (low + high) >> 1;
    let probe = mid;
    let top = getTop(items[probe]!, probe);

    if (top === null) {
      let left = mid - 1;
      let right = mid + 1;
      while (left >= low || right <= high) {
        if (right <= high) {
          const rightTop = getTop(items[right]!, right);
          if (rightTop !== null) {
            probe = right;
            top = rightTop;
            break;
          }
          right += 1;
        }
        if (left >= low) {
          const leftTop = getTop(items[left]!, left);
          if (leftTop !== null) {
            probe = left;
            top = leftTop;
            break;
          }
          left -= 1;
        }
      }
      if (top === null) break;
    }

    if (top <= threshold) {
      active = items[probe]!;
      low = probe + 1;
    } else {
      high = probe - 1;
    }
  }

  return active;
};

export const buildOutlineTree = (items: OutlineItem[]): OutlineTreeItem[] => {
  const roots: OutlineTreeItem[] = [];
  const ancestors: OutlineTreeItem[] = [];

  for (const item of items) {
    const treeItem: OutlineTreeItem = { ...item, children: [] };

    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.level >= item.level) {
      ancestors.pop();
    }

    const parent = ancestors[ancestors.length - 1];
    if (parent) {
      parent.children.push(treeItem);
    } else {
      roots.push(treeItem);
    }

    ancestors.push(treeItem);
  }

  return roots;
};
