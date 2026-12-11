import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { View, type FocusEvent, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useBottomOverlayClearance } from "@/agent-stream/bottom-overlay-inset";
import { useHoldStreamPosition } from "@/agent-stream/hold-position";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { useArenaReviewState, useArenaReviewStore } from "./review-state";
import { scrollerBounds, scrollingAncestor } from "./scrolling-ancestor";
import { useArenaStickyTop } from "./sticky-top";

// About fourteen lines of the judge's prose: the opening and the first table,
// which is where the decision usually is. The rest is one tap away.
const FOLDED_HEIGHT = 360;
// The fold's cut band: what showed last before the cut, and stays in view as the rest opens.
const FADE_HEIGHT = 40;
// A report up to this tall shows whole. The judge is asked for a short report
// (the opening and the differences table), and a fold that hides one row of
// that table costs the reader more than the extra height.
const FOLDS_FROM = 480;

/** Whether a report of this height folds; unmeasured prose does not. */
export function verdictFolds(proseHeight: number | null): boolean {
  return proseHeight !== null && proseHeight > FOLDS_FROM;
}

/** The judge's verdict as Markdown, inside the fold. */
export function VerdictBody({
  turnId,
  output,
  children,
}: {
  /** Keys the fold in the review store, where review telemetry can observe it. */
  turnId: string;
  output: string;
  children?: ReactNode;
}) {
  return (
    <VerdictFold turnId={turnId}>
      <MarkdownRenderer text={output} compact flatHeadings proseMeasure />
      {children}
    </VerdictFold>
  );
}

/**
 * The judge's verdict, shown whole when it is short and otherwise folded to
 * its opening until the reader asks for the rest, so a long report does not
 * push the changes and the vote out of view. Wraps either layout of the
 * report: the Markdown, or the report split along the answers' columns.
 */
export function VerdictFold({ turnId, children }: { turnId: string; children: ReactNode }) {
  const { t } = useTranslation();
  const setVerdictExpanded = useArenaReviewStore((state) => state.setVerdictExpanded);
  const setVerdictFolded = useArenaReviewStore((state) => state.setVerdictFolded);
  const full = useArenaReviewState(turnId).verdictExpanded === true;
  const [proseHeight, setProseHeight] = useState<number | null>(null);
  // The summary holds its place as it unfolds. With the chat at its end, the extra height would
  // push the text up instead, and the summary's bottom edge would move down by only the button.
  const bodyRef = useRef<View>(null);
  const holdStreamPosition = useHoldStreamPosition();
  const stickyTop = useArenaStickyTop();
  const bottomClearance = useBottomOverlayClearance();
  // Set as the reader unfolds it, so nothing else moves the chat.
  const revealOnOpen = useRef(false);
  const showAll = useCallback(() => {
    const body = bodyRef.current;
    if (isWeb && body instanceof HTMLElement) {
      holdStreamPosition?.(body);
      revealOnOpen.current = true;
    }
    setVerdictExpanded(turnId, true);
  }, [holdStreamPosition, setVerdictExpanded, turnId]);
  // Nothing past the cut can be scrolled to, so focus reaching a link there opens the rest.
  const proseRef = useRef<View>(null);
  const openOnFocus = useCallback(
    (event: FocusEvent) => {
      const prose = proseRef.current;
      const target: unknown = event.target;
      if (!isWeb || !(prose instanceof HTMLElement) || !(target instanceof HTMLElement)) return;
      const cut = prose.getBoundingClientRect().top + FOLDED_HEIGHT;
      if (target.getBoundingClientRect().top >= cut) showAll();
    },
    [showAll],
  );
  // The rest opens below the fold, where the decision row and the composer cover the chat's
  // bottom. The chat scrolls just far enough to bring the summary's end above them, but never so
  // far that the band where the fold cut it leaves the top: the reader carries on from there.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!full || !revealOnOpen.current || !(body instanceof HTMLElement)) return;
    revealOnOpen.current = false;
    const scroller = scrollingAncestor(body);
    if (!scroller) return;
    const view = scrollerBounds(scroller);
    const box = body.getBoundingClientRect();
    const covered = box.bottom - (view.bottom - bottomClearance);
    const room = box.top + FOLDED_HEIGHT - FADE_HEIGHT - (view.top + stickyTop);
    const delta = Math.min(covered, room);
    if (delta > 0) scroller.scrollTop += delta;
    holdStreamPosition?.(body);
  }, [bottomClearance, full, holdStreamPosition, stickyTop]);
  const onProseLayout = useCallback((event: LayoutChangeEvent) => {
    setProseHeight(event.nativeEvent.layout.height);
  }, []);
  const folded = !full && verdictFolds(proseHeight);
  // Record that a fold was on offer, whether or not the reader takes it. A
  // report short enough to show whole must not read as one left unopened.
  const foldable = verdictFolds(proseHeight);
  useEffect(() => {
    if (foldable) setVerdictFolded(turnId);
  }, [foldable, setVerdictFolded, turnId]);
  // Until the prose is measured the cap stays on without the button, so a
  // long report never shows tall for a frame before it folds.
  const capped = !full && (proseHeight === null || folded);
  return (
    <View ref={bodyRef} collapsable={false} style={styles.body} testID="arena-verdict-body">
      <View style={capped ? styles.folded : null} onFocus={folded ? openOnFocus : undefined}>
        {/* The prose keeps its natural height and the fold clips it; a bare
            max-height would let flex shrink every block until they overlap. */}
        <View
          ref={proseRef}
          style={styles.prose}
          onLayout={onProseLayout}
          testID="arena-verdict-prose"
        >
          {children}
        </View>
      </View>
      {folded ? <View style={styles.fade} pointerEvents="none" /> : null}
      {folded ? (
        <View style={styles.more}>
          <Button size="sm" variant="ghost" onPress={showAll} testID="arena-verdict-more">
            {t("arena.fullSummary")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[3],
  },
  // The cap keeps the changes and the decision bar within reach. No scroll of its own: inside the
  // chat that made two scrolls to manage, and the wheel stopped on the summary. Clipped rather
  // than hidden on the web, where focus would scroll a hidden box.
  folded: {
    maxHeight: FOLDED_HEIGHT,
    overflow: "hidden",
    _web: { overflow: "clip" },
  },
  prose: {
    flexShrink: 0,
  },
  fade: {
    position: "absolute",
    left: 0,
    right: 0,
    top: FOLDED_HEIGHT - FADE_HEIGHT,
    height: FADE_HEIGHT,
    // A hairline where the prose is cut, so the fold reads as a fold.
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  more: {
    flexDirection: "row",
  },
}));
