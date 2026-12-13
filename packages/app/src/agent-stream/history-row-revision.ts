import { useMemo } from "react";
import type { StreamItem } from "@/types/stream";
import type { StreamHistoryRowRevision } from "./strategy";

interface HistoryRowDisplayVariants {
  regular?: StreamItem;
  compact?: StreamItem;
}

const historyRowDisplayVariants = new WeakMap<StreamItem, HistoryRowDisplayVariants>();

function getHistoryRowDisplayVariant(item: StreamItem, compact: boolean): StreamItem {
  let variants = historyRowDisplayVariants.get(item);
  if (!variants) {
    variants = {};
    historyRowDisplayVariants.set(item, variants);
  }
  const key = compact ? "compact" : "regular";
  variants[key] ??= { ...item };
  return variants[key];
}

// Item identity is the render signal for history rows: the row boundary in view.tsx bails out
// until its item changes. Every viewport runs its history through this hook so a history host
// whose tool-call group keeps updating from the live head, a group whose expanded state changed,
// or a breakpoint change reaches the row as a fresh identity. Unchanged rows keep their identity,
// which is what limits a live update to the rows it touched.
export function useRevisedHistoryRows(
  items: StreamItem[],
  revision: StreamHistoryRowRevision | undefined,
): StreamItem[] {
  const globalDisplayState = revision?.globalDisplayState ?? false;
  const displayStateById = revision?.displayStateById;
  const contentById = revision?.contentById;
  return useMemo(() => {
    if (!displayStateById && !contentById) {
      return items.map((item) => getHistoryRowDisplayVariant(item, globalDisplayState));
    }
    return items.map((item) => {
      const variant = getHistoryRowDisplayVariant(item, globalDisplayState);
      const needsDisplayRevision = displayStateById?.has(variant.id) === true;
      const needsContentRevision = contentById?.has(variant.id) === true;
      if (!needsDisplayRevision && !needsContentRevision) {
        return variant;
      }
      // One fresh clone signals a revision; the display-state and content passes
      // each cloned once before, so a row in both maps was cloned twice. The row
      // identity signal is the same either way.
      return { ...variant };
    });
  }, [items, globalDisplayState, displayStateById, contentById]);
}
