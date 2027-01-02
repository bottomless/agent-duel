import { useTranslation } from "react-i18next";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from "react-native";
import { isWeb } from "@/constants/platform";
import { ArrowDown } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import type {
  ArenaHistoryItem,
  ArenaReplyTarget,
  ArenaRun,
  ArenaSide,
  ArenaSnapshot,
} from "@getpaseo/protocol/arena/rpc-schemas";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { ARENA_MAX_CONTENT_WIDTH } from "@/constants/layout";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { MessageOuterSpacingProvider, UserMessage } from "@/components/message";
import { ArenaBattleDiskCallout } from "./readiness-strip";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { ArenaRunThread } from "./run-thread";
import { ArenaThreadWindowProvider, useArenaThreadWindow } from "./thread-window";
import { ArenaWorkingInRow } from "./working-in-row";
import { ArenaRunTaskFooter } from "./task-progress-card";
import { openArenaWorktreeChanges } from "./explorer-selection";
import { ARENA_RUN_META_HEIGHT, ArenaRunMeta } from "./run-meta";
import {
  ArenaMessageAnchorProvider,
  ArenaPauseFollowProvider,
  ArenaRunTurnsMenu,
} from "./run-turns";
import type { ArenaTurnAction } from "./use-arena-session";
import { useArenaBattleActions } from "./use-battle-actions";
import { ArenaBattleOutcome } from "./battle-summary";
import { useArenaReviewTelemetry } from "./review-telemetry";
import { ArenaLiveReview } from "./battle-judging";
import { isStoppedByEarlyPick } from "./battle-result";
import type { ArenaPendingQuestion } from "./question";
import type { ArenaPendingPermission, ArenaPermissionReply } from "./permission";
import { Button } from "@/components/ui/button";
import { useContainerWidth } from "@/hooks/use-container-width";
import { Alert } from "@/components/ui/alert";
import { ArenaQueuedSteers } from "./queued-steers";
import { ArenaTransitionRow, arenaTransitionRowVisible } from "./transition-row";
import { ArenaTransitionTimeline } from "./transition-timeline";
import { arenaResolutionStatus, arenaSetupStatus } from "./transition-progress";
import { useArenaCardBleed } from "./content-column";
import { ArenaPaneActions, ArenaPanePreview } from "./pane-actions";
import { BATTLE_GUTTER, BATTLE_RAIL, STACKED_PANES_BREAKPOINT } from "./battle-layout";
import { isArenaBattleOnScreen } from "./summary-anchor";
import { arenaReplyAnswered, arenaReplyReaches, subscribeArenaReplySent } from "./reply-sent";
import { subscribeArenaJumpToPane } from "./jump-to-pane";
import { useBottomOverlayClearance } from "@/agent-stream/bottom-overlay-inset";
import { useRevealInStream } from "@/agent-stream/reveal-position";
import { useStableEvent } from "@/hooks/use-stable-event";
import { arenaPromptAttachmentPills } from "./prompt-attachment-pills";
import { arenaPromptImages } from "./prompt-images";
import { ArenaStickyTopProvider } from "./sticky-top";
import type { StartingArenaBattle } from "./use-arena-session";

type ArenaPaneView = ArenaSide | "both";

/** A reply whose answers the panes wait for, to bring them back into view when they land. */
interface AwaitedReply {
  turnId: string;
  target: ArenaReplyTarget;
  started: boolean;
}

// Room above a message the turns menu scrolls to, so it does not sit against the pane header.
const JUMP_TO_MESSAGE_INSET = 12;

function useArenaPaneView(turnIndex: number | undefined) {
  const [paneView, setPaneView] = useState<ArenaPaneView>("both");
  const lastTurnIndexRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (turnIndex === undefined) return;
    if (lastTurnIndexRef.current !== undefined && lastTurnIndexRef.current !== turnIndex) {
      setPaneView("both");
    }
    lastTurnIndexRef.current = turnIndex;
  }, [turnIndex]);
  return [paneView, setPaneView] as const;
}

// The composer stays available during a battle. Give the resting panes most of the chat viewport
// while leaving enough room to orient around the prompt and continue the conversation.
function useArenaPaneMaxHeight(): number {
  const { height } = useWindowDimensions();
  return Math.max(360, Math.round(height * 0.55));
}

/** The chat's reading column, for the prompt above the card. The card sets its own width. */
/** The card's frame. Edge to edge it keeps only its top and bottom edges; see `useArenaCardBleed`. */
function BattleCard({ children, testID }: { children: ReactNode; testID: string }) {
  const bleed = useArenaCardBleed();
  return (
    <View style={[styles.root, bleed && styles.rootBleed]} testID={testID}>
      {children}
    </View>
  );
}

function BattleReadingColumn({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <View style={styles.battleReadingColumn} testID={testID}>
      {children}
    </View>
  );
}

/**
 * A run's diff stats open the Changes tab on that run's worktree. The handler is
 * per side so the memoised status line keeps its identity between ticks.
 */
function useOpenRunChanges(input: {
  serverId: string;
  workspaceId: string;
  side: ArenaSide;
  run: ArenaRun | undefined;
}): (() => void) | undefined {
  const { serverId, workspaceId, side, run } = input;
  const browsable = Boolean(run?.worktree && run.worktreeActive);
  const open = useCallback(
    () => openArenaWorktreeChanges({ serverId, workspaceId, side }),
    [serverId, side, workspaceId],
  );
  return browsable ? open : undefined;
}

type JumpToMessage = (messageId: string | null) => void;

// ViewStyle has no "sticky", hence the cast, as in split-view.tsx.
const stickyHeaderStyle = isWeb
  ? ({ position: "sticky", top: 0, zIndex: 2 } as unknown as ViewStyle)
  : null;

/**
 * An answer's heading: its side's rule, the agent's name and state, and its tools. Side by side,
 * both headings share one row that sticks to the top of the chat for the whole battle, so the
 * names stay in view while reading the answers' ends and the review on their columns.
 */
function BattlePaneHeader({
  serverId,
  workspaceId,
  agentId,
  turnId,
  side,
  run,
  paneView,
  onPaneViewChange,
  onJumpToMessage,
  statusBelow,
  onFitChange,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  turnId: string;
  side: ArenaSide;
  run: ArenaRun | undefined;
  paneView: ArenaPaneView;
  onPaneViewChange: (value: ArenaPaneView) => void;
  onJumpToMessage: JumpToMessage;
  /** Set by the side-by-side headings so both put the status under the name together. */
  statusBelow?: boolean;
  onFitChange?: (side: ArenaSide, fit: PaneHeadingFit) => void;
}) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const dispatched = run?.startedAt ? run : undefined;
  const openChanges = useOpenRunChanges({ serverId, workspaceId, side, run });
  const expanded = paneView === side;
  const handleExpand = useCallback(() => {
    onPaneViewChange(side);
  }, [onPaneViewChange, side]);
  const handleRestore = useCallback(() => {
    onPaneViewChange("both");
  }, [onPaneViewChange]);
  const fit = usePaneHeadingFit();
  useEffect(() => {
    onFitChange?.(side, fit.fit);
  }, [fit.fit, onFitChange, side]);
  // Preview on the status line implies the status line, whatever the other heading does.
  const below = (statusBelow ?? false) || fit.fit !== "inline";
  const previewInline = fit.fit !== "preview_below";
  const status = (
    <View style={styles.paneStatus} onLayout={fit.onStatus}>
      {dispatched ? (
        <ArenaRunMeta
          run={dispatched}
          side={side}
          active={active}
          onOpenChanges={openChanges}
          showChangeSize={false}
        />
      ) : (
        <Text style={styles.status}>{t("arena.preparing")}</Text>
      )}
      {dispatched ? (
        <ArenaRunTurnsMenu run={dispatched} side={side} onJumpToMessage={onJumpToMessage} />
      ) : null}
    </View>
  );
  const preview = (
    <View style={styles.paneActionsSlot} onLayout={fit.onPreview}>
      <ArenaPanePreview turnId={turnId} side={side} run={run} />
    </View>
  );
  return (
    <View style={styles.paneHeader} testID={`arena-pane-header-${side}`}>
      <View style={[styles.paneRule, side === "a" ? styles.paneRuleA : styles.paneRuleB]} />
      <View style={styles.paneHeaderRow} onLayout={fit.onRow}>
        <View style={styles.paneHeading}>
          <Text style={styles.agentName} onLayout={fit.onName}>
            {t("arena.agent")} {side.toUpperCase()}
          </Text>
          {below ? null : status}
        </View>
        {previewInline ? preview : null}
        <View style={styles.paneActionsSlot} onLayout={fit.onActions}>
          <ArenaPaneActions
            serverId={serverId}
            workspaceId={workspaceId}
            agentId={agentId}
            side={side}
            run={run}
            expanded={expanded}
            onToggleExpanded={expanded ? handleRestore : handleExpand}
          />
        </View>
      </View>
      {below ? (
        <View style={styles.paneStatusLine}>
          {status}
          {previewInline ? null : <View style={styles.paneStatusLinePreview}>{preview}</View>}
        </View>
      ) : null}
    </View>
  );
}

const PANE_HEADER_GAP = 8;
const PANE_HEADING_GAP = 10;

/**
 * How a pane's heading fits its line. `inline`: the name, status, Preview and icons all fit.
 * `status_below`: the status takes its own line under the name; Preview stays beside the icons.
 * `preview_below`: even the name, Preview and icons do not fit, so Preview joins the status line
 * at its right end.
 */
export type PaneHeadingFit = "inline" | "status_below" | "preview_below";

const FIT_ORDER: Record<PaneHeadingFit, number> = { inline: 0, status_below: 1, preview_below: 2 };

function usePaneHeadingFit() {
  const [widths, setWidths] = useState({ row: 0, name: 0, status: 0, preview: 0, actions: 0 });
  const measure = useCallback(
    (key: keyof typeof widths) => (event: LayoutChangeEvent) => {
      const width = Math.ceil(event.nativeEvent.layout.width);
      setWidths((current) => (current[key] === width ? current : { ...current, [key]: width }));
    },
    [],
  );
  const handlers = useMemo(
    () => ({
      onRow: measure("row"),
      onName: measure("name"),
      onStatus: measure("status"),
      onPreview: measure("preview"),
      onActions: measure("actions"),
    }),
    [measure],
  );
  return { ...handlers, fit: paneHeadingFit(widths) };
}

function paneHeadingFit(widths: {
  row: number;
  name: number;
  status: number;
  preview: number;
  actions: number;
}): PaneHeadingFit {
  if (widths.row === 0) return "inline";
  const end = (widths.preview > 0 ? widths.preview + PANE_HEADER_GAP : 0) + widths.actions;
  if (widths.row >= widths.name + PANE_HEADING_GAP + widths.status + PANE_HEADER_GAP + end) {
    return "inline";
  }
  if (widths.row >= widths.name + PANE_HEADER_GAP + end) return "status_below";
  return widths.preview > 0 ? "preview_below" : "status_below";
}

/** How far below the top of `area` the top of `node` sits, in window pixels. */
function measureTopWithin(area: View, node: View, onTop: (top: number) => void) {
  area.measureInWindow((_areaX, areaY) => {
    node.measureInWindow((_x, y) => onTop(y - areaY));
  });
}

// A packet changes one side's run and renders the battle again. The other pane's props all stay
// as they were, so it skips the render instead of working through its whole thread.
const BattlePane = memo(function BattlePane({
  serverId,
  workspaceId,
  agentId,
  turnId,
  side,
  run,
  stoppedByEarlyPick,
  maxHeight,
  respondingQuestionId,
  respondingPermissionId,
  onQuestionResponse,
  onPermissionResponse,
  hidden,
  showDivider,
  stacked = false,
  paneView,
  onPaneViewChange,
  inlineHeader,
  jumpRef,
  showWorkingIn,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  /** Keys the preview-opened review event; empty while no turn exists yet. */
  turnId: string;
  side: ArenaSide;
  run: ArenaRun | undefined;
  /** The thread opens with the side's folder until the vote, which removes or moves it. */
  showWorkingIn: boolean;
  /** Stacked panes head themselves; side by side, the sticky row above both heads them. */
  inlineHeader: boolean;
  jumpRef: MutableRefObject<JumpToMessage | null>;
  stoppedByEarlyPick: boolean;
  maxHeight: number;
  respondingQuestionId: string | null;
  respondingPermissionId: string | null;
  onQuestionResponse: (
    run: ArenaRun,
    question: ArenaPendingQuestion,
    response: AgentPermissionResponse,
  ) => void;
  onPermissionResponse: (
    run: ArenaRun,
    permission: ArenaPendingPermission,
    response: ArenaPermissionReply,
  ) => void;
  hidden: boolean;
  showDivider: boolean;
  stacked?: boolean;
  paneView: ArenaPaneView;
  onPaneViewChange: (value: ArenaPaneView) => void;
}) {
  const { t } = useTranslation();
  const threadScrollRef = useRef<ScrollView>(null);
  const autoScrollEnabledRef = useRef(true);
  const userScrollActiveRef = useRef(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const contentHeightRef = useRef(0);
  const scrollOffsetRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const {
    window: threadWindow,
    hold: holdThreadRows,
    follow: followThreadRows,
    hasEarlier: hasEarlierRows,
    showEarlier: showEarlierRows,
    showAll: showAllRows,
  } = useArenaThreadWindow();
  const heightAtTopRef = useRef<number | null>(null);
  // A jump to a row that is not drawn yet, held until the thread has scrolled to it. Until then the
  // thread is still at its end, which does not mean the reader went back to the latest output.
  const pendingJumpRef = useRef<{ messageId: string | null } | null>(null);
  const threadAreaRef = useRef<View>(null);
  const messageAnchorsRef = useRef(new Map<string, View>());
  const registerMessageAnchor = useCallback((messageId: string, node: View | null) => {
    if (node) messageAnchorsRef.current.set(messageId, node);
    else messageAnchorsRef.current.delete(messageId);
  }, []);

  const scrollToLatest = useCallback(() => {
    if (!autoScrollEnabledRef.current) return;
    threadScrollRef.current?.scrollToEnd({ animated: false });
  }, []);
  useEffect(() => {
    autoScrollEnabledRef.current = true;
    userScrollActiveRef.current = false;
    contentHeightRef.current = 0;
    pendingJumpRef.current = null;
    setAwayFromLatest(false);
    followThreadRows();
    scrollToLatest();
  }, [followThreadRows, run?.id, scrollToLatest]);
  // A scroll view reports scrolling late, and rows added above move the offset with no report yet.
  const readScrollOffset = useCallback(() => {
    const node: unknown = threadScrollRef.current?.getScrollableNode();
    if (isWeb && node instanceof HTMLElement) scrollOffsetRef.current = node.scrollTop;
    return scrollOffsetRef.current;
  }, []);
  const setFollowing = useCallback(
    (following: boolean) => {
      autoScrollEnabledRef.current = following;
      setAwayFromLatest(!following);
      if (following) followThreadRows();
      else holdThreadRows();
    },
    [followThreadRows, holdThreadRows],
  );
  // Earlier rows are drawn while there is still a screen of thread left to scroll up through. The
  // browser keeps what the reader sees in place as they arrive, except at the very top.
  const fillAbove = useCallback(
    (above: number) => {
      if (!hasEarlierRows() || above >= viewportHeightRef.current) return;
      if (above < 1) heightAtTopRef.current = contentHeightRef.current;
      showEarlierRows();
    },
    [hasEarlierRows, showEarlierRows],
  );
  // At the very top it does not, and the reader would end up above everything just added.
  useLayoutEffect(() => {
    const height = heightAtTopRef.current;
    heightAtTopRef.current = null;
    const node: unknown = threadScrollRef.current?.getScrollableNode();
    if (height === null || !(isWeb && node instanceof HTMLElement) || node.scrollTop > 1) return;
    node.scrollTop += node.scrollHeight - height;
  }, [threadWindow]);
  // Content or a pane that resizes while following is paused does not scroll, so no scroll event
  // says where the reader now is. Closing history again can leave them at the bottom.
  const resyncPausedFollow = useCallback(() => {
    if (autoScrollEnabledRef.current) return;
    const distanceFromBottom =
      contentHeightRef.current - viewportHeightRef.current - readScrollOffset();
    setFollowing(distanceFromBottom <= 24 && !pendingJumpRef.current);
  }, [readScrollOffset, setFollowing]);
  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeightRef.current = height;
      if (autoScrollEnabledRef.current) scrollToLatest();
      else resyncPausedFollow();
      fillAbove(
        autoScrollEnabledRef.current ? height - viewportHeightRef.current : readScrollOffset(),
      );
    },
    [fillAbove, readScrollOffset, resyncPausedFollow, scrollToLatest],
  );
  const pauseFollow = useCallback(() => {
    autoScrollEnabledRef.current = false;
    holdThreadRows();
  }, [holdThreadRows]);
  const handleThreadLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      resyncPausedFollow();
      if (autoScrollEnabledRef.current) {
        fillAbove(contentHeightRef.current - viewportHeightRef.current);
      }
    },
    [fillAbove, resyncPausedFollow],
  );
  const handleScrollBeginDrag = useCallback(() => {
    userScrollActiveRef.current = true;
  }, []);
  const handleScrollEndDrag = useCallback(() => {
    userScrollActiveRef.current = false;
  }, []);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      scrollOffsetRef.current = contentOffset.y;
      viewportHeightRef.current = layoutMeasurement.height;
      const contentChangedBeforeCallback = contentSize.height !== contentHeightRef.current;
      if (
        contentChangedBeforeCallback &&
        autoScrollEnabledRef.current &&
        !userScrollActiveRef.current
      ) {
        contentHeightRef.current = contentSize.height;
        scrollToLatest();
        return;
      }

      const distanceFromBottom = Math.max(
        0,
        contentSize.height - layoutMeasurement.height - contentOffset.y,
      );
      setFollowing(distanceFromBottom <= 24 && !pendingJumpRef.current);
      fillAbove(contentOffset.y);
    },
    [fillAbove, scrollToLatest, setFollowing],
  );
  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    scrollToLatest();
  }, [scrollToLatest, setFollowing]);
  // A reply shows at the end of the thread it was sent to, wherever the reader had scrolled to.
  useEffect(() => {
    if (!turnId) return;
    return subscribeArenaReplySent(turnId, (target) => {
      if (arenaReplyReaches(target, side)) jumpToLatest();
    });
  }, [jumpToLatest, side, turnId]);
  // Pressing the decision row's "waiting for your answer" status brings this side's question or
  // permission card, its latest content while it waits, into view.
  useEffect(() => {
    if (!turnId) return;
    return subscribeArenaJumpToPane(turnId, (target) => {
      if (target === side) jumpToLatest();
    });
  }, [jumpToLatest, side, turnId]);
  // Scrolls the thread so the message sits just below its top, and stops following the latest
  // output. A null message is the turn's prompt, which shows above both panes rather than in the
  // thread, so the first turn starts at the top of the thread.
  const jumpToMessage = useCallback(
    (messageId: string | null) => {
      const anchor = messageId === null ? undefined : messageAnchorsRef.current.get(messageId);
      if (!anchor && hasEarlierRows()) {
        setFollowing(false);
        pendingJumpRef.current = { messageId };
        showAllRows();
        return;
      }
      const scrollTo = (y: number) => {
        setFollowing(false);
        const animated = pendingJumpRef.current === null;
        threadScrollRef.current?.scrollTo({ y: Math.max(0, y), animated });
        pendingJumpRef.current = null;
      };
      if (messageId === null) {
        scrollTo(0);
        return;
      }
      const threadArea = threadAreaRef.current;
      if (!anchor || !threadArea) {
        pendingJumpRef.current = null;
        return;
      }
      measureTopWithin(threadArea, anchor, (top) => {
        scrollTo(readScrollOffset() + top - JUMP_TO_MESSAGE_INSET);
      });
    },
    [hasEarlierRows, readScrollOffset, setFollowing, showAllRows],
  );
  useEffect(() => {
    const jump = pendingJumpRef.current;
    if (jump && !hasEarlierRows()) jumpToMessage(jump.messageId);
  }, [hasEarlierRows, jumpToMessage, threadWindow]);
  const handleQuestionResponse = useCallback(
    (question: ArenaPendingQuestion, response: AgentPermissionResponse) => {
      if (run) onQuestionResponse(run, question, response);
    },
    [onQuestionResponse, run],
  );
  const handlePermissionResponse = useCallback(
    (permission: ArenaPendingPermission, response: ArenaPermissionReply) => {
      if (run) onPermissionResponse(run, permission, response);
    },
    [onPermissionResponse, run],
  );
  // The pane height follows the window, so it is an inline pixel value rather than a
  // registered style (docs/unistyles.md, dynamic pixel styles on web). Running or settled, a pane
  // grows with its thread up to that height and no further.
  const paneStyle = useMemo(
    () => [
      styles.pane,
      hidden && styles.paneHidden,
      stacked && styles.paneStacked,
      showDivider && (stacked ? styles.paneStackedDivider : styles.paneDivider),
      inlineUnistylesStyle({ maxHeight }),
    ],
    [hidden, maxHeight, showDivider, stacked],
  );
  // The run exists from the moment its session is forked, which is before the worktrees are
  // ready and well before its prompt is dispatched. Treating that as started swaps the pane to
  // "Working" over a thread it has to guess at, and the only thing there to guess from is the
  // conversation it inherited. `startedAt` is written with the prompt boundary, so it means
  // dispatched rather than merely existing.
  const dispatched = run?.startedAt ? run : undefined;
  const queuedSteers = useMemo(
    () =>
      dispatched ? (
        <ArenaQueuedSteers run={dispatched} serverId={serverId} agentId={agentId} />
      ) : null,
    [dispatched, serverId, agentId],
  );
  const worktree = dispatched?.worktree;
  const workingIn = useMemo(
    () =>
      showWorkingIn && worktree ? (
        <ArenaWorkingInRow
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          side={side}
          worktree={worktree}
        />
      ) : null,
    [showWorkingIn, worktree, serverId, workspaceId, agentId, side],
  );
  const thread = dispatched ? (
    <ArenaMessageAnchorProvider value={registerMessageAnchor}>
      <ArenaThreadWindowProvider value={threadWindow}>
        <ArenaPauseFollowProvider value={pauseFollow}>
          <ArenaRunThread
            run={dispatched}
            leading={workingIn}
            stoppedByEarlyPick={stoppedByEarlyPick}
            queuedSteers={queuedSteers}
            respondingQuestionId={respondingQuestionId}
            respondingPermissionId={respondingPermissionId}
            onQuestionResponse={handleQuestionResponse}
            onPermissionResponse={handlePermissionResponse}
          />
        </ArenaPauseFollowProvider>
      </ArenaThreadWindowProvider>
    </ArenaMessageAnchorProvider>
  ) : null;
  // The sticky header row above both panes reaches this pane's thread through the ref.
  useEffect(() => {
    jumpRef.current = jumpToMessage;
    return () => {
      jumpRef.current = null;
    };
  }, [jumpRef, jumpToMessage]);
  return (
    <View style={paneStyle} testID={`arena-pane-${side}`}>
      {inlineHeader ? (
        <BattlePaneHeader
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          turnId={turnId}
          side={side}
          run={run}
          paneView={paneView}
          onPaneViewChange={onPaneViewChange}
          onJumpToMessage={jumpToMessage}
        />
      ) : null}
      <View style={styles.paneBody} testID={`arena-pane-body-${side}`}>
        {/* The jump button anchors to the thread, not the pane body, so it stays clear of the task
            footer and services strip below the thread. */}
        <View
          ref={threadAreaRef}
          collapsable={false}
          style={[styles.threadArea, run?.runState === "pending" && styles.runningThreadArea]}
        >
          <ScrollView
            ref={threadScrollRef}
            style={styles.threadScroll}
            contentContainerStyle={styles.threadContent}
            nestedScrollEnabled
            scrollEventThrottle={16}
            onScroll={handleScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={handleScrollEndDrag}
            onContentSizeChange={handleContentSizeChange}
            onLayout={handleThreadLayout}
            testID={`arena-thread-${side}`}
          >
            {thread}
          </ScrollView>
          {awayFromLatest ? (
            <View style={styles.latestOverlay} pointerEvents="box-none">
              <Button
                size="md"
                variant="outline"
                style={styles.latestButton}
                leftIcon={ArrowDown}
                accessibilityLabel={t("arena.latestAgent", { side: side.toUpperCase() })}
                onPress={jumpToLatest}
                testID={`arena-latest-${side}`}
              />
            </View>
          ) : null}
        </View>
        {run?.runState === "pending" ? (
          <ArenaRunTaskFooter run={run} paneMaxHeight={maxHeight} />
        ) : null}
      </View>
    </View>
  );
});

function runIsFinal(run: ArenaRun | undefined): boolean {
  return run !== undefined && run.runState !== "pending";
}

function runsAreFinal(runA: ArenaRun | undefined, runB: ArenaRun | undefined): boolean {
  return runIsFinal(runA) && runIsFinal(runB);
}

function runHasSettled(runA: ArenaRun | undefined, runB: ArenaRun | undefined): boolean {
  return (
    (runA !== undefined && runA.runState !== "pending") ||
    (runB !== undefined && runB.runState !== "pending")
  );
}

interface RespondingIds {
  questionId: string | null;
  permissionId: string | null;
}

const NOT_RESPONDING: RespondingIds = { questionId: null, permissionId: null };

/** Which of this run's prompts the in-flight action is answering, if any. */
function respondingIdsForRun(
  action: ArenaTurnAction | null,
  run: ArenaRun | undefined,
): RespondingIds {
  if (!action || !run) return NOT_RESPONDING;
  switch (action.kind) {
    case "reply_question":
    case "reject_question":
      return action.runId === run.id
        ? { questionId: action.questionRequestId, permissionId: null }
        : NOT_RESPONDING;
    case "reply_permission":
      return action.runId === run.id
        ? { questionId: null, permissionId: action.permissionRequestId }
        : NOT_RESPONDING;
    default:
      return NOT_RESPONDING;
  }
}

/** Keep both contestant panes mounted while the reader switches between them. */
function BattlePanes({
  serverId,
  workspaceId,
  agentId,
  turnId,
  runA,
  runB,
  turn,
  maxHeight,
  respondingA,
  respondingB,
  onQuestionResponse,
  onPermissionResponse,
  paneView,
  onPaneViewChange,
  onHeadersHeight,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  turnId: string;
  runA: ArenaRun | undefined;
  runB: ArenaRun | undefined;
  turn: Pick<ArenaHistoryItem, "selectedEarly" | "appliedSide" | "resolution"> | undefined;
  maxHeight: number;
  respondingA: RespondingIds;
  respondingB: RespondingIds;
  onQuestionResponse: (
    run: ArenaRun,
    question: ArenaPendingQuestion,
    response: AgentPermissionResponse,
  ) => void;
  onPermissionResponse: (
    run: ArenaRun,
    permission: ArenaPendingPermission,
    response: ArenaPermissionReply,
  ) => void;
  paneView: ArenaPaneView;
  onPaneViewChange: (value: ArenaPaneView) => void;
  /** The stuck headings' height, which the review's own sticky rows stop under; 0 when stacked. */
  onHeadersHeight: (height: number) => void;
}) {
  const { width, onLayout } = useContainerWidth();
  const stacked = width > 0 && width < STACKED_PANES_BREAKPOINT;
  const onHeadersLayout = useCallback(
    (event: LayoutChangeEvent) => onHeadersHeight(Math.ceil(event.nativeEvent.layout.height)),
    [onHeadersHeight],
  );
  useEffect(() => {
    if (stacked) onHeadersHeight(0);
  }, [onHeadersHeight, stacked]);
  const panesRef = useRef<View>(null);
  const headersRef = useRef<View>(null);
  const revealInStream = useRevealInStream();
  // The reply is in the panes, so that is where a send takes the chat when they are out of view,
  // and where it goes back to once the answers are in, unless the reader has scrolled since: the
  // review returns below the panes then. Side by side, the headings stick over the panes' top, so
  // the panes come into view under them.
  // Stacked panes are taller together than the chat, so there the pane replied to comes into view.
  const bothShown = paneView === "both";
  const paneToReveal = useStableEvent((target: ArenaReplyTarget) => {
    const panes = panesRef.current;
    if (!isWeb || !(panes instanceof HTMLElement)) return null;
    const onePane = stacked && bothShown && target !== "both";
    const element = onePane ? panes.querySelector(`[data-testid="arena-pane-${target}"]`) : panes;
    if (!(element instanceof HTMLElement)) return null;
    const headers = headersRef.current;
    return { element, coveredTop: headers instanceof HTMLElement ? headers.offsetHeight : 0 };
  });
  const revealReply = useStableEvent((target: ArenaReplyTarget, moment: "sent" | "answered") => {
    const revealed = paneToReveal(target);
    if (!revealInStream || !revealed) return;
    const { element, coveredTop } = revealed;
    if (moment === "sent") revealInStream.reveal(element, { coveredTop });
    else revealInStream.revealAgain(element, { coveredTop });
  });
  // The decision row's "waiting for your answer" brings the question to the reader wherever the
  // chat is scrolled to, clear of the row itself. The question ends its pane, so in a window too
  // low for the whole pane its end shows. A pane hidden behind the expanded other one shows first.
  const coveredBottom = useBottomOverlayClearance();
  const paneToShowRef = useRef<ArenaSide | null>(null);
  const showWaitingPane = useStableEvent((side: ArenaSide) => {
    if (!bothShown && paneView !== side) {
      paneToShowRef.current = side;
      onPaneViewChange("both");
      return;
    }
    const revealed = paneToReveal(side);
    if (!revealInStream || !revealed) return;
    const { element, coveredTop } = revealed;
    revealInStream.reveal(element, { coveredTop, coveredBottom, preferEnd: true });
  });
  useEffect(() => {
    if (!turnId) return;
    return subscribeArenaJumpToPane(turnId, showWaitingPane);
  }, [showWaitingPane, turnId]);
  useEffect(() => {
    const side = paneToShowRef.current;
    if (!side || !bothShown) return;
    paneToShowRef.current = null;
    showWaitingPane(side);
  }, [bothShown, showWaitingPane]);
  const finishedA = runIsFinal(runA);
  const finishedB = runIsFinal(runB);
  const finished = useMemo(() => ({ a: finishedA, b: finishedB }), [finishedA, finishedB]);
  const finishedRef = useRef(finished);
  finishedRef.current = finished;
  // A reply sent at the vote reaches runs that are still finished from the last answer; their
  // next finish counts only once they have started on it.
  const awaitedReplyRef = useRef<AwaitedReply | null>(null);
  useEffect(() => {
    if (!turnId) return;
    return subscribeArenaReplySent(turnId, (target) => {
      revealReply(target, "sent");
      awaitedReplyRef.current = {
        turnId,
        target,
        started: !arenaReplyAnswered(target, finishedRef.current),
      };
    });
  }, [revealReply, turnId]);
  useEffect(() => {
    const awaited = awaitedReplyRef.current;
    if (!awaited || awaited.turnId !== turnId) return;
    if (!arenaReplyAnswered(awaited.target, finished)) {
      awaited.started = true;
      return;
    }
    if (!awaited.started) return;
    awaitedReplyRef.current = null;
    revealReply(awaited.target, "answered");
  }, [finished, revealReply, turnId]);
  const jumpRefA = useRef<JumpToMessage | null>(null);
  const jumpRefB = useRef<JumpToMessage | null>(null);
  const jumpA = useCallback<JumpToMessage>((messageId) => jumpRefA.current?.(messageId), []);
  const jumpB = useCallback<JumpToMessage>((messageId) => jumpRefB.current?.(messageId), []);
  const [fits, setFits] = useState<Record<ArenaSide, PaneHeadingFit>>({
    a: "inline",
    b: "inline",
  });
  const handleFitChange = useCallback((side: ArenaSide, fit: PaneHeadingFit) => {
    setFits((current) => (current[side] === fit ? current : { ...current, [side]: fit }));
  }, []);
  // Side by side, both headings put the status under the name as soon as either needs to, so the
  // two headings keep one shape. A hidden pane's heading does not count.
  const visibleFits = paneView === "both" ? [fits.a, fits.b] : [paneView === "a" ? fits.a : fits.b];
  const statusBelow = visibleFits.some((fit) => FIT_ORDER[fit] >= FIT_ORDER.status_below);
  const headerProps = {
    serverId,
    workspaceId,
    agentId,
    turnId,
    paneView,
    onPaneViewChange,
    statusBelow,
    onFitChange: handleFitChange,
  };
  return (
    <>
      {/* A child of the battle, not of the panes, so it stays stuck through the review below. */}
      {stacked ? null : (
        <View
          ref={headersRef}
          collapsable={false}
          style={[styles.paneHeaders, stickyHeaderStyle]}
          onLayout={onHeadersLayout}
          testID="arena-pane-headers"
        >
          <View style={[styles.paneHeaderCell, paneView === "b" && styles.paneHidden]}>
            <BattlePaneHeader {...headerProps} side="a" run={runA} onJumpToMessage={jumpA} />
          </View>
          <View style={[styles.paneHeaderCell, paneView === "a" && styles.paneHidden]}>
            <BattlePaneHeader {...headerProps} side="b" run={runB} onJumpToMessage={jumpB} />
          </View>
        </View>
      )}
      <View
        ref={panesRef}
        collapsable={false}
        onLayout={onLayout}
        style={[styles.panes, stacked && styles.panesNarrow]}
      >
        <BattlePane
          inlineHeader={stacked}
          jumpRef={jumpRefA}
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          turnId={turnId}
          side="a"
          run={runA}
          stoppedByEarlyPick={isStoppedByEarlyPick({ runState: runA?.runState, side: "a", turn })}
          maxHeight={maxHeight}
          stacked={stacked}
          respondingQuestionId={respondingA.questionId}
          respondingPermissionId={respondingA.permissionId}
          onQuestionResponse={onQuestionResponse}
          onPermissionResponse={onPermissionResponse}
          hidden={paneView === "b"}
          showDivider={false}
          paneView={paneView}
          onPaneViewChange={onPaneViewChange}
          showWorkingIn={!turn?.resolution}
        />
        <BattlePane
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          turnId={turnId}
          side="b"
          run={runB}
          stoppedByEarlyPick={isStoppedByEarlyPick({ runState: runB?.runState, side: "b", turn })}
          maxHeight={maxHeight}
          stacked={stacked}
          respondingQuestionId={respondingB.questionId}
          respondingPermissionId={respondingB.permissionId}
          onQuestionResponse={onQuestionResponse}
          onPermissionResponse={onPermissionResponse}
          hidden={paneView === "a"}
          showDivider={paneView === "both"}
          paneView={paneView}
          onPaneViewChange={onPaneViewChange}
          inlineHeader={stacked}
          jumpRef={jumpRefB}
          showWorkingIn={!turn?.resolution}
        />
      </View>
    </>
  );
}

/** Setup occupies the stream before contestant panes are ready to appear. */
function ArenaPreparingBattleView({
  prompt,
  timestamp,
  testID,
}: {
  prompt: string;
  timestamp: number;
  testID: string;
}) {
  return (
    <MessageOuterSpacingProvider disableOuterSpacing>
      <View style={styles.preparingBattle} testID={testID}>
        <BattleReadingColumn testID="arena-battle-prompt-column">
          <UserMessage message={prompt} timestamp={timestamp} isPending />
        </BattleReadingColumn>
        <BattleReadingColumn>
          <ArenaTransitionTimeline phase="setup" />
        </BattleReadingColumn>
      </View>
    </MessageOuterSpacingProvider>
  );
}

export function ArenaDraftBattleView({ prompt, timestamp }: { prompt: string; timestamp: number }) {
  return (
    <ArenaPreparingBattleView
      prompt={prompt}
      timestamp={timestamp}
      testID="arena-draft-battle-view"
    />
  );
}

export function ArenaQueuedBattleView({
  prompt,
  timestamp,
}: {
  prompt: string;
  timestamp: number;
}) {
  return (
    <ArenaPreparingBattleView
      prompt={prompt}
      timestamp={timestamp}
      testID="arena-queued-battle-view"
    />
  );
}

function BattleTransitionSection({
  transition,
  runA,
  runB,
}: {
  transition: NonNullable<ArenaSnapshot["turn"]>["transition"];
  runA: ArenaRun | undefined;
  runB: ArenaRun | undefined;
}) {
  const copyOmissions = runA?.copyOmissions ?? runB?.copyOmissions;
  if (!arenaTransitionRowVisible(transition, copyOmissions)) return null;
  return (
    <View style={styles.rootSection}>
      <ArenaTransitionRow transition={transition} copyOmissions={copyOmissions} />
    </View>
  );
}

export function ArenaBattleView({
  serverId,
  workspaceId,
  agentId,
  snapshot,
  startingPrompt,
  ruled = false,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  snapshot: ArenaSnapshot;
  /** Keeps the submitted prompt visible until its turn arrives. */
  startingPrompt?: StartingArenaBattle;
  /** The chat has turns above, so the battle starts a new one under a rule, as the chat's do. */
  ruled?: boolean;
}) {
  const { t } = useTranslation();
  // Only the battle this view owns. A ready chat still carries the last resolved turn; while
  // the next battle is starting, rendering that turn would bring the previous battle back.
  const turn = isArenaBattleOnScreen(snapshot) ? snapshot.turn : undefined;
  const actions = useArenaBattleActions(serverId, agentId, turn);
  const paneMaxHeight = useArenaPaneMaxHeight();
  const runA = snapshot.runs.find((run) => run.side === "a");
  const runB = snapshot.runs.find((run) => run.side === "b");
  const promptImages = useMemo(
    () => arenaPromptImages(snapshot.runs, { serverId, agentId }),
    [snapshot.runs, serverId, agentId],
  );
  const promptAttachments = turn?.attachments;
  // An image shows as its thumbnail when the runs still hold it, and as a labelled pill otherwise.
  const promptAttachmentPills = useMemo(
    () =>
      arenaPromptAttachmentPills(
        promptImages.length > 0
          ? promptAttachments?.filter((attachment) => attachment.kind !== "image")
          : promptAttachments,
      ),
    [promptAttachments, promptImages.length],
  );
  const [paneView, setPaneView] = useArenaPaneView(turn?.index);
  const [paneHeadersHeight, setPaneHeadersHeight] = useState(0);
  const bothFinal = runsAreFinal(runA, runB);
  // Observes the review stores and the window; emits nothing into React state,
  // so the card renders exactly as it did without it. It starts with the first
  // result, while the early pick is on offer, and stays on until the vote: the
  // turn passes through `finalizing` between the two, and a gap there would
  // split one review into two timelines.
  useArenaReviewTelemetry({
    serverId,
    agentId,
    turnId: turn?.id ?? "",
    focused: false,
    settled: bothFinal,
    enabled:
      runHasSettled(runA, runB) &&
      turn !== undefined &&
      arenaSetupStatus(turn) === null &&
      !turn.resolution,
  });
  const { pendingAction } = actions;
  const respondingA = respondingIdsForRun(pendingAction, runA);
  const respondingB = respondingIdsForRun(pendingAction, runB);

  // Keep the previous turn's runs out of the next battle's setup.
  if (!turn) {
    return (
      <>
        {startingPrompt ? (
          <BattleReadingColumn testID="arena-battle-prompt-column">
            <UserMessage
              message={startingPrompt.prompt}
              images={startingPrompt.images}
              timestamp={startingPrompt.submittedAt}
              isPending
            />
          </BattleReadingColumn>
        ) : null}
        <BattleReadingColumn>
          <ArenaTransitionTimeline phase="setup" />
        </BattleReadingColumn>
      </>
    );
  }

  const settingUp = arenaSetupStatus(turn) !== null;
  const resolving = arenaResolutionStatus(turn) !== null;
  return (
    <>
      <View style={styles.prompt} testID="arena-battle-prompt-column">
        <View style={ruled ? styles.promptRule : undefined}>
          {/* The chat's own bubble at the battle's right edge, kept to the reading width, where
              the prompt stays once the battle is history (`ArenaRow` `prompt`). */}
          <View style={styles.promptBubble}>
            <MessageOuterSpacingProvider disableOuterSpacing>
              <UserMessage
                message={turn.prompt}
                images={promptImages}
                attachmentPills={promptAttachmentPills}
                timestamp={new Date(turn.createdAt).getTime()}
              />
            </MessageOuterSpacingProvider>
          </View>
        </View>
      </View>
      <ArenaBattleDiskCallout snapshot={snapshot} />
      {settingUp ? (
        <BattleReadingColumn>
          <ArenaTransitionTimeline phase="setup" turn={turn} />
        </BattleReadingColumn>
      ) : null}
      {!settingUp ? (
        <BattleCard testID="arena-battle-view">
          {actions.actionError ? (
            <View style={styles.rootSection} accessibilityRole="alert">
              <Alert
                variant="error"
                title={t("arena.actionFailed")}
                description={actions.actionError}
              />
            </View>
          ) : null}
          <BattlePanes
            key="battle-panes"
            serverId={serverId}
            workspaceId={workspaceId}
            agentId={agentId}
            turnId={turn.id}
            runA={runA}
            runB={runB}
            turn={turn}
            maxHeight={paneMaxHeight}
            respondingA={respondingA}
            respondingB={respondingB}
            onQuestionResponse={actions.replyQuestion}
            onPermissionResponse={actions.replyPermission}
            paneView={paneView}
            onPaneViewChange={setPaneView}
            onHeadersHeight={setPaneHeadersHeight}
          />
          {snapshot.chat.blockedReason ? (
            <View style={styles.rootSection}>
              <Alert
                variant="warning"
                title={t("arena.battlesPaused")}
                description={snapshot.chat.blockedReason}
                testID="arena-environment-problem"
              />
            </View>
          ) : null}
          <BattleTransitionSection transition={turn.transition} runA={runA} runB={runB} />
          {/* The review's file rows stick under the pane headings, which stay stuck through it. */}
          <ArenaStickyTopProvider value={paneHeadersHeight}>
            <View style={styles.reviewSection}>
              <ArenaLiveReview
                serverId={serverId}
                agentId={agentId}
                snapshot={snapshot}
                actions={actions}
              />
            </View>
            <View accessible accessibilityLiveRegion="polite">
              {turn.resolution ? (
                <View style={styles.reviewSection}>
                  <ArenaBattleOutcome item={turn} />
                </View>
              ) : null}
            </View>
          </ArenaStickyTopProvider>
        </BattleCard>
      ) : null}
      {resolving ? (
        <BattleReadingColumn>
          <ArenaTransitionTimeline phase="resolution" turn={turn} />
        </BattleReadingColumn>
      ) : null}
    </>
  );
}

// The height of a pane name's line, which the pane's actions centre on.
const PANE_NAME_LINE = 32;

const styles = StyleSheet.create((theme) => ({
  // The gap the stream's own row puts between a prompt and what answers it.
  preparingBattle: {
    gap: theme.spacing[3],
  },
  // The whole battle, on one pair of rails: no frame, the answers side by side, the review
  // rising from below them.
  root: {
    width: "100%",
    maxWidth: ARENA_MAX_CONTENT_WIDTH,
    alignSelf: "center",
  },
  rootBleed: {},
  prompt: {
    width: "100%",
    maxWidth: ARENA_MAX_CONTENT_WIDTH,
    alignSelf: "center",
    paddingHorizontal: BATTLE_RAIL,
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[6],
  },
  promptBubble: {
    alignSelf: "flex-end",
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  // The rule the chat draws above each turn's prompt (`ArenaRow`).
  promptRule: {
    paddingTop: theme.spacing[8],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  panesNarrow: { flexDirection: "column", rowGap: theme.spacing[6] },
  // On the panes' rails, opaque so the answers and the review scroll under it.
  paneHeaders: {
    flexDirection: "row",
    width: "100%",
    paddingHorizontal: BATTLE_RAIL - theme.spacing[3],
    columnGap: BATTLE_GUTTER - 2 * theme.spacing[3],
    paddingBottom: theme.spacing[2],
    backgroundColor: theme.colors.surface0,
  },
  paneHeaderCell: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "50%",
    minWidth: 0,
  },
  // Each pane keeps the thread's own 12px inset, so the rails sit that much inside the panes.
  panes: {
    flexDirection: "row",
    alignItems: "stretch",
    width: "100%",
    overflow: "hidden",
    paddingHorizontal: BATTLE_RAIL - theme.spacing[3],
    columnGap: BATTLE_GUTTER - 2 * theme.spacing[3],
    paddingBottom: theme.spacing[4],
  },
  rootSection: {
    paddingHorizontal: BATTLE_RAIL,
    paddingVertical: theme.spacing[3],
  },
  // The review draws its own edge, on the answers' text edge.
  reviewSection: {
    paddingHorizontal: BATTLE_RAIL,
  },
  battleReadingColumn: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  pane: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "50%",
    minWidth: 0,
  },
  paneStacked: { flexBasis: "auto" },
  paneStackedDivider: {},
  latestOverlay: {
    position: "absolute",
    bottom: theme.spacing[2],
    right: theme.spacing[3],
    zIndex: 1,
  },
  latestButton: {
    width: 32,
    paddingHorizontal: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface0,
  },
  paneBody: {
    flexGrow: 1,
    flexShrink: 1,
    overflow: "hidden",
  },
  paneDivider: {},
  paneHidden: {
    display: "none",
  },
  paneHeader: {
    paddingHorizontal: theme.spacing[3],
  },
  // A rule in the side's colour heads each answer, the colour of its Choose button below.
  paneRule: {
    height: 2,
  },
  paneRuleA: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  paneRuleB: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  // On a narrow pane the status wraps under the name, so the row aligns to its top and the
  // actions centre on the name's line rather than on the whole heading.
  paneHeaderRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: PANE_HEADER_GAP,
    marginTop: theme.spacing[4],
  },
  paneActionsSlot: {
    height: PANE_NAME_LINE,
    justifyContent: "center",
  },
  // The status under the name when the heading's line is full, with Preview at its right end
  // when even that line had no room for it.
  paneStatusLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PANE_HEADER_GAP,
  },
  // Stays at the right end even when the line is too short for both and it wraps.
  paneStatusLinePreview: {
    marginLeft: "auto",
  },
  paneHeading: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "baseline",
    flexWrap: "wrap",
    columnGap: PANE_HEADING_GAP,
  },
  paneStatus: {
    flexDirection: "row",
    alignItems: "baseline",
    columnGap: PANE_HEADING_GAP,
  },
  // The contestants are the headline of the battle, so their names are the largest type in it.
  // Never shrinks or truncates: the heading measures its full width to decide what moves.
  agentName: {
    flexShrink: 0,
    lineHeight: PANE_NAME_LINE,
    color: theme.colors.foreground,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.semibold,
    letterSpacing: -0.4,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: ARENA_RUN_META_HEIGHT,
  },
  // No floor once there is a thread: a short answer's pane fits it, so the review follows right
  // under the answers.
  threadArea: {
    position: "relative",
    flexGrow: 1,
    flexShrink: 1,
  },
  // A side that has not started yet has nothing to size the pane by.
  runningThreadArea: {
    minHeight: 80,
  },
  threadScroll: {
    flex: 1,
  },
  threadContent: {
    flexGrow: 1,
  },
}));
