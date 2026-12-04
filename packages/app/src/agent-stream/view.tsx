import { ArenaRow, ArenaRowLayoutProvider, useArenaRowLayout } from "./arena-row-layout";
import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import type { ChatFindHistory } from "@/agent-stream/chat-find/types";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  View,
  Text,
  Pressable,
  Platform,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ArenaContentColumn } from "@/arena/content-column";
import { arenaTimelineQuestionResult } from "@/arena/question";
import { ArenaQuestionResultView } from "@/arena/question-result";
import { useMutation } from "@tanstack/react-query";
import { pendingPermissionAction, permissionResponseOptions } from "./permission-response";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Check, ChevronDown, X } from "lucide-react-native";
import {
  AssistantMessage,
  SpeakMessage,
  UserMessage,
  Notification,
  ToolCall,
  TodoListCard,
  CompactionMarker,
  MessageOuterSpacingProvider,
  type InlinePathTarget,
} from "@/components/message";
import { ThinkingBlock } from "@/components/thinking-block";
import { PlanCard } from "@/components/plan-card";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import { resolveComposerTranscriptClearance } from "@/composer/pill-styles";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { ArenaHistoryItem } from "@getpaseo/protocol/arena/rpc-schemas";
import type { PendingPermission } from "@/types/shared";
import type {
  AgentCapabilityFlags,
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { useSessionStore } from "@/stores/session-store";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { resolveContentMaxWidth, useSettings } from "@/hooks/use-settings";
import type { ToastApi } from "@/components/toast-host";
import { returnToTimelineTail } from "./timeline-tail-navigation";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { QuestionFormCard } from "@/components/question-form-card";
import {
  ToolCallExpansionContext,
  useAgentToolCallExpansion,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import {
  UserMessageExpansionContext,
  useAgentUserMessageExpansion,
} from "@/components/user-message/expansion-context";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { createStreamPresentation } from "./presentation";
import { OverviewToolCallGroupView } from "@/tool-calls/detail-level/overview/view";
import { IndentRail } from "@/components/indent-rail";
import { TurnSummaryLine } from "./turn-collapse/summary-line";
import { type AgentStreamRenderModel, buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import {
  type StreamFrameChildOrder,
  type StreamSegmentRenderers,
  type StreamViewportHandle,
} from "./strategy";
import { renderStreamRow, type RenderStreamItem } from "./stream-row";
import { renderArenaStreamRow } from "./arena-stream-row";
import { type NearBottom, useIsNearBottom, useNearBottom } from "./near-bottom";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import {
  CompletedTurnFooterRow,
  TurnFooter,
  TURN_FOOTER_BOTTOM_SPACING,
  type AssistantTurnForkHandler,
  type InFlightTurnForkHandler,
  type TurnContentStrategy,
} from "./turn-footer";
import {
  resolveBottomOverlayTailClearance,
  resolveBottomOverlayTailInset,
} from "./bottom-overlay-inset";
import { layoutStream, type StreamLayoutItem } from "./layout";
import {
  type BottomAnchorLocalRequest,
  type BottomAnchorRouteRequest,
} from "./bottom-anchor-controller";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { AssistantSelectionCopySurface } from "@/assistant-selection-copy/surface";
import { AssistantFileLinkResolverProvider, createInlinePathOpener } from "@/assistant-file-links";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import {
  createWorkspaceFileTabTarget,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useForkAgent } from "@/hooks/use-fork-agent";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { openWorkspaceSidePanelTab } from "@/workspace/side-panel-command";
import { arenaChatPendingWorkStart, orderArenaChat, orderArenaChatHead } from "@/arena/chat-order";
import {
  ArenaChatSubagent,
  ArenaChatTaskPrompt,
  type ArenaChatSubagentTimeline,
} from "@/arena/chat-subagent";
import {
  prepareGroupedHistory,
  type ToolCallGroupLookup,
} from "@/tool-calls/detail-level/grouping";
import {
  buildOverviewGroup,
  type OverviewToolCallGroup,
} from "@/tool-calls/detail-level/overview/model";
import { getArenaGapBetweenStreamItems } from "./spacing";
import { ArenaChatReasoning } from "@/arena/chat-reasoning";
import { useStreamHistoryWindow } from "./use-stream-history-window";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "@/plugins/timeline";

function renderLiveAuxiliaryNode(input: {
  liveContent: ReactNode;
  pendingPermissions: ReactNode;
  turnFooter: ReactNode;
  /** The fork's boundary when it closes the turn this footer ends: it goes below the footer. */
  forkBoundary: ReactNode;
  bottomOverlayInset: number;
}): ReactNode {
  if (
    !input.liveContent &&
    !input.pendingPermissions &&
    !input.turnFooter &&
    !input.forkBoundary &&
    input.bottomOverlayInset === 0
  ) {
    return null;
  }
  return (
    <>
      {input.turnFooter}
      {input.forkBoundary}
      {input.liveContent ? (
        <ArenaContentColumn fullBleed>
          <View style={stylesheet.listHeaderContent}>{input.liveContent}</View>
        </ArenaContentColumn>
      ) : null}
      {input.pendingPermissions ? (
        <View style={stylesheet.contentWrapper}>
          <View style={stylesheet.listHeaderContent}>{input.pendingPermissions}</View>
        </View>
      ) : null}
      {input.bottomOverlayInset > 0 ? (
        <BottomOverlayInset height={input.bottomOverlayInset} />
      ) : null}
    </>
  );
}

/**
 * Where a forked chat's copied history ends and its own begins. A battle chat draws it as the rule
 * that starts its next turn, the label on the line, so the turn after it draws none of its own.
 */
function ForkedChatBoundary() {
  const { t } = useTranslation();
  const arenaLayout = useArenaRowLayout();
  if (arenaLayout) {
    return (
      <ArenaRow fullWidth style={stylesheet.forkedArenaBoundaryRow}>
        <View
          accessibilityLabel={t("message.actions.forkedFromChat")}
          style={stylesheet.forkedArenaBoundary}
          testID="forked-chat-boundary"
        >
          <View style={stylesheet.forkedChatBoundaryLine} />
          <Text style={stylesheet.forkedArenaBoundaryText}>
            {t("message.actions.forkedFromChat")}
          </Text>
          <View style={stylesheet.forkedChatBoundaryLine} />
        </View>
      </ArenaRow>
    );
  }
  return (
    <View
      accessibilityLabel={t("message.actions.forkedFromChat")}
      style={stylesheet.forkedChatBoundary}
      testID="forked-chat-boundary"
    >
      <View style={stylesheet.forkedChatBoundaryLine} />
      <Text style={stylesheet.forkedChatBoundaryText}>{t("message.actions.forkedFromChat")}</Text>
      <View style={stylesheet.forkedChatBoundaryLine} />
    </View>
  );
}

function BottomOverlayInset({ height }: { height: number }) {
  const style = useMemo(() => ({ height }), [height]);
  return <View style={style} />;
}

function renderPendingPermissionsNode(input: {
  pendingPermissions: PendingPermission[];
  client: DaemonClient | null;
}): ReactNode {
  if (input.pendingPermissions.length === 0) {
    return null;
  }
  return (
    <View style={stylesheet.permissionsContainer}>
      {input.pendingPermissions.map((permission) => (
        <PermissionRequestCard key={permission.key} permission={permission} client={input.client} />
      ))}
    </View>
  );
}

/**
 * Where a row sits in an opened turn: its summary line's row, a row inside the turn, or the
 * turn's last row. The rail runs through the gaps between them so the turn reads as one block.
 */
type TurnIndent = "none" | "openedHost" | "nested" | "lastNested";

function renderStreamItemWithTurnFooter(input: {
  content: ReactNode;
  layoutItem: StreamLayoutItem;
  turnIndent: TurnIndent;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}): ReactNode {
  if (!input.content) {
    return null;
  }

  const footerHost = input.layoutItem.completedFooter;
  const footer = footerHost ? (
    <CompletedTurnFooterRow
      hostItemId={footerHost.itemId}
      strategy={input.strategy}
      items={footerHost.items}
      timing={footerHost.timing}
      startIndex={footerHost.startIndex}
      supportsTimelineCursor={input.supportsTimelineCursor}
      onForkAssistantTurn={input.onForkAssistantTurn}
    />
  ) : null;
  const content = (
    <StreamItemWrapper
      itemId={input.layoutItem.item.id}
      gapBelow={input.layoutItem.gapBelow}
      turnIndent={input.turnIndent}
    >
      {input.content}
    </StreamItemWrapper>
  );

  if (input.layoutItem.frameOrder === "footer-then-content") {
    return (
      <>
        {footer}
        {content}
      </>
    );
  }

  return (
    <>
      {content}
      {footer}
    </>
  );
}

function renderListEmptyComponent(input: {
  renderModel: AgentStreamRenderModel;
  emptyStateStyle: StyleProp<ViewStyle>;
  emptyText: string;
}): ReactNode {
  if (
    input.renderModel.boundary.hasVirtualizedHistory ||
    input.renderModel.boundary.hasMountedHistory ||
    input.renderModel.boundary.hasLiveHead ||
    input.renderModel.auxiliary.pendingPermissions ||
    input.renderModel.auxiliary.turnFooter
  ) {
    return null;
  }

  return (
    <View style={input.emptyStateStyle}>
      <Text style={stylesheet.emptyStateText}>{input.emptyText}</Text>
    </View>
  );
}

export interface AgentStreamViewHandle {
  scrollToBottom(reason?: BottomAnchorLocalRequest["reason"]): void;
  scrollToMessage(itemId: string): void;
  prepareForViewportChange(): void;
}

export interface AgentStreamViewProps {
  findHistory?: ChatFindHistory;
  agentId: string;
  serverId?: string;
  context: AgentScreenAgent;
  streamItems: StreamItem[];
  streamHead?: StreamItem[];
  pendingPermissions: Map<string, PendingPermission>;
  pendingMessageSubmissions?: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  routeBottomAnchorRequest?: BottomAnchorRouteRequest | null;
  isAuthoritativeHistoryReady?: boolean;
  isInitialHistoryLoading?: boolean;
  revealInitialHistory?: boolean;
  /** Tail space required by a transparent overlay rendered at the bottom edge. */
  bottomOverlayTailClearance?: number;
  /** Bottom offset required for controls floating above that overlay. */
  bottomOverlayControlClearance?: number;
  toast?: ToastApi | null;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  /** Content inserted immediately after a canonical stream item (for durable in-stream markers). */
  afterItems?: ReadonlyMap<string, ReactNode>;
  /** Rows that start a new turn in an Agent Duel chat, with a rule above them. */
  ruledItemIds?: ReadonlySet<string>;
  /** Each answer's head in an Agent Duel chat, keyed by the answer's first row. */
  turnHeads?: ReadonlyMap<string, ReactNode>;
  /** What ends a footer in an Agent Duel chat, a battle's result, keyed by the row it closes. */
  turnFooterEnds?: ReadonlyMap<string, ReactNode>;
  /** Every prompt row in an Agent Duel chat, steers included; the other rows are answers. */
  userRowIds?: ReadonlySet<string>;
  /** Canonical stream item after which inherited fork history ends. */
  forkBoundaryAfterItemId?: string;
  /** Transient content rendered at the live end of the transcript. */
  liveContent?: ReactNode;
  /** Height of floating composer controls that the jump button must clear. */
  bottomOverlayHeight?: number;
  readOnly?: boolean;
  /**
   * An Agent Duel chat, which reads the way its battle panes do: work before a turn's first text
   * sits beneath it (`orderArenaChat`) and reasoning folds into the work it leads into.
   */
  arenaChat?: boolean;
  arenaHistory?: readonly ArenaHistoryItem[];
  historyPagination?: {
    hasOlder: boolean;
    isLoadingOlder: boolean;
    progressKey: string | null;
    onLoadOlder: () => boolean | Promise<boolean>;
  };
}

const AGENT_CAPABILITY_FLAG_KEYS: (keyof AgentCapabilityFlags)[] = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
];

const EMPTY_STREAM_HEAD: StreamItem[] = [];

/**
 * `afterItems` keyed by the row that draws each anchor: an item folded into a work row is drawn by
 * that row's host, so what follows the item follows the row.
 */
function afterItemsByRow(
  afterItems: ReadonlyMap<string, ReactNode> | undefined,
  lanes: readonly (readonly StreamItem[])[],
  groupsByHostId: ToolCallGroupLookup<OverviewToolCallGroup>,
): ReadonlyMap<string, ReactNode> | undefined {
  if (!afterItems?.size || groupsByHostId.size === 0) return afterItems;
  let byRow: Map<string, ReactNode> | null = null;
  for (const row of lanes.flat()) {
    const hostId = row.id;
    const group = groupsByHostId.get(hostId);
    if (!group) continue;
    for (const item of group.run.calls) {
      const after = item.id === hostId ? undefined : afterItems.get(item.id);
      if (after === undefined) continue;
      byRow ??= new Map(afterItems);
      byRow.delete(item.id);
      const existing = byRow.get(hostId);
      byRow.set(
        hostId,
        existing === undefined ? (
          after
        ) : (
          <>
            {existing}
            {after}
          </>
        ),
      );
    }
  }
  return byRow ?? afterItems;
}

/**
 * An Agent Duel chat's tail and head in the order its battle panes show them (`orderArenaChat`).
 * The turn's leading work can sit in the tail while the text it belongs beneath is still in the
 * head; splitting once per tail keeps the history's memoized work off the live-head flush path.
 */
function useArenaChatOrder(
  arenaChat: boolean,
  tail: StreamItem[],
  head: StreamItem[] | undefined,
  lastTurnOpen: boolean,
): { tail: StreamItem[]; head: StreamItem[] | undefined } {
  const ordered = useMemo(
    () => (arenaChat ? orderArenaChat(tail, { lastTurnOpen }) : tail),
    [arenaChat, lastTurnOpen, tail],
  );
  const pendingWorkStart = useMemo(
    () => (arenaChat ? arenaChatPendingWorkStart(ordered) : ordered.length),
    [arenaChat, ordered],
  );
  const settled = useMemo(() => ordered.slice(0, pendingWorkStart), [ordered, pendingWorkStart]);
  const orderedHead = useMemo(
    () =>
      orderArenaChatHead(ordered.slice(pendingWorkStart), head ?? EMPTY_STREAM_HEAD, {
        lastTurnOpen,
      }),
    [head, lastTurnOpen, ordered, pendingWorkStart],
  );
  return orderedHead ? { tail: settled, head: orderedHead } : { tail: ordered, head };
}

function useRetainedValue<T>(value: T, active: boolean): T {
  const retainedRef = useRef(value);
  if (active) {
    retainedRef.current = value;
  }
  return active ? value : retainedRef.current;
}
const FORK_BOUNDARY_LABEL_HEIGHT = 20;
const EMPTY_PENDING_MESSAGE_SUBMISSIONS: readonly PendingMessageSubmission[] = [];
const GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT = 200;

// A floating overlay above the composer (the battle's decision pill) keeps the jump button just
// above it; otherwise the button clears the composer's floating controls.
function resolveBottomOverlayControlOffset(input: {
  clearance: number | undefined;
  overlayHeight: number | undefined;
}): number {
  const overlayHeight = input.overlayHeight ?? 0;
  if (overlayHeight > 0) {
    return Math.max(overlayHeight + SPACING[1], input.clearance ?? 0);
  }
  return Math.max(16, input.clearance ?? 0);
}

// Keep entry/exit animations off on Android due to RN dispatchDraw crashes
// tracked in react-native-reanimated#8422.
const shouldDisableEntryExitAnimations = Platform.OS === "android";
const scrollIndicatorFadeIn = shouldDisableEntryExitAnimations ? undefined : FadeIn.duration(200);
const scrollIndicatorFadeOut = shouldDisableEntryExitAnimations ? undefined : FadeOut.duration(200);

function ScrollToBottomButton({
  nearBottom,
  isTimelineDetached,
  bottomOffset,
  overlayHeight = 0,
  onPress,
}: {
  nearBottom: NearBottom;
  isTimelineDetached: boolean;
  bottomOffset: number;
  /** Height of floating composer controls; the button shrinks while it sits above them. */
  overlayHeight?: number;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const isNearBottom = useIsNearBottom(nearBottom);
  const containerStyle = useMemo(
    () => [stylesheet.scrollToBottomContainer, { bottom: bottomOffset }],
    [bottomOffset],
  );
  const compact = overlayHeight > 0;
  const buttonStyle = useMemo(
    () => [stylesheet.scrollToBottomButton, compact && stylesheet.scrollToBottomButtonCompact],
    [compact],
  );
  if (isNearBottom && !isTimelineDetached) return null;
  return (
    <View style={containerStyle} pointerEvents="box-none">
      <Animated.View entering={scrollIndicatorFadeIn} exiting={scrollIndicatorFadeOut}>
        <Pressable
          style={buttonStyle}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={t("agentStream.scrollToBottom")}
          testID="scroll-to-bottom-button"
        >
          <ChevronDown
            size={compact ? ICON_SIZE.sm : 24}
            color={stylesheet.scrollToBottomIcon.color}
          />
        </Pressable>
      </Animated.View>
    </View>
  );
}

const AgentStreamViewComponent = forwardRef<AgentStreamViewHandle, AgentStreamViewProps>(
  function AgentStreamView(
    {
      agentId,
      serverId,
      context,
      streamItems,
      streamHead: providedStreamHead,
      pendingPermissions,
      pendingMessageSubmissions = EMPTY_PENDING_MESSAGE_SUBMISSIONS,
      turnPresentation,
      routeBottomAnchorRequest = null,
      isAuthoritativeHistoryReady = true,
      isInitialHistoryLoading,
      revealInitialHistory,
      bottomOverlayTailClearance = 0,
      bottomOverlayControlClearance,
      toast,
      onOpenWorkspaceFile,
      afterItems,
      ruledItemIds,
      turnHeads,
      turnFooterEnds,
      userRowIds,
      forkBoundaryAfterItemId,
      liveContent,
      bottomOverlayHeight,
      readOnly = false,
      arenaChat,
      arenaHistory,
      historyPagination,
      findHistory,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const autoExpandReasoning = useSettings((settings) => settings.autoExpandReasoning);
    const chatDisplay = useSettings((settings) => settings.chatDisplay);
    const contentMaxWidth = useSettings(resolveContentMaxWidth);
    const viewportRef = useRef<StreamViewportHandle | null>(null);
    const pendingClientMessageIds = useMemo(
      () => new Set(pendingMessageSubmissions.map((submission) => submission.clientMessageId)),
      [pendingMessageSubmissions],
    );
    const isMobile = useIsCompactFormFactor();
    const streamRenderStrategy = useMemo(
      () =>
        resolveStreamRenderStrategy({
          platform: Platform.OS,
          isMobileBreakpoint: isMobile,
        }),
      [isMobile],
    );
    const nearBottom = useNearBottom(agentId);
    const [expandedInlineToolCallIds, setExpandedInlineToolCallIds] = useState<Set<string>>(
      new Set(),
    );
    const toolCallExpansion = useAgentToolCallExpansion(agentId);
    const userMessageExpansion = useAgentUserMessageExpansion(agentId);
    const expandedToolCallGroups = useExpandedToolCallGroups(toolCallExpansion);
    const [expandedTurnHostIds, setExpandedTurnHostIds] = useState<ReadonlySet<string>>(new Set());

    // Get serverId (fallback to agent's serverId if not provided)
    const resolvedServerId = serverId ?? context.serverId ?? "";
    const transformTimelineItem = useInstalledTimelineTransform(resolvedServerId);

    const client = useSessionStore((state) => state.sessions[resolvedServerId]?.client ?? null);
    const sessionStreamHead = useSessionStore((state) =>
      state.sessions[resolvedServerId]?.agentStreamHead?.get(agentId),
    );
    const streamHead = providedStreamHead ?? sessionStreamHead;
    const forkAgent = useForkAgent({ serverId: resolvedServerId, toast, readOnly });
    const supportsAgentForkContextCursor = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentForkContextCursor === true,
    );
    const timelineEpoch = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.epoch ?? null,
    );
    const isTimelineDetached = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineHasNewer.get(agentId) === true,
    );

    const workspaceRoot = context.cwd?.trim() || "";
    const { revealDirectory } = useFileExplorerActions({
      serverId: resolvedServerId,
      workspaceId: context.workspaceId,
      workspaceRoot,
    });
    const agentHistoryPagination = useLoadOlderAgentHistory({
      serverId: resolvedServerId,
      agentId,
      toast,
    });
    const {
      isLoadingOlder: remoteIsLoadingOlder,
      hasOlder: remoteHasOlder,
      progressKey: remoteProgressKey,
      loadOlder: loadRemoteOlder,
    } = historyPagination
      ? {
          isLoadingOlder: historyPagination.isLoadingOlder,
          hasOlder: historyPagination.hasOlder,
          progressKey: historyPagination.progressKey,
          loadOlder: historyPagination.onLoadOlder,
        }
      : agentHistoryPagination;

    const isActive = useRetainedPanelActive();
    const openInlineFile = useStableEvent(
      (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
        if (onOpenWorkspaceFile) {
          onOpenWorkspaceFile({ location, disposition });
        } else if (context.workspaceId) {
          navigateToWorkspace({
            serverId: resolvedServerId,
            workspaceId: context.workspaceId,
            target: createWorkspaceFileTabTarget(location),
          });
        }
      },
    );
    const openInlineDirectory = useStableEvent((directoryPath: string) => {
      void revealDirectory(directoryPath);
      openWorkspaceSidePanelTab({
        serverId: resolvedServerId,
        workspaceId: context.workspaceId,
        target: { kind: "files" },
      });
    });
    const openInlineOutsideDirectory = useOpenOutsideWorkspaceFolder(resolvedServerId);
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory: openInlineOutsideDirectory,
        }),
      [workspaceRoot, client, openInlineFile, openInlineDirectory, openInlineOutsideDirectory],
    );
    useEffect(() => {
      if (!isActive) inlinePathOpener.cancel();
      return () => inlinePathOpener.cancel();
    }, [inlinePathOpener, isActive]);
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      handleInlinePathPress({ raw: filePath, path: filePath }, "preferred");
    });

    const handleForkAssistantTurn: AssistantTurnForkHandler = useStableEvent(
      async ({ target, boundary }) => {
        await forkAgent({
          agentId,
          agent: context,
          target,
          boundary,
        });
      },
    );

    // The in-flight turn forks with no boundary at all: `selectForkContextRows`
    // projects the whole timeline when neither boundary field is given, so the
    // fork carries everything up to now, including the response still streaming
    // in front of the user.
    const handleForkInFlightTurn: InFlightTurnForkHandler = useStableEvent(async (target) => {
      await forkAgent({
        agentId,
        agent: context,
        target,
      });
    });

    // Freeze stream presentation while this tab slot is hidden to prevent offscreen
    // cell-window and turn-lifecycle renders from background agents.
    // When isActive flips back to true, the context change triggers a re-render and
    // the component reads the current (fresh) streamItems/streamHead from props.
    const retainedStreamItems = useRetainedValue(streamItems, isActive);
    const retainedStreamHead = useRetainedValue(streamHead, isActive);
    const effectiveTurnPresentation = useRetainedValue(turnPresentation, isActive);
    const isTurnActive = effectiveTurnPresentation.isActive;
    const { tail: effectiveStreamItems, head: effectiveStreamHead } = useArenaChatOrder(
      arenaChat === true,
      retainedStreamItems,
      retainedStreamHead,
      isTurnActive,
    );
    const presentStream = useMemo(() => createStreamPresentation(), []);
    const presentation = useMemo(
      () =>
        presentStream({
          tail: effectiveStreamItems,
          head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
          transform: transformTimelineItem,
          display: chatDisplay,
          autoExpandReasoning,
          expandedTurnHostIds,
          isTurnActive,
          activeTurnId: effectiveTurnPresentation.turnId,
          arena: arenaChat,
        }),
      [
        presentStream,
        arenaChat,
        effectiveStreamItems,
        effectiveStreamHead,
        transformTimelineItem,
        chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        isTurnActive,
        effectiveTurnPresentation.turnId,
      ],
    );
    const {
      start: historyWindowStart,
      hasLocalHistory,
      revealLoadedHistory,
      loadOlder,
    } = useStreamHistoryWindow({
      items: presentation.tail,
      loadRemoteOlder,
    });
    const isLoadingOlder = remoteIsLoadingOlder;
    const hasOlder = hasLocalHistory || remoteHasOlder;
    const progressKey = `${remoteProgressKey ?? "local"}:${historyWindowStart}`;

    const baseRenderModel = useMemo(() => {
      return buildAgentStreamRenderModel({
        isTurnActive,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        tail: presentation.tail,
        head: presentation.head,
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
        historyStart: historyWindowStart,
        arenaHistory,
      });
    }, [
      isMobile,
      isTurnActive,
      presentation.head,
      presentation.tail,
      effectiveTurnPresentation.startedAt,
      historyWindowStart,
      arenaHistory,
    ]);
    const streamLayout = useMemo(
      () =>
        layoutStream({
          strategy: streamRenderStrategy,
          isTurnActive,
          history: baseRenderModel.history,
          liveHead: baseRenderModel.segments.liveHead,
          timingByItemId: baseRenderModel.turnTiming.byItemId,
          arena: arenaChat,
        }),
      [
        arenaChat,
        baseRenderModel.history,
        baseRenderModel.segments.liveHead,
        baseRenderModel.turnTiming.byItemId,
        isTurnActive,
        streamRenderStrategy,
      ],
    );
    const handleTimelineHistoryLoadError = useCallback(() => {
      toast?.error(t("agentStream.historyLoadFailed"));
    }, [t, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(baseRenderModel.history.map(getStreamItemMessageId)),
      [baseRenderModel.history],
    );
    const mountedMessageIds = useMemo(() => {
      const liveHeadMessageIds = new Set(
        baseRenderModel.segments.liveHead.map(getStreamItemMessageId),
      );
      return {
        has: (messageId: string) =>
          mountedHistoryMessageIds.has(messageId) || liveHeadMessageIds.has(messageId),
      };
    }, [baseRenderModel.segments.liveHead, mountedHistoryMessageIds]);

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          viewportRef.current?.scrollToBottom(reason);
        },
        scrollToMessage(itemId: string) {
          viewportRef.current?.scrollToMessage?.(itemId);
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
      }),
      [],
    );

    const scrollToBottom = useCallback(() => {
      if (!isTimelineDetached) {
        viewportRef.current?.scrollToBottom("jump-to-bottom");
        return;
      }
      void returnToTimelineTail({
        fetchTail: () =>
          getHostRuntimeStore().fetchAgentTimeline(resolvedServerId, agentId, {
            ...planTimelineTailFetch(),
          }),
        scrollToBottom: () => viewportRef.current?.scrollToBottom("jump-to-bottom"),
        onError: handleTimelineHistoryLoadError,
      });
    }, [agentId, handleTimelineHistoryLoadError, isTimelineDetached, resolvedServerId]);

    const setInlineDetailsExpanded = useCallback(
      (itemId: string, expanded: boolean) => {
        if (!streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion()) {
          return;
        }
        setExpandedInlineToolCallIds((previous) => {
          const next = new Set(previous);
          if (expanded) {
            next.add(itemId);
          } else {
            next.delete(itemId);
          }
          return next;
        });
      },
      [streamRenderStrategy],
    );

    // The summary line holds its row around this; chat find opens a turn without a hold.
    const setTurnExpanded = useCallback((hostId: string, expanded: boolean) => {
      setExpandedTurnHostIds((previous) => {
        if (previous.has(hostId) === expanded) return previous;
        const next = new Set(previous);
        if (expanded) {
          next.add(hostId);
        } else {
          next.delete(hostId);
        }
        return next;
      });
    }, []);
    // Chat find reveals a match inside a collapsed turn by opening the turn first.
    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
      const hostId = presentation.turns.hostIdByFoldedMessageId.get(messageId);
      if (hostId && !expandedTurnHostIds.has(hostId)) {
        setTurnExpanded(hostId, true);
        return true;
      }
      return revealLoadedHistory(messageId);
    });
    // Read through a stable event so a collapse rerun does not change the renderer identity;
    // nested rows are revised through `historyRowRevision`.
    const getTurnIndent = useStableEvent((layoutItem: StreamLayoutItem): TurnIndent => {
      const { nestedItemIds } = presentation.turns;
      const { item } = layoutItem;
      if (nestedItemIds.has(item.id)) {
        const below = layoutItem.belowItem;
        return below && nestedItemIds.has(below.id) ? "nested" : "lastNested";
      }
      return item.kind === "turn_summary" && item.expanded ? "openedHost" : "none";
    });

    const setToolCallGroupExpanded = toolCallExpansion.setGroupExpanded;

    const renderUserMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "user_message" }>) => {
        return (
          <UserMessage
            itemId={item.id}
            serverId={resolvedServerId}
            agentId={agentId}
            messageId={item.messageId}
            message={item.text}
            sender={item.sender}
            images={item.images}
            attachments={item.attachments}
            timestamp={item.timestamp.getTime()}
            capabilities={context.capabilities}
            client={client}
            isFirstInGroup={layoutItem.isFirstInUserGroup}
            isLastInGroup={layoutItem.isLastInUserGroup}
            isPending={
              item.clientMessageId !== undefined &&
              pendingClientMessageIds.has(item.clientMessageId)
            }
          />
        );
      },
      [context.capabilities, agentId, client, pendingClientMessageIds, resolvedServerId],
    );

    const renderAssistantMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "assistant_message" }>) => {
        return (
          <AssistantFileLinkResolverProvider
            client={client}
            serverId={resolvedServerId}
            workspaceRoot={workspaceRoot}
            onOpenWorkspaceFile={handleInlinePathPress}
            toast={toast}
          >
            <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
              {(renderFullContent) => (
                <AssistantMessage
                  renderFullContent={renderFullContent}
                  occurrenceKey={createAssistantImageOccurrenceKey({ agentId, itemId: item.id })}
                  message={item.text}
                  timestamp={item.timestamp.getTime()}
                  workspaceRoot={workspaceRoot}
                  serverId={resolvedServerId}
                  client={client}
                  spacing={layoutItem.assistantSpacing}
                  phase={layoutItem.phase}
                />
              )}
            </ChatFindExpansion>
          </AssistantFileLinkResolverProvider>
        );
      },
      [agentId, client, handleInlinePathPress, resolvedServerId, toast, workspaceRoot],
    );

    const renderThoughtItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "thought" }>) => {
        if (arenaChat) {
          return (
            <ArenaChatReasoning
              itemId={item.id}
              text={item.text}
              active={item.status !== "ready"}
              expanded={expandedToolCallGroups.has(item.id)}
              onExpandedChange={setToolCallGroupExpanded}
            />
          );
        }
        return (
          <ThoughtSlot
            text={item.text}
            status={item.status}
            isLastInSequence={layoutItem.isLastInToolSequence}
            defaultExpanded={autoExpandReasoning}
          />
        );
      },
      [arenaChat, autoExpandReasoning, expandedToolCallGroups, setToolCallGroupExpanded],
    );

    // A subagent row draws its transcript with the renderers below, which draw subagent rows in turn.
    // The ref breaks that cycle; it is set on every render, before any row draws.
    const subagentTranscriptRef = useRef<(timeline: ArenaChatSubagentTimeline) => ReactNode>(
      () => null,
    );
    const renderSubagentTranscriptFromRef = useCallback(
      (timeline: ArenaChatSubagentTimeline) => subagentTranscriptRef.current(timeline),
      [],
    );

    const renderSingleToolCallItem = useCallback(
      (
        item: Extract<StreamItem, { kind: "tool_call" }>,
        isLastInSequence: boolean,
        options: { maxDetailHeight?: number; standalone?: boolean } = {},
      ) => {
        const questionResult = arenaTimelineQuestionResult(item);
        if (questionResult) return <ArenaQuestionResultView result={questionResult} />;
        const { payload } = item;

        if (payload.source === "agent") {
          const data = payload.data;

          if (arenaChat && data.detail.type === "sub_agent" && data.detail.childSessionId) {
            return (
              <ArenaChatSubagent
                callId={item.id}
                expanded={expandedToolCallGroups.has(item.id)}
                onExpandedChange={setToolCallGroupExpanded}
                serverId={resolvedServerId}
                parentAgentId={agentId}
                subagentId={data.detail.childSessionId}
                description={
                  data.detail.description?.trim() || data.detail.subAgentType || "Subagent"
                }
                status={data.status}
                renderTranscript={renderSubagentTranscriptFromRef}
                transcriptRevision={expandedToolCallGroups}
              />
            );
          }

          if (
            data.name === "speak" &&
            data.detail.type === "unknown" &&
            typeof data.detail.input === "string" &&
            data.detail.input.trim()
          ) {
            return (
              <SpeakMessage message={data.detail.input} timestamp={item.timestamp.getTime()} />
            );
          }

          return (
            <ToolCallSlot
              itemId={item.id}
              onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
              toolName={data.name}
              error={data.error}
              status={data.status}
              detail={data.detail}
              cwd={context.cwd}
              serverId={resolvedServerId}
              metadata={data.metadata}
              agentMessage={data.agentMessage}
              isLastInSequence={isLastInSequence}
              onOpenFilePath={handleToolCallOpenFile}
              standalone={options.standalone}
              maxDetailHeight={options.maxDetailHeight}
              flushRow={arenaChat}
              labelSizedIcon={arenaChat}
            />
          );
        }

        const data = payload.data;
        return (
          <ToolCallSlot
            itemId={item.id}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            toolName={data.toolName}
            args={data.arguments}
            result={data.result}
            status={data.status}
            isLastInSequence={isLastInSequence}
            onOpenFilePath={handleToolCallOpenFile}
            standalone={options.standalone}
            maxDetailHeight={options.maxDetailHeight}
            flushRow={arenaChat}
            labelSizedIcon={arenaChat}
          />
        );
      },
      [
        agentId,
        arenaChat,
        context.cwd,
        expandedToolCallGroups,
        handleToolCallOpenFile,
        renderSubagentTranscriptFromRef,
        resolvedServerId,
        setInlineDetailsExpanded,
        setToolCallGroupExpanded,
      ],
    );

    // Read through a stable event so live group updates do not change the renderer identity
    // every tick; history hosts whose group changed are revised through `historyRowRevision`.
    const getToolCallGroup = useStableEvent((hostId: string) =>
      presentation.groupsByHostId.get(hostId),
    );
    const renderToolCallItem = useCallback(
      (
        layoutItem: StreamLayoutItem,
        item: Extract<StreamItem, { kind: "tool_call" | "thought" }>,
        groups?: ToolCallGroupLookup<OverviewToolCallGroup>,
      ) => {
        const group = groups ? groups.get(item.id) : getToolCallGroup(item.id);
        if (!group) {
          return item.kind === "thought"
            ? renderThoughtItem(layoutItem, item)
            : renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        // In a battle chat one call is drawn as itself, as the battle's panes draw it; a group of
        // one would name the call and hold the same call again inside.
        if (arenaChat && group.run.calls.length === 1 && item.kind === "tool_call") {
          return renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        const expanded = expandedToolCallGroups.has(group.run.id);
        return (
          <OverviewToolCallGroupView
            arena={arenaChat}
            group={group}
            expanded={expanded}
            isLastInSequence={layoutItem.isLastInToolSequence}
            onExpandedChange={setToolCallGroupExpanded}
          >
            {expanded
              ? group.run.calls.map((call, index) => (
                  <React.Fragment key={call.id}>
                    {call.kind === "thought" ? (
                      // Outside a battle chat reasoning is grouped only while Expand thinking is
                      // off; a battle chat groups it either way, so it opens as the setting says.
                      <ThoughtSlot
                        text={call.text}
                        status={call.status}
                        isLastInSequence={index === group.run.calls.length - 1}
                        defaultExpanded={autoExpandReasoning}
                      />
                    ) : (
                      renderSingleToolCallItem(call, index === group.run.calls.length - 1, {
                        maxDetailHeight: GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT,
                        standalone: false,
                      })
                    )}
                  </React.Fragment>
                ))
              : null}
          </OverviewToolCallGroupView>
        );
      },
      [
        arenaChat,
        autoExpandReasoning,
        expandedToolCallGroups,
        renderThoughtItem,
        getToolCallGroup,
        renderSingleToolCallItem,
        setToolCallGroupExpanded,
      ],
    );

    const renderStreamItemContent = useCallback(
      (item: StreamItem, layoutItem: StreamLayoutItem) => {
        switch (item.kind) {
          case "user_message":
            return renderUserMessageItem(layoutItem, item);

          case "assistant_message":
            return renderAssistantMessageItem(layoutItem, item);

          case "thought":
            return renderToolCallItem(layoutItem, item);

          case "tool_call":
            return renderToolCallItem(layoutItem, item);

          case "turn_summary":
            return <TurnSummaryLine item={item} onExpandedChange={setTurnExpanded} />;

          case "notification":
            return <Notification level={item.level} message={item.message} />;

          case "todo_list":
            return <TodoListCard items={item.items} activity={item.activity} />;

          case "compaction":
            return (
              <CompactionMarker
                status={item.status}
                trigger={item.trigger}
                preTokens={item.preTokens}
              />
            );

          case "plugin":
            return (
              <PluginTimelineItemView agentId={agentId} item={item} serverId={resolvedServerId} />
            );

          default:
            return null;
        }
      },
      [
        agentId,
        renderUserMessageItem,
        renderAssistantMessageItem,
        renderToolCallItem,
        setTurnExpanded,
        resolvedServerId,
      ],
    );

    // A battle chat's subagent opens its transcript where it was called, inline and read the same
    // way: its prompt as a row, its groups from its own items.
    const renderTranscriptItem = useCallback(
      (layoutItem: StreamLayoutItem, groups: ToolCallGroupLookup<OverviewToolCallGroup>) => {
        const item = layoutItem.item;
        if (item.kind === "user_message") {
          return (
            <ArenaChatTaskPrompt
              itemId={item.id}
              text={item.text}
              expanded={expandedToolCallGroups.has(item.id)}
              onExpandedChange={setToolCallGroupExpanded}
            />
          );
        }
        // A work row is hosted by a call or a thought; look both up in the transcript's own groups.
        if (item.kind === "tool_call" || item.kind === "thought") {
          return renderToolCallItem(layoutItem, item, groups);
        }
        return renderStreamItemContent(item, layoutItem);
      },
      [
        expandedToolCallGroups,
        renderStreamItemContent,
        renderToolCallItem,
        setToolCallGroupExpanded,
      ],
    );
    const frameOrder = streamRenderStrategy.getFrameChildOrder();
    const renderSubagentTranscript = useCallback(
      (timeline: ArenaChatSubagentTimeline) => (
        <InlineArenaTranscript
          timeline={timeline}
          frameOrder={frameOrder}
          renderItem={renderTranscriptItem}
        />
      ),
      [frameOrder, renderTranscriptItem],
    );
    subagentTranscriptRef.current = renderSubagentTranscript;

    const bottomTurnFooterHost = streamLayout.auxiliaryTurnFooter;
    // The last turn's footer is drawn after every row, so a fork boundary in that turn goes after
    // the footer rather than between the turn's last row and its footer.
    // A battle chat's fork boundary is the rule of the turn after it (`ForkedChatBoundary`).
    const arenaRuledIds = useMemo(() => {
      if (!forkBoundaryAfterItemId || !ruledItemIds) return ruledItemIds;
      const rows = [...presentation.tail, ...presentation.head];
      const index = rows.findIndex((row) => row.id === forkBoundaryAfterItemId);
      const next = rows.slice(index + 1).find((row) => row.kind === "user_message");
      if (index < 0 || !next || !ruledItemIds.has(next.id)) return ruledItemIds;
      const ruled = new Set(ruledItemIds);
      ruled.delete(next.id);
      return ruled;
    }, [forkBoundaryAfterItemId, presentation.head, presentation.tail, ruledItemIds]);
    const forkBoundaryAfterFooter = useMemo(() => {
      if (!forkBoundaryAfterItemId || !bottomTurnFooterHost) return false;
      const rows = [...presentation.tail, ...presentation.head];
      const index = rows.findIndex((row) => row.id === forkBoundaryAfterItemId);
      return index >= 0 && !rows.slice(index + 1).some((row) => row.kind === "user_message");
    }, [bottomTurnFooterHost, forkBoundaryAfterItemId, presentation.head, presentation.tail]);

    // A summary anchored to an item that a work row holds draws after that row.
    const rowAfterItems = useMemo(
      () =>
        afterItemsByRow(
          afterItems,
          [presentation.tail, presentation.head],
          presentation.groupsByHostId,
        ),
      [afterItems, presentation.groupsByHostId, presentation.head, presentation.tail],
    );

    const renderStreamItem = useCallback<RenderStreamItem>(
      (item, layoutItem) => {
        const content = renderStreamItemContent(item, layoutItem);
        const streamItem = renderStreamItemWithTurnFooter({
          content,
          layoutItem,
          turnIndent: getTurnIndent(layoutItem),
          strategy: streamRenderStrategy,
          supportsTimelineCursor: supportsAgentForkContextCursor,
          onForkAssistantTurn: readOnly ? undefined : handleForkAssistantTurn,
        });
        const after = rowAfterItems?.get(item.id);
        const showForkBoundary = !forkBoundaryAfterFooter && forkBoundaryAfterItemId === item.id;
        if (!after && !showForkBoundary) return streamItem;
        return (
          <>
            {streamItem}
            {after ? <ArenaContentColumn fullBleed>{after}</ArenaContentColumn> : null}
            {showForkBoundary ? <ForkedChatBoundary /> : null}
          </>
        );
      },
      [
        rowAfterItems,
        forkBoundaryAfterFooter,
        forkBoundaryAfterItemId,
        getTurnIndent,
        handleForkAssistantTurn,
        readOnly,
        renderStreamItemContent,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );

    const pendingPermissionItems = useMemo(
      () => Array.from(pendingPermissions.values()).filter((perm) => perm.agentId === agentId),
      [pendingPermissions, agentId],
    );

    const pendingPermissionsNode = useMemo(
      () =>
        renderPendingPermissionsNode({
          pendingPermissions: pendingPermissionItems,
          client,
        }),
      [client, pendingPermissionItems],
    );
    const turnFooterNode = useMemo(
      () =>
        isTurnActive || bottomTurnFooterHost ? (
          <TurnFooter
            isRunning={isTurnActive}
            inFlightTurnStartedAt={baseRenderModel.turnTiming.runningStartedAt}
            host={bottomTurnFooterHost}
            strategy={streamRenderStrategy}
            supportsTimelineCursor={supportsAgentForkContextCursor}
            onForkAssistantTurn={readOnly ? undefined : handleForkAssistantTurn}
            onForkInFlightTurn={readOnly ? undefined : handleForkInFlightTurn}
          />
        ) : null,
      [
        handleForkAssistantTurn,
        handleForkInFlightTurn,
        readOnly,
        isTurnActive,
        baseRenderModel.turnTiming.runningStartedAt,
        bottomTurnFooterHost,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );
    const renderModel = useMemo<AgentStreamRenderModel>(() => {
      return {
        ...baseRenderModel,
        boundary: baseRenderModel.boundary,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: turnFooterNode,
        },
      };
    }, [baseRenderModel, pendingPermissionsNode, turnFooterNode]);

    const emptyStateStyle = useMemo(() => [stylesheet.emptyState, stylesheet.contentWrapper], []);
    const scrollToBottomOffset = resolveBottomOverlayControlOffset({
      clearance: bottomOverlayControlClearance,
      overlayHeight: bottomOverlayHeight,
    });
    const listEmptyComponent = useMemo(
      () =>
        renderListEmptyComponent({
          renderModel,
          emptyStateStyle,
          emptyText: t("agentStream.empty"),
        }),
      [renderModel, emptyStateStyle, t],
    );

    const { boundary, auxiliary } = renderModel;

    const layoutHistoryItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.history) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.history]);

    const layoutLiveHeadItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.liveHead) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.liveHead]);

    const renderHistoryRow = useCallback(
      (item: StreamItem) =>
        (arenaChat ? renderArenaStreamRow : renderStreamRow)({
          item,
          layoutItemById: layoutHistoryItemById,
          renderStreamItem,
          viewportRef,
        }),
      [arenaChat, layoutHistoryItemById, renderStreamItem],
    );

    const renderHistoryVirtualizedRow = useCallback<
      StreamSegmentRenderers["renderHistoryVirtualizedRow"]
    >((item) => renderHistoryRow(item), [renderHistoryRow]);
    const renderHistoryMountedRow = useCallback<StreamSegmentRenderers["renderHistoryMountedRow"]>(
      (item) => renderHistoryRow(item),
      [renderHistoryRow],
    );
    // useStableEvent keeps the function reference stable across flushes.
    // layoutLiveHeadItemById and renderStreamItem are read from the ref at call time,
    // so the live-head render always uses the latest layout without causing renderers
    // to be a new object on every text-chunk flush.
    const renderLiveHeadRow: StreamSegmentRenderers["renderLiveHeadRow"] = useStableEvent(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
          viewportRef,
        }),
    );
    // Arena expansions must reach the viewport as a changed renderer as well as a revision.
    // A stable live render port can otherwise retain a collapsed winner row after a vote.
    const renderArenaLiveHeadRow = useCallback<StreamSegmentRenderers["renderLiveHeadRow"]>(
      (item) =>
        renderArenaStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
          viewportRef,
        }),
      [layoutLiveHeadItemById, renderStreamItem],
    );
    const renderLiveAuxiliary = useCallback<StreamSegmentRenderers["renderLiveAuxiliary"]>(() => {
      const existingTailSpacing =
        auxiliary.turnFooter && !auxiliary.pendingPermissions ? TURN_FOOTER_BOTTOM_SPACING : 0;
      // The floating decision row covers the chat's end, so the end keeps clear of it.
      const bottomOverlayInset = resolveBottomOverlayTailInset({
        requiredTailClearance: resolveBottomOverlayTailClearance({
          trackClearance: bottomOverlayTailClearance,
          overlayHeight: bottomOverlayHeight ?? 0,
          transcriptClearance: resolveComposerTranscriptClearance(isMobile),
        }),
        existingTailSpacing,
      });
      return renderLiveAuxiliaryNode({
        liveContent,
        pendingPermissions: auxiliary.pendingPermissions,
        turnFooter: auxiliary.turnFooter,
        forkBoundary: forkBoundaryAfterFooter ? <ForkedChatBoundary /> : null,
        bottomOverlayInset,
      });
    }, [
      auxiliary.pendingPermissions,
      auxiliary.turnFooter,
      forkBoundaryAfterFooter,
      bottomOverlayHeight,
      bottomOverlayTailClearance,
      isMobile,
      liveContent,
    ]);

    const renderers = useMemo<StreamSegmentRenderers>(
      () => ({
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow: arenaChat ? renderArenaLiveHeadRow : renderLiveHeadRow,
        renderLiveAuxiliary,
      }),
      [
        arenaChat,
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderArenaLiveHeadRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      ],
    );

    const streamScrollEnabled =
      !streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion() ||
      expandedInlineToolCallIds.size === 0;
    const { nestedItemIds } = presentation.turns;
    const historyRowRevision = useMemo(
      () => ({
        contentById: {
          has: (id: string) => presentation.historyGroupUpdatesByHostId.has(id),
        },
        displayStateById: {
          // An opened lone call also marks its future group open; that row stays unrevised
          // until a group actually forms there. A battle chat's reasoning, subagent and task
          // prompt rows open through the same store without being groups, so any of them counts.
          has: (id: string) =>
            (expandedToolCallGroups.has(id) &&
              (arenaChat === true || getToolCallGroup(id) !== undefined)) ||
            nestedItemIds.has(id),
        },
        globalDisplayState: isMobile,
      }),
      [
        arenaChat,
        expandedToolCallGroups,
        getToolCallGroup,
        isMobile,
        nestedItemIds,
        presentation.historyGroupUpdatesByHostId,
      ],
    );
    // `renderLiveHeadRow` is stable, so head rows redraw only on this revision. Arena summaries
    // attach after a head item without changing it; without them here the summary never drew.
    const liveHeadRowRevision = useMemo(
      () => ({ expandedToolCallGroups, afterItems: rowAfterItems }),
      [rowAfterItems, expandedToolCallGroups],
    );

    const findItems = useMemo(
      () => [...effectiveStreamItems, ...(effectiveStreamHead ?? [])],
      [effectiveStreamItems, effectiveStreamHead],
    );
    return (
      <ChatFind
        agentId={agentId}
        serverId={resolvedServerId}
        epoch={timelineEpoch}
        history={findHistory}
        items={findItems}
        viewportRef={viewportRef}
        revealLoadedMessage={revealLoadedMessage}
        visibleMessageIds={mountedMessageIds}
      >
        <ToolCallSheetProvider>
          <AssistantSelectionCopySurface style={stylesheet.container}>
            <MessageOuterSpacingProvider disableOuterSpacing>
              <ToolCallExpansionContext.Provider value={toolCallExpansion}>
                <UserMessageExpansionContext.Provider value={userMessageExpansion}>
                  <ArenaRowLayoutProvider
                    enabled={arenaChat === true}
                    ruledIds={arenaRuledIds}
                    heads={turnHeads}
                    footerEnds={turnFooterEnds}
                    userRowIds={userRowIds}
                  >
                    {streamRenderStrategy.render({
                      readingRowReplacements: presentation.readingRowReplacements,
                      agentId,
                      segments: renderModel.segments,
                      historyRowRevision,
                      liveHeadRowRevision,
                      boundary,
                      renderers,
                      listEmptyComponent,
                      viewportRef,
                      routeBottomAnchorRequest,
                      isAuthoritativeHistoryReady,
                      isInitialHistoryLoading,
                      revealInitialHistory,
                      onNearBottomChange: nearBottom.set,
                      onNearHistoryStart: loadOlder,
                      isLoadingOlderHistory: isLoadingOlder,
                      hasOlderHistory: hasOlder,
                      olderHistoryProgressKey: progressKey,
                      scrollEnabled: streamScrollEnabled,
                      listStyle: stylesheet.list,
                      baseListContentContainerStyle: stylesheet.listContentContainer,
                      forwardListContentContainerStyle: stylesheet.forwardListContentContainer,
                      contentMaxWidth,
                      bottomOverlayHeight,
                    })}
                  </ArenaRowLayoutProvider>
                </UserMessageExpansionContext.Provider>
              </ToolCallExpansionContext.Provider>
            </MessageOuterSpacingProvider>
            <ScrollToBottomButton
              nearBottom={nearBottom}
              isTimelineDetached={isTimelineDetached}
              bottomOffset={scrollToBottomOffset}
              overlayHeight={bottomOverlayHeight}
              onPress={scrollToBottom}
            />
          </AssistantSelectionCopySurface>
        </ToolCallSheetProvider>
      </ChatFind>
    );
  },
);

function agentCapabilityFlagsEqual(
  left: AgentCapabilityFlags | undefined,
  right: AgentCapabilityFlags | undefined,
): boolean {
  return AGENT_CAPABILITY_FLAG_KEYS.every((key) => left?.[key] === right?.[key]);
}

function collectAgentProjectPlacementDiffs(
  left: AgentScreenAgent["projectPlacement"],
  right: AgentScreenAgent["projectPlacement"],
): string[] {
  const reasons: string[] = [];
  const leftCheckout = left?.checkout;
  const rightCheckout = right?.checkout;
  if (leftCheckout?.cwd !== rightCheckout?.cwd) {
    reasons.push("agent.projectPlacement.checkout.cwd");
  }
  if (leftCheckout?.isGit !== rightCheckout?.isGit) {
    reasons.push("agent.projectPlacement.checkout.isGit");
  }
  if (leftCheckout?.currentBranch !== rightCheckout?.currentBranch) {
    reasons.push("agent.projectPlacement.checkout.currentBranch");
  }
  if (left?.projectName !== right?.projectName) {
    reasons.push("agent.projectPlacement.projectName");
  }
  if (left?.projectKey !== right?.projectKey) {
    reasons.push("agent.projectPlacement.projectKey");
  }
  return reasons;
}

function collectAgentSetupDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.provider !== right.provider) reasons.push("agent.provider");
  if (left.currentModeId !== right.currentModeId) reasons.push("agent.currentModeId");
  if (left.model !== right.model) reasons.push("agent.model");
  if (left.thinkingOptionId !== right.thinkingOptionId) {
    reasons.push("agent.thinkingOptionId");
  }
  if (left.runtimeInfo?.modeId !== right.runtimeInfo?.modeId) {
    reasons.push("agent.runtimeInfo.modeId");
  }
  if (left.runtimeInfo?.model !== right.runtimeInfo?.model) {
    reasons.push("agent.runtimeInfo.model");
  }
  if (left.runtimeInfo?.thinkingOptionId !== right.runtimeInfo?.thinkingOptionId) {
    reasons.push("agent.runtimeInfo.thinkingOptionId");
  }
  if (left.options !== right.options) reasons.push("agent.options");
  if (left.controls !== right.controls) reasons.push("agent.controls");
  return reasons;
}

function collectAgentScreenAgentDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.serverId !== right.serverId) reasons.push("agent.serverId");
  if (left.id !== right.id) reasons.push("agent.id");
  if (left.title !== right.title) reasons.push("agent.title");
  if (left.workspaceId !== right.workspaceId) reasons.push("agent.workspaceId");
  if (left.status !== right.status) reasons.push("agent.status");
  if (left.cwd !== right.cwd) reasons.push("agent.cwd");
  if (!agentCapabilityFlagsEqual(left.capabilities, right.capabilities)) {
    reasons.push("agent.capabilities");
  }
  if (left.lastError !== right.lastError) reasons.push("agent.lastError");
  reasons.push(...collectAgentSetupDiffs(left, right));
  reasons.push(...collectAgentProjectPlacementDiffs(left.projectPlacement, right.projectPlacement));
  return reasons;
}

function bottomAnchorRouteRequestsEqual(
  left: BottomAnchorRouteRequest | null | undefined,
  right: BottomAnchorRouteRequest | null | undefined,
): boolean {
  return (
    left?.agentId === right?.agentId &&
    left?.reason === right?.reason &&
    left?.requestKey === right?.requestKey
  );
}

function historyPaginationPropsEqual(
  left: AgentStreamViewProps["historyPagination"],
  right: AgentStreamViewProps["historyPagination"],
): boolean {
  return (
    left?.hasOlder === right?.hasOlder &&
    left?.isLoadingOlder === right?.isLoadingOlder &&
    left?.progressKey === right?.progressKey &&
    left?.onLoadOlder === right?.onLoadOlder
  );
}

/** The props an Agent Duel chat adds to the stream: in-stream battle content and its overlay. */
function collectArenaStreamViewPropDiffs(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): string[] {
  const reasons: string[] = [];
  if (left.afterItems !== right.afterItems) reasons.push("afterItems");
  if (left.ruledItemIds !== right.ruledItemIds) reasons.push("ruledItemIds");
  if (left.turnHeads !== right.turnHeads) reasons.push("turnHeads");
  if (left.turnFooterEnds !== right.turnFooterEnds) reasons.push("turnFooterEnds");
  if (left.userRowIds !== right.userRowIds) reasons.push("userRowIds");
  if (left.forkBoundaryAfterItemId !== right.forkBoundaryAfterItemId) {
    reasons.push("forkBoundaryAfterItemId");
  }
  if (left.liveContent !== right.liveContent) reasons.push("liveContent");
  if (left.bottomOverlayHeight !== right.bottomOverlayHeight) reasons.push("bottomOverlayHeight");
  if (left.arenaChat !== right.arenaChat) reasons.push("arenaChat");
  if (left.arenaHistory !== right.arenaHistory) reasons.push("arenaHistory");
  return reasons;
}

function agentStreamViewPropsEqual(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): boolean {
  const reasons: string[] = [];
  if (left.agentId !== right.agentId) reasons.push("agentId");
  if (left.serverId !== right.serverId) reasons.push("serverId");
  reasons.push(...collectAgentScreenAgentDiffs(left.context, right.context));
  if (left.streamItems !== right.streamItems) reasons.push("streamItems");
  if (left.streamHead !== right.streamHead) reasons.push("streamHead");
  if (left.findHistory !== right.findHistory) reasons.push("findHistory");
  if (left.pendingPermissions !== right.pendingPermissions) reasons.push("pendingPermissions");
  if (left.pendingMessageSubmissions !== right.pendingMessageSubmissions) {
    reasons.push("pendingMessageSubmissions");
  }
  if (left.turnPresentation !== right.turnPresentation) reasons.push("turnPresentation");
  if (
    !bottomAnchorRouteRequestsEqual(left.routeBottomAnchorRequest, right.routeBottomAnchorRequest)
  ) {
    reasons.push("routeBottomAnchorRequest");
  }
  if (left.isAuthoritativeHistoryReady !== right.isAuthoritativeHistoryReady) {
    reasons.push("isAuthoritativeHistoryReady");
  }
  if (left.isInitialHistoryLoading !== right.isInitialHistoryLoading) {
    reasons.push("isInitialHistoryLoading");
  }
  if (left.revealInitialHistory !== right.revealInitialHistory) {
    reasons.push("revealInitialHistory");
  }
  if (left.bottomOverlayTailClearance !== right.bottomOverlayTailClearance) {
    reasons.push("bottomOverlayTailClearance");
  }
  if (left.bottomOverlayControlClearance !== right.bottomOverlayControlClearance) {
    reasons.push("bottomOverlayControlClearance");
  }
  if (left.toast !== right.toast) reasons.push("toast");
  if (left.onOpenWorkspaceFile !== right.onOpenWorkspaceFile) reasons.push("onOpenWorkspaceFile");
  reasons.push(...collectArenaStreamViewPropDiffs(left, right));
  if (left.readOnly !== right.readOnly) reasons.push("readOnly");
  if (!historyPaginationPropsEqual(left.historyPagination, right.historyPagination)) {
    reasons.push("historyPagination");
  }
  recordRenderProfileReasons(`AgentStreamView:${right.agentId}`, reasons);
  return reasons.length === 0;
}

export const AgentStreamView = memo(AgentStreamViewComponent, agentStreamViewPropsEqual);
AgentStreamView.displayName = "AgentStreamView";

/** A battle chat subagent's transcript, inline at full height in the chat's own scroll. */
function InlineArenaTranscript({
  timeline,
  frameOrder,
  renderItem,
}: {
  timeline: ArenaChatSubagentTimeline;
  frameOrder: StreamFrameChildOrder;
  renderItem: (
    layoutItem: StreamLayoutItem,
    groups: ToolCallGroupLookup<OverviewToolCallGroup>,
  ) => ReactNode;
}) {
  const rows = useMemo(() => {
    const grouped = prepareGroupedHistory({
      tail: orderArenaChat([...timeline.tail, ...timeline.head]),
      buildGroup: buildOverviewGroup,
      arena: true,
    });
    return { items: grouped.tail, groups: grouped.groupsByHostId };
  }, [timeline.head, timeline.tail]);
  return (
    <View>
      {rows.items.map((item, index) => {
        const belowItem = rows.items[index + 1] ?? null;
        // The prompt is a row here, so it takes a row's gap rather than a user message's.
        const gapBelow =
          item.kind === "user_message" && belowItem
            ? SPACING[3]
            : getArenaGapBetweenStreamItems(item, belowItem);
        const layoutItem: StreamLayoutItem = {
          item,
          aboveItem: rows.items[index - 1] ?? null,
          belowItem,
          gapBelow,
          assistantSpacing: "compactBoth",
          completedFooter: null,
          toolSequence: "none",
          isFirstInUserGroup: false,
          isLastInUserGroup: false,
          isLastInToolSequence: false,
          frameOrder,
          phase: "complete",
        };
        return (
          <InlineTranscriptRow key={item.id} gapBelow={gapBelow}>
            {renderItem(layoutItem, rows.groups)}
          </InlineTranscriptRow>
        );
      })}
    </View>
  );
}

function InlineTranscriptRow({ gapBelow, children }: { gapBelow: number; children: ReactNode }) {
  const style = useMemo(() => ({ marginBottom: gapBelow }), [gapBelow]);
  return <View style={style}>{children}</View>;
}

interface ToolCallSlotProps extends Omit<
  ComponentProps<typeof ToolCall>,
  "onInlineDetailsExpandedChange"
> {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
}

interface ThoughtSlotProps {
  text: string;
  status: Extract<StreamItem, { kind: "thought" }>["status"];
  isLastInSequence: boolean;
  defaultExpanded: boolean;
}

// Reasoning text is paced the same way assistant text is; see @/hooks/use-revealed-text.
function ThoughtSlot({ text, status, isLastInSequence, defaultExpanded }: ThoughtSlotProps) {
  const revealedText = useRevealedText(text, status === "ready" ? "complete" : "streaming");
  return (
    <ThinkingBlock
      text={revealedText}
      active={status !== "ready"}
      isLastInSequence={isLastInSequence}
      defaultExpanded={defaultExpanded}
    />
  );
}

function ToolCallSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  ...rest
}: ToolCallSlotProps) {
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onInlineDetailsExpandedChangeByItemId(itemId, expanded),
    [onInlineDetailsExpandedChangeByItemId, itemId],
  );
  return (
    <ToolCall {...rest} itemId={itemId} onInlineDetailsExpandedChange={handleExpandedChange} />
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedCheckIcon = withUnistyles(Check);
const ThemedXIcon = withUnistyles(X);

const primaryColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const mutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const pressableStyle = ({
  pressed,
  hovered = false,
}: PressableStateCallbackType & { hovered?: boolean }) => [
  permissionStyles.optionButton,
  hovered ? permissionStyles.optionButtonHovered : null,
  pressed ? permissionStyles.optionButtonPressed : null,
];

interface PermissionActionButtonProps {
  action: AgentPermissionAction;
  isRespondingAction: boolean;
  isResponding: boolean;
  isPrimary: boolean;
  Icon: typeof ThemedCheckIcon;
  testID: string;
  onPress: (action: AgentPermissionAction) => void;
}

function PermissionActionButton({
  action,
  isRespondingAction,
  isResponding,
  isPrimary,
  Icon,
  testID,
  onPress,
}: PermissionActionButtonProps) {
  const handlePress = useCallback(() => onPress(action), [onPress, action]);
  const optionTextStyle = isPrimary
    ? [permissionStyles.optionText, permissionStyles.optionTextPrimary]
    : permissionStyles.optionText;
  const colorMapping = isPrimary ? primaryColorMapping : mutedColorMapping;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      style={pressableStyle}
      onPress={handlePress}
      disabled={isResponding}
    >
      {isRespondingAction ? (
        <ThemedLoadingSpinner size="small" uniProps={colorMapping} />
      ) : (
        <View style={permissionStyles.optionContent}>
          <Icon size={14} uniProps={colorMapping} />
          <Text style={optionTextStyle}>{action.label}</Text>
        </View>
      )}
    </Pressable>
  );
}

function PermissionRequestCard({
  permission,
  client,
}: {
  permission: PendingPermission;
  client: DaemonClient | null;
}) {
  const { t } = useTranslation();
  const isMobile = useIsCompactFormFactor();

  const { request } = permission;
  const isPlanRequest = request.kind === "plan";
  const title = isPlanRequest
    ? t("agentStream.permission.plan")
    : (request.title ?? request.name ?? t("agentStream.permission.required"));
  const description = request.description ?? "";
  const resolvedToolCallDetail = useMemo(
    () =>
      request.detail ?? {
        type: "unknown" as const,
        input: request.input ?? null,
        output: null,
      },
    [request.detail, request.input],
  );
  const resolvedActions = useMemo((): AgentPermissionAction[] => {
    if (request.kind === "question") {
      return [];
    }
    if (Array.isArray(request.actions) && request.actions.length > 0) {
      return request.actions;
    }
    return [
      {
        id: "reject",
        label: t("agentStream.permission.deny"),
        behavior: "deny",
        variant: "danger",
        intent: "dismiss",
      },
      {
        id: "accept",
        label: isPlanRequest
          ? t("agentStream.permission.implement")
          : t("agentStream.permission.accept"),
        behavior: "allow",
        variant: "primary",
      },
    ];
  }, [isPlanRequest, request, t]);

  const planMarkdown = useMemo(() => {
    if (!request) {
      return undefined;
    }
    const planFromMetadata =
      typeof request.metadata?.planText === "string" ? request.metadata.planText : undefined;
    if (planFromMetadata) {
      return planFromMetadata;
    }
    const candidate = request.input?.["plan"];
    if (typeof candidate === "string") {
      return candidate;
    }
    return undefined;
  }, [request]);

  const permissionMutation = useMutation(
    permissionResponseOptions(client, t("common.errors.daemonClientUnavailable")),
  );
  const {
    reset: resetPermissionMutation,
    mutateAsync: respondToPermission,
    isPending: isResponding,
  } = permissionMutation;
  const respondingActionId = pendingPermissionAction(permissionMutation);

  useEffect(() => {
    resetPermissionMutation();
  }, [permission.request.id, resetPermissionMutation]);
  const handleResponse = useCallback(
    (response: AgentPermissionResponse) => {
      respondToPermission({
        agentId: permission.agentId,
        requestId: permission.request.id,
        response,
      }).catch((error) => {
        console.error("[PermissionRequestCard] Failed to respond to permission:", error);
      });
    },
    [permission.agentId, permission.request.id, respondToPermission],
  );
  const handleActionPress = useCallback(
    (action: AgentPermissionAction) => {
      if (action.behavior === "allow") {
        handleResponse({
          behavior: "allow",
          selectedActionId: action.id,
        });
        return;
      }
      handleResponse({
        behavior: "deny",
        selectedActionId: action.id,
        message: "Denied by user",
      });
    },
    [handleResponse],
  );

  const optionsContainerStyle = useMemo(
    () => [
      permissionStyles.optionsContainer,
      !isMobile && permissionStyles.optionsContainerDesktop,
    ],
    [isMobile],
  );

  if (request.kind === "question") {
    const responseFailed =
      permissionMutation.isError &&
      permissionMutation.variables?.agentId === permission.agentId &&
      permissionMutation.variables?.requestId === permission.request.id;
    const responseError = responseFailed ? t("message.question.responseFailed") : null;
    return (
      <QuestionFormCard
        permission={permission}
        onRespond={handleResponse}
        isResponding={isResponding}
        responseError={responseError}
      />
    );
  }

  const footer = (
    <>
      <Text testID="permission-request-question" style={permissionStyles.question}>
        {t("agentStream.permission.question")}
      </Text>

      <View style={optionsContainerStyle}>
        {resolvedActions.map((action) => {
          const isPrimary = action.variant === "primary";
          const isRespondingAction = respondingActionId === action.id;
          const Icon = action.behavior === "allow" ? ThemedCheckIcon : ThemedXIcon;
          let testID: string;
          if (action.behavior === "deny") testID = "permission-request-deny";
          else if (action.id === "accept" || action.id === "implement")
            testID = "permission-request-accept";
          else testID = `permission-request-action-${action.id}`;

          return (
            <PermissionActionButton
              key={action.id}
              action={action}
              isRespondingAction={isRespondingAction}
              isResponding={isResponding}
              isPrimary={isPrimary}
              Icon={Icon}
              testID={testID}
              onPress={handleActionPress}
            />
          );
        })}
      </View>
    </>
  );

  if (isPlanRequest && planMarkdown) {
    return (
      <PlanCard
        title={title}
        description={description}
        text={planMarkdown}
        outcome="pending"
        footer={footer}
        testID="permission-plan-card"
        disableOuterSpacing
      />
    );
  }

  return (
    <View style={permissionStyles.container}>
      <Text style={permissionStyles.title}>{title}</Text>

      {description ? <Text style={permissionStyles.description}>{description}</Text> : null}

      {planMarkdown ? (
        <PlanCard
          title={t("agentStream.permission.proposedPlan")}
          text={planMarkdown}
          testID="permission-plan-card"
          disableOuterSpacing
        />
      ) : null}

      {!isPlanRequest ? (
        <ToolCallDetailsContent detail={resolvedToolCallDetail} maxHeight={200} />
      ) : null}

      {footer}
    </View>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  contentWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  listContentContainer: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
  },
  forwardListContentContainer: {
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  list: {
    flex: 1,
  },
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  forkedChatBoundary: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[4],
  },
  forkedChatBoundaryLine: {
    flex: 1,
    height: 1,
    backgroundColor: theme.colors.border,
  },
  // A battle chat's boundary is its next turn's rule (`ArenaRow` `ruled`): the line sits where that
  // rule would, the label centred on it, and the prompt starts the rule's gap below the line.
  forkedArenaBoundaryRow: {
    marginTop: theme.spacing[1] - FORK_BOUNDARY_LABEL_HEIGHT / 2,
    paddingBottom: theme.spacing[8] - FORK_BOUNDARY_LABEL_HEIGHT / 2,
  },
  forkedArenaBoundary: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    height: FORK_BOUNDARY_LABEL_HEIGHT,
  },
  forkedArenaBoundaryText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    lineHeight: FORK_BOUNDARY_LABEL_HEIGHT,
  },
  forkedChatBoundaryText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[12],
  },
  permissionsContainer: {
    gap: theme.spacing[2],
  },
  listHeaderContent: {
    gap: theme.spacing[3],
  },
  syncingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
  },
  syncingIndicatorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  scrollToBottomContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  scrollToBottomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
  },
  scrollToBottomButtonCompact: {
    width: theme.spacing[8],
    height: theme.spacing[8],
    borderRadius: theme.borderRadius.full,
  },
  scrollToBottomIcon: {
    color: theme.colors.foreground,
  },
}));

const permissionStyles = StyleSheet.create((theme) => ({
  container: {
    marginVertical: theme.spacing[3],
    padding: theme.spacing[3],
    borderRadius: theme.spacing[2],
    borderWidth: 1,
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
  },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: 22,
    color: theme.colors.foreground,
  },
  description: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
  },
  question: {
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
    marginBottom: theme.spacing[1],
    color: theme.colors.foregroundMuted,
  },
  optionsContainer: {
    gap: theme.spacing[2],
  },
  optionsContainerDesktop: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-start",
    alignItems: "center",
    width: "100%",
  },
  optionButton: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    borderWidth: theme.borderWidth[1],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.borderAccent,
  },
  optionButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  optionButtonPressed: {
    opacity: 0.9,
  },
  optionContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  optionText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  optionTextPrimary: {
    color: theme.colors.foreground,
  },
}));

interface StreamItemWrapperProps {
  itemId: string;
  gapBelow: number;
  turnIndent: TurnIndent;
  children: ReactNode;
}

function StreamItemWrapper({ itemId, gapBelow, turnIndent, children }: StreamItemWrapperProps) {
  const arenaLayout = useArenaRowLayout();
  const wrapperStyle = useMemo(
    () => [
      stylesheet.streamItemWrapper,
      { marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow },
    ],
    [gapBelow, turnIndent],
  );
  const arenaRowStyle = useMemo(
    () => ({
      marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow,
    }),
    [gapBelow, turnIndent],
  );
  const gapStyle = useMemo(() => ({ paddingBottom: gapBelow }), [gapBelow]);
  if (arenaLayout) {
    return (
      <ArenaRow
        prompt={arenaLayout.userRowIds?.has(itemId) === true}
        ruled={arenaLayout.ruledIds?.has(itemId) === true}
        answer={arenaLayout.userRowIds?.has(itemId) === false}
        head={arenaLayout.heads?.get(itemId)}
        style={arenaRowStyle}
      >
        <TurnIndentContent turnIndent={turnIndent} gapStyle={gapStyle}>
          {children}
        </TurnIndentContent>
      </ArenaRow>
    );
  }
  return (
    <View style={wrapperStyle}>
      <TurnIndentContent turnIndent={turnIndent} gapStyle={gapStyle}>
        {children}
      </TurnIndentContent>
    </View>
  );
}

/** A row's content beside its turn's rail, if it sits in an opened turn. */
function TurnIndentContent({
  turnIndent,
  gapStyle,
  children,
}: {
  turnIndent: TurnIndent;
  gapStyle: { paddingBottom: number };
  children: ReactNode;
}) {
  switch (turnIndent) {
    case "none":
    case "openedHost":
      return (
        <>
          {children}
          {turnIndent === "openedHost" ? <IndentRail style={gapStyle} /> : null}
        </>
      );
    case "nested":
      return <IndentRail style={gapStyle}>{children}</IndentRail>;
    case "lastNested":
      return <IndentRail>{children}</IndentRail>;
  }
}
