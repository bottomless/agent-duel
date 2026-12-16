import { useTranslation } from "react-i18next";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown, ChevronRight, ChevronUp } from "lucide-react-native";
import { useHoldStreamPosition } from "@/agent-stream/hold-position";
import { DiffStat } from "@/components/diff-stat";
import { Button } from "@/components/ui/button";
import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { ArenaChangesRow } from "./changes-rows";
import { divergenceStatusLabel } from "./divergence";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useContainerWidth } from "@/hooks/use-container-width";
import { isWeb } from "@/constants/platform";
import { BATTLE_GUTTER } from "./battle-layout";
import { arenaChangesCountLabel } from "./changes-rows";
import { ArenaStickyTopProvider, useArenaStickyTop } from "./sticky-top";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Rows shown before the rest wait behind "Show more". A battle that touched hundreds of files
 * otherwise grows the list past the screen and pushes both agents' messages away. Neither the list
 * nor its diffs scroll inside themselves: the chat is the one scroll. An open row past these, such
 * as a default file deep in the list, shows after them on its own rather than pulling in every row
 * above it.
 */
const VISIBLE_ROWS = 8;

// The same width at which the battle stacks its two answers (`battle-view.tsx`). Narrower, a row
// keeps both sides' counts on one line, as in the side panel.
const SPLIT_MIN_WIDTH = 520;

/**
 * The files a battle touched, one row each, with what A and B did to them.
 *
 * Pressing a row opens that file's diff right under it, and pressing it again
 * closes it, the way a file header toggles its diff in a code review; several
 * can be open at once, and the chevron says which state each row is in. The
 * open row is the diff's header, so the diff carries no close control of its
 * own, and it sticks under the pane headings while its diff is in view, as a
 * file's header does on a code review page. git's verdict and the per-side
 * counts are words, not pills, so nothing on the row reads as a tab. Hover
 * follows docs/hover.md: a plain View tracks the pointer, the PressHighlight
 * inside it takes the press.
 */
export const ArenaChangesList = memo(function ArenaChangesList({
  rows,
  openFiles,
  waitingFor,
  onToggle,
  renderDiff,
}: {
  rows: readonly ArenaChangesRow[];
  /** The rows whose diffs are open. */
  openFiles: readonly string[];
  /** The side still working: its counts say so, and no verdict on a pair that is not in yet. */
  waitingFor?: ArenaSide;
  /** Opens a closed row's diff or closes an open one. */
  onToggle: (file: string) => void;
  /** The diff that opens under a row; `onColumns` when the rows sit on the answers' columns. */
  renderDiff: (file: string, onColumns: boolean) => ReactNode;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  // Rows past the first ones that have been open while the rest were hidden. Closing one leaves
  // it where it is, so the row the reader just pressed does not vanish from under the pointer.
  const [kept, setKept] = useState<readonly string[]>([]);
  const toggleShowAll = useCallback(() => {
    setShowAll((shown) => !shown);
    setKept([]);
  }, []);
  const beyond = showAll ? [] : rows.slice(VISIBLE_ROWS);
  const newlyOpen = beyond
    .filter((row) => openFiles.includes(row.file) && !kept.includes(row.file))
    .map((row) => row.file);
  if (newlyOpen.length > 0) setKept([...kept, ...newlyOpen]);
  const pinned = beyond.filter((row) => openFiles.includes(row.file) || kept.includes(row.file));
  const visible = showAll ? rows : [...rows.slice(0, VISIBLE_ROWS), ...pinned];
  const hidden = rows.length - visible.length;
  const footer = hidden > 0 || (showAll && rows.length > VISIBLE_ROWS);
  const listRef = useRef<View>(null);
  const { width, onLayout } = useWidthBeforePaint(listRef);
  if (width === null) {
    return <View ref={listRef} onLayout={onLayout} testID="arena-changes-list" />;
  }
  const split = width >= SPLIT_MIN_WIDTH;
  return (
    <View
      ref={listRef}
      style={split ? styles.splitList : styles.list}
      onLayout={onLayout}
      testID="arena-changes-list"
    >
      {split ? (
        <View style={styles.columns}>
          <SideTotals side="a" rows={rows} waiting={waitingFor === "a"} />
          <SideTotals side="b" rows={rows} waiting={waitingFor === "b"} />
        </View>
      ) : null}
      {visible.map((row, index) => (
        <ChangesFile
          key={row.file}
          row={row}
          open={openFiles.includes(row.file)}
          last={index === visible.length - 1 && !footer}
          split={split}
          waitingFor={waitingFor}
          onToggle={onToggle}
          renderDiff={renderDiff}
        />
      ))}
      {footer ? (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={hidden > 0 ? ChevronDown : ChevronUp}
          onPress={toggleShowAll}
          style={styles.more}
          testID="arena-changes-more"
        >
          {hidden > 0
            ? t(hidden === 1 ? "arena.moreFile" : "arena.moreFiles", { total: hidden })
            : t("arena.fewerFiles")}
        </Button>
      ) : null}
    </View>
  );
});

/**
 * The list's width, read before its first paint: null until then, while the list shows nothing.
 * Its diffs then mount on the answers' columns from the start. Moved onto them a frame later, a diff
 * narrows and re-wraps every line above the one a followed summary link just brought into view,
 * which pushes that line down the chat.
 */
function useWidthBeforePaint(list: RefObject<View | null>): {
  width: number | null;
  onLayout: (event: LayoutChangeEvent) => void;
} {
  const { width, onLayout } = useContainerWidth();
  const [firstWidth, setFirstWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = list.current;
    setFirstWidth(node instanceof HTMLElement ? node.getBoundingClientRect().width : 0);
  }, [list]);
  return { width: firstWidth === null ? null : width || firstWidth, onLayout };
}

// ViewStyle has no "sticky", hence the cast, as in battle-view.tsx. Every view on the web is its own
// stacking layer, so the row only has to rise over its diff, whose header slides under it at the end.
const stickyRowStyle = (top: number) =>
  isWeb ? ({ position: "sticky", top, zIndex: 1 } as unknown as ViewStyle) : null;

/**
 * A file's row and, when open, its diff, in one box: the row sticks only while its own diff is in
 * view, and the next file's row takes its place, rather than every open row piling up at the top.
 */
function ChangesFile({
  row,
  open,
  last,
  split,
  waitingFor,
  onToggle,
  renderDiff,
}: {
  row: ArenaChangesRow;
  open: boolean;
  /** The list's last item, whose own edge closes the band. */
  last: boolean;
  split: boolean;
  waitingFor: ArenaSide | undefined;
  onToggle: (file: string) => void;
  renderDiff: (file: string, onColumns: boolean) => ReactNode;
}) {
  const top = useArenaStickyTop();
  const frameRef = useRef<View>(null);
  const holdStreamPosition = useHoldStreamPosition();
  const [rowHeight, setRowHeight] = useState(0);
  const onRowLayout = useCallback(
    (event: LayoutChangeEvent) => setRowHeight(Math.ceil(event.nativeEvent.layout.height)),
    [],
  );
  // The row stays under the pointer as its diff opens or closes, even when it was stuck above a
  // long diff: otherwise the chat follows its end, or the row jumps back to where the file starts.
  const toggle = useCallback(
    (file: string) => {
      const frame = frameRef.current;
      if (isWeb && frame instanceof HTMLElement) holdStreamPosition?.(frame);
      onToggle(file);
    },
    [holdStreamPosition, onToggle],
  );
  const sticky = useMemo(() => (open ? stickyRowStyle(top) : null), [open, top]);
  return (
    <View>
      <View
        ref={frameRef}
        style={[split ? styles.splitRowFrame : styles.rowFrame, sticky]}
        onLayout={onRowLayout}
      >
        {split ? (
          <SplitChangesRow row={row} waitingFor={waitingFor} onToggle={toggle} open={open} />
        ) : (
          <ChangesRow row={row} waitingFor={waitingFor} onToggle={toggle} open={open} />
        )}
      </View>
      {open ? (
        <View
          style={[split ? styles.splitDiffBand : styles.diffBand, last && styles.diffBandLast]}
          testID={`arena-changes-diff-${row.file}`}
        >
          <ArenaStickyTopProvider value={top + rowHeight}>
            {renderDiff(row.file, split)}
          </ArenaStickyTopProvider>
        </View>
      ) : null}
    </View>
  );
}

function statusStyle(status: ArenaChangesRow["status"]) {
  if (status === "identical") return styles.statusSame;
  if (status === "diverging") return styles.statusDiverging;
  return styles.statusMuted;
}

function ChangesRow({
  row,
  waitingFor,
  onToggle,
  open,
}: {
  row: ArenaChangesRow;
  waitingFor: ArenaSide | undefined;
  onToggle: (file: string) => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const handlePress = useCallback(() => onToggle(row.file), [onToggle, row.file]);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  return (
    <View
      style={styles.rowContainer}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        onPress={handlePress}
        style={[styles.row, hovered && styles.rowHovered, open && styles.rowOpen]}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        accessibilityLabel={t(open ? "arena.hideDiff" : "arena.showDiff", { file: row.file })}
        testID={`arena-changes-row-${row.file}`}
      >
        {open ? (
          <ThemedChevronDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
        ) : (
          <ThemedChevronRight size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
        )}
        <Text style={styles.file} numberOfLines={1}>
          {row.file}
        </Text>
        {waitingFor ? null : (
          <Text style={[styles.status, statusStyle(row.status)]}>
            {divergenceStatusLabel(row.status, t)}
          </Text>
        )}
        <View style={styles.stats}>
          <SideStat side="a" row={row} waiting={waitingFor === "a"} />
          <SideStat side="b" row={row} waiting={waitingFor === "b"} />
        </View>
      </PressHighlight>
    </View>
  );
}

/** Each side's total, at the head of its column: how many files it changed and by how much. */
function SideTotals({
  side,
  rows,
  waiting,
}: {
  side: ArenaSide;
  rows: readonly ArenaChangesRow[];
  waiting: boolean;
}) {
  const { t } = useTranslation();
  const changed = rows.filter((row) => row.changedBy === "both" || row.changedBy === side);
  const additions = changed.reduce(
    (total, row) => total + (side === "a" ? row.additionsA : row.additionsB),
    0,
  );
  const deletions = changed.reduce(
    (total, row) => total + (side === "a" ? row.deletionsA : row.deletionsB),
    0,
  );
  let content: ReactNode;
  if (waiting) content = <Text style={styles.waiting}>{t("arena.working")}</Text>;
  else if (changed.length === 0)
    content = <Text style={styles.headText}>{t("arena.noChanges")}</Text>;
  else {
    content = (
      <>
        <Text style={styles.headText}>{arenaChangesCountLabel(changed.length)}</Text>
        <DiffStat additions={additions} deletions={deletions} />
      </>
    );
  }
  return (
    <View style={styles.column} testID={`arena-changes-head-${side}`}>
      <View style={styles.head}>{content}</View>
    </View>
  );
}

/**
 * Neither side changed a file: each answer says so under itself, rather than one sentence that
 * starts under A and reads as A's.
 */
export function ArenaNoChangesColumns() {
  const { t } = useTranslation();
  const { width, onLayout } = useContainerWidth();
  const split = width === 0 || width >= SPLIT_MIN_WIDTH;
  return (
    <View
      style={[styles.columns, !split && styles.columnsStacked]}
      onLayout={onLayout}
      testID="arena-identical-results"
    >
      {(["a", "b"] as const).map((side) => (
        <View key={side} style={styles.column} testID={`arena-changes-head-${side}`}>
          <View style={styles.head}>
            <Text style={styles.headText}>{t("arena.noChanges")}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

/**
 * A file on the answers' columns: what A did to it under A, what B did under B. The row is one
 * press target, and its diff opens under it, A's side on the left as the columns are.
 */
function SplitChangesRow({
  row,
  waitingFor,
  onToggle,
  open,
}: {
  row: ArenaChangesRow;
  waitingFor: ArenaSide | undefined;
  onToggle: (file: string) => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const handlePress = useCallback(() => onToggle(row.file), [onToggle, row.file]);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  return (
    <View
      style={styles.rowContainer}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        onPress={handlePress}
        style={[styles.splitRow, hovered && styles.rowHovered, open && styles.rowOpen]}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
        accessibilityLabel={t(open ? "arena.hideDiff" : "arena.showDiff", { file: row.file })}
        testID={`arena-changes-row-${row.file}`}
      >
        <SideCell side="a" row={row} waiting={waitingFor === "a"} open={open} />
        <SideCell side="b" row={row} waiting={waitingFor === "b"} />
      </PressHighlight>
    </View>
  );
}

function SideCell({
  side,
  row,
  waiting,
  open,
}: {
  side: ArenaSide;
  row: ArenaChangesRow;
  waiting: boolean;
  /** Set on A's cell only: the row's chevron sits at its start. */
  open?: boolean;
}) {
  const changed = row.changedBy === "both" || row.changedBy === side;
  const quiet = !waiting && !changed;
  return (
    <View style={styles.cell}>
      {open === undefined ? null : <RowChevron open={open} />}
      <Text style={[styles.file, quiet && styles.fileQuiet]} numberOfLines={1}>
        {row.file}
      </Text>
      <SideStat side={side} row={row} waiting={waiting} labelled={false} />
      {row.status === "identical" && !waiting ? <SameResult /> : null}
    </View>
  );
}

function RowChevron({ open }: { open: boolean }) {
  return open ? (
    <ThemedChevronDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
  ) : (
    <ThemedChevronRight size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
  );
}

function SameResult() {
  const { t } = useTranslation();
  return <Text style={styles.untouched}>· {t("arena.sameResult")}</Text>;
}

function SideStat({
  side,
  row,
  waiting,
  labelled = true,
}: {
  side: "a" | "b";
  row: ArenaChangesRow;
  /** The side is still working, so it has no counts yet. */
  waiting: boolean;
  /** On the answers' columns the column says whose count it is, so the letter goes. */
  labelled?: boolean;
}) {
  const { t } = useTranslation();
  const changed = row.changedBy === "both" || row.changedBy === side;
  const additions = side === "a" ? row.additionsA : row.additionsB;
  const deletions = side === "a" ? row.deletionsA : row.deletionsB;
  let stat: ReactNode;
  if (waiting) {
    stat = <Text style={styles.waiting}>{t("arena.working")}</Text>;
  } else if (!changed) {
    stat = <Text style={styles.untouched}>{t("arena.unchanged")}</Text>;
  } else if (row.binary) {
    stat = <Text style={styles.untouched}>{t("arena.binary")}</Text>;
  } else {
    stat = <DiffStat additions={additions} deletions={deletions} />;
  }
  if (!labelled) return <View style={styles.cellStat}>{stat}</View>;
  return (
    <View style={styles.sideStat}>
      <Text style={styles.sideLabel}>{side.toUpperCase()}</Text>
      {stat}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Clipped rather than hidden on the web: a hidden box scrolls, as far as sticky is concerned, so
  // an open row would stick inside the list instead of in the chat.
  list: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.base,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
    _web: { overflow: "clip" },
  },
  // A stuck row is opaque, so the code scrolling under it does not show through.
  rowFrame: {
    backgroundColor: theme.colors.surface0,
  },
  splitRowFrame: {
    backgroundColor: theme.colors.surface0,
  },
  // On the answers' columns there is no box: the columns' heads open it, hairlines part the rows.
  splitList: {},
  columns: {
    flexDirection: "row",
    columnGap: BATTLE_GUTTER,
  },
  columnsStacked: {
    flexDirection: "column",
    rowGap: theme.spacing[3],
  },
  column: {
    flex: 1,
    minWidth: 0,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  headText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
  },
  splitRow: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    columnGap: BATTLE_GUTTER,
    paddingVertical: theme.spacing[1],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  cell: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  cellStat: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  fileQuiet: {
    color: theme.colors.foregroundMuted,
  },
  splitDiffBand: {
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[3],
  },
  // An open diff is a band between its row and the next, one hairline above and below.
  diffBand: {
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  // The list's own border already closes the last band.
  diffBandLast: {
    borderBottomWidth: 0,
  },
  // The button's padding matches the rows', so its chevron sits on the rows' chevron rail.
  more: {
    alignSelf: "flex-start",
  },
  rowContainer: {
    position: "relative",
  },
  row: {
    minHeight: 36,
    flexDirection: "row",
    // In a narrow side panel the stats drop under the name rather than
    // squeezing it out; the name is what the row is for.
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowOpen: {
    backgroundColor: theme.colors.surface2,
  },
  file: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 120,
    minWidth: 0,
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily?.mono,
    fontSize: theme.fontSize.sm,
  },
  status: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  statusSame: {
    color: theme.colors.statusSuccess,
  },
  statusDiverging: {
    color: theme.colors.statusDanger,
  },
  statusMuted: {
    color: theme.colors.foregroundMuted,
  },
  stats: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    flexShrink: 0,
  },
  sideStat: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    // Both columns hold the widest stat so the rows line up on one rail.
    minWidth: 92,
  },
  sideLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    minWidth: 12,
  },
  untouched: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  waiting: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
}));
