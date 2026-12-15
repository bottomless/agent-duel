import type { ArenaSide, ArenaSummaryLink } from "@getpaseo/protocol/arena/rpc-schemas";
import { create } from "zustand";
import type { ArenaReviewLink } from "./summary-link";

/**
 * What the voter has chosen while reviewing one battle, held outside the card
 * so [review telemetry](review-telemetry.ts) can watch it without the
 * components carrying any telemetry of their own. Absent fields mean the
 * reader has not chosen and the card's own default stands, the same contract
 * `diff-layout.ts` uses for the layout.
 */
export type ArenaReviewTab = "verdict" | "changes";

export interface ArenaReviewState {
  /** The tab the reader picked. Absent means the card's default is standing. */
  readonly tab?: ArenaReviewTab;
  /**
   * The tab actually rendered, default included. Telemetry counts this rather
   * than `tab`: a reader who lands on Verdict and reads it has read it, whether
   * or not they ever touched the tab control.
   */
  readonly shownTab?: ArenaReviewTab;
  /**
   * The files whose diffs the reader has open, in the order they opened them. Absent means the
   * card's default is standing; empty means the reader closed every diff, which the default must
   * not reopen.
   */
  readonly files?: readonly string[];
  /**
   * The file whose diff the reader most recently opened, default included. Telemetry counts this
   * rather than `files`: a reader who opens Changes and reads the file already showing has read
   * it, whether or not they clicked anything.
   */
  readonly shownFile?: string;
  /** Row position of `shownFile`, which says whether the reader went in order. */
  readonly shownIndex?: number;
  /**
   * How many diffs the reader has opened. Closing the diff opened last leaves `shownFile` on it,
   * so this is what tells telemetry the reader opened that same file again.
   */
  readonly fileOpens?: number;
  readonly verdictExpanded?: boolean;
  /**
   * Whether the report was long enough to clip. Without it an unexpanded
   * verdict is indistinguishable from one that was never foldable.
   */
  readonly verdictFolded?: boolean;
  /** Contestants whose running app the reader opened through the preview proxy. */
  readonly previewsOpened?: readonly ArenaSide[];
  /**
   * The summary value's link the reader followed last, which Files changed highlights. Picking a
   * tab ends it, so going back to the summary and returning does not show it again.
   */
  readonly link?: ArenaReviewLink;
}

interface ArenaReviewStore {
  /** Per turn, not per chat: a chat holds many battles and each is reviewed on its own. */
  byTurn: Record<string, ArenaReviewState>;
  setTab: (turnId: string, tab: ArenaReviewTab) => void;
  setFiles: (turnId: string, files: readonly string[]) => void;
  setShownTab: (turnId: string, shownTab: ArenaReviewTab) => void;
  setShownFile: (turnId: string, shownFile: string, shownIndex: number) => void;
  openFile: (turnId: string, file: string, index: number) => void;
  setVerdictExpanded: (turnId: string, expanded: boolean) => void;
  setVerdictFolded: (turnId: string) => void;
  addPreviewOpened: (turnId: string, side: ArenaSide) => void;
  /** Shows a summary value's change: Files changed, with `files` open. */
  openLink: (turnId: string, link: ArenaSummaryLink, files: readonly string[]) => void;
  /** The file's diff brought link `id` into view. */
  markLinkShown: (turnId: string, id: number) => void;
}

const EMPTY: ArenaReviewState = {};

function patch(turnId: string, next: ArenaReviewState) {
  return (state: ArenaReviewStore) => ({
    byTurn: { ...state.byTurn, [turnId]: { ...state.byTurn[turnId], ...next } },
  });
}

export const useArenaReviewStore = create<ArenaReviewStore>((set) => ({
  byTurn: {},
  setTab: (turnId, tab) => set(patch(turnId, { tab, link: undefined })),
  setFiles: (turnId, files) => set(patch(turnId, { files })),
  setShownTab: (turnId, shownTab) =>
    set((state) => {
      if (state.byTurn[turnId]?.shownTab === shownTab) return state;
      return { byTurn: { ...state.byTurn, [turnId]: { ...state.byTurn[turnId], shownTab } } };
    }),
  setShownFile: (turnId, shownFile, shownIndex) =>
    set((state) => {
      // Returning the same state leaves subscribers untouched, so the card does
      // not re-render for a write that changes nothing.
      if (state.byTurn[turnId]?.shownFile === shownFile) return state;
      return {
        byTurn: { ...state.byTurn, [turnId]: { ...state.byTurn[turnId], shownFile, shownIndex } },
      };
    }),
  // Unlike `setShownFile`, every call is a new opening, the same file included.
  openFile: (turnId, shownFile, shownIndex) =>
    set((state) =>
      patch(turnId, {
        shownFile,
        shownIndex,
        fileOpens: (state.byTurn[turnId]?.fileOpens ?? 0) + 1,
      })(state),
    ),
  setVerdictExpanded: (turnId, verdictExpanded) => set(patch(turnId, { verdictExpanded })),
  addPreviewOpened: (turnId, side) =>
    set((state) => {
      const opened = state.byTurn[turnId]?.previewsOpened ?? [];
      if (opened.includes(side)) return state;
      return {
        byTurn: {
          ...state.byTurn,
          [turnId]: { ...state.byTurn[turnId], previewsOpened: [...opened, side] },
        },
      };
    }),
  openLink: (turnId, link, files) =>
    set((state) =>
      patch(turnId, {
        tab: "changes",
        files,
        link: { ...link, id: (state.byTurn[turnId]?.link?.id ?? 0) + 1, shown: false },
      })(state),
    ),
  markLinkShown: (turnId, id) =>
    set((state) => {
      const link = state.byTurn[turnId]?.link;
      if (!link || link.id !== id || link.shown) return state;
      return patch(turnId, { link: { ...link, shown: true } })(state);
    }),
  setVerdictFolded: (turnId) =>
    set((state) => {
      if (state.byTurn[turnId]?.verdictFolded) return state;
      return {
        byTurn: { ...state.byTurn, [turnId]: { ...state.byTurn[turnId], verdictFolded: true } },
      };
    }),
}));

export function useArenaReviewState(turnId: string): ArenaReviewState {
  return useArenaReviewStore((state) => state.byTurn[turnId] ?? EMPTY);
}
