import { BlockedPublishingNote } from "./blocked-publishing-note";
import { i18n } from "@/i18n/i18next";
import { useTranslation } from "react-i18next";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { Brain, Check, CircleStop, FileText, Layers2, Users } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import {
  EXPANDABLE_BADGE_DETAIL_INSET,
  ExpandableBadge,
  ToolCall,
  UserMessage,
} from "@/components/message";
import { QuestionFormCard } from "@/components/question-form-card";
import { WaitingCard, WaitingThread } from "./waiting-card";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { ArenaAssistantMessage } from "./assistant-message";
import { arenaReplyFiles, type ArenaReplyFiles } from "./reply-files";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";
import { isWeb } from "@/constants/platform";
import { useHoldStreamPosition } from "@/agent-stream/hold-position";
import { arenaThreadMessages } from "./run-thread-selection";
import { useHiddenThreadRows, useThreadRowExpanded } from "./thread-window";
import { ToolCallExpansionContext } from "@/tool-calls/expansion-context";
import { createToolCallExpansion } from "@/tool-calls/expansion";
import {
  arenaPendingQuestions,
  arenaQuestionResult,
  isArenaQuestionPart,
  type ArenaPendingQuestion,
} from "./question";
import { ArenaQuestionResultView } from "./question-result";
import {
  ArenaPermissionCard,
  arenaPendingPermissions,
  type ArenaPendingPermission,
  type ArenaPermissionReply,
} from "./permission";
import {
  arenaToolCallDisplayCwd,
  deriveArenaToolCallDetail,
  normalizeArenaToolCallStatus,
} from "./tool-call-detail";
import { arenaRunErrorToShow, stoppedByEarlyPickNote } from "./battle-result";
import { arenaRunTasks, arenaTodoWriteTasks } from "./task-progress";
import { ArenaTaskProgressCard } from "./task-progress-card";
import { arenaUserMessageContent } from "./prompt-images";
import { ArenaMessageAnchor, useArenaPauseFollow } from "./run-turns";
import { arenaMessageAttachmentPills } from "./prompt-attachment-pills";
import { arenaQueuedSteering, arenaToolOutput } from "./steering";
import { ArenaPartSourceContext, arenaToolPartPreviewed, useFullToolPart } from "./full-tool-part";
import { arenaSubagentRunState, projectArenaSessions, type ArenaSessionThread } from "./subagents";
import {
  arenaPartIsWork,
  arenaRunIsAwaitingResponse,
  arenaRunIsResponding,
  arenaWorkSummaryLabel,
  presentArenaWork,
  projectArenaActivityRows,
  projectArenaActivitySegments,
  summarizeArenaWork,
  type ArenaActivityPart,
  type ArenaActivityRow,
  type ArenaActivitySegment,
  type ArenaWorkPresentation,
} from "./work-summary";

type UnknownRecord = Record<string, unknown>;

/**
 * A work row's icon, as the regular chat draws the same rows: the tool's own icon for one tool,
 * the stack for a group of tools, the brain for thinking.
 */
const MERGE_PATHS_SHOWN = 3;

/** The first few paths of a list that can hold a whole tree, and how many follow. */
function fewPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, MERGE_PATHS_SHOWN).join(", ");
  const rest = paths.length - MERGE_PATHS_SHOWN;
  return rest > 0 ? `${shown} (+${rest})` : shown;
}

function arenaWorkIcon(presentation: ArenaWorkPresentation) {
  if (presentation.kind === "tool") {
    return resolveToolCallIcon(presentation.toolName, presentation.detail);
  }
  return presentation.kind === "reasoning" ? Brain : Layers2;
}

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function stringField(value: unknown, key: string): string | null {
  const record = asRecord(value);
  return typeof record?.[key] === "string" ? record[key] : null;
}

function numberField(value: unknown, key: string): number | null {
  const record = asRecord(value);
  return typeof record?.[key] === "number" ? record[key] : null;
}

function stringifyBounded(value: unknown, maxLength = 8_000): string {
  if (typeof value === "string") return value.slice(0, maxLength);
  try {
    return JSON.stringify(value, null, 2).slice(0, maxLength);
  } catch {
    return String(value).slice(0, maxLength);
  }
}

function ArenaToolPart({
  part: shown,
  cwd,
  runId,
  pending,
}: {
  part: UnknownRecord;
  cwd?: string;
  runId?: string;
  pending: boolean;
}) {
  const { part, onOpenedChange } = useFullToolPart(shown, runId);
  const state = asRecord(part.state);
  const tool = typeof part.tool === "string" ? part.tool : "tool";
  const input = state?.input;
  const output = arenaToolOutput(state);
  const error = state?.error;
  // A call the run left unfinished settles once the run is over, rather than working forever.
  const status = useMemo(() => {
    const normalized = normalizeArenaToolCallStatus(state?.status, error, output);
    return !pending && normalized === "running" ? "canceled" : normalized;
  }, [error, output, pending, state?.status]);
  const detail = useMemo(
    () => deriveArenaToolCallDetail(tool, input, output, cwd),
    [tool, input, output, cwd],
  );
  const itemId = `${runId ?? "run"}:${stringField(part, "callID") ?? stringField(part, "id") ?? tool}`;
  return (
    <ToolCallExpansionBoundary>
      <ToolCall
        itemId={itemId}
        toolName={tool}
        args={input}
        result={output}
        error={error}
        status={status}
        detail={detail}
        cwd={arenaToolCallDisplayCwd(detail, cwd)}
        disableOuterSpacing
        compactLabel
        flushRow
        // A narrow window opens a call in a sheet that keeps the detail it opened with, so a shortened
        // call expands in place, where it loads whole.
        forceInline={arenaToolPartPreviewed(shown)}
        onInlineDetailsExpandedChange={arenaToolPartPreviewed(shown) ? onOpenedChange : undefined}
      />
    </ToolCallExpansionBoundary>
  );
}

// Upstream keeps a tool call's open state in the chat's ToolCallExpansionContext. A battle pane
// inside the chat uses the chat's; one rendered on its own (a draft battle, a test) gets its own.
function ToolCallExpansionBoundary({ children }: { children: ReactNode }) {
  const inherited = useContext(ToolCallExpansionContext);
  const [own] = useState(createToolCallExpansion);
  if (inherited) return children;
  return (
    <ToolCallExpansionContext.Provider value={own}>{children}</ToolCallExpansionContext.Provider>
  );
}

// Every packet renders each segment of the running pane again. An unchanged part keeps every prop
// (`ArenaActivityPartView`), so its row skips the render instead of drawing its text or call again.
// The memo sits on the part, not the segment: a subagent's row reads its child session from the
// run, which changes while every part of its segment stays the same.
const ArenaPart = memo(function ArenaPart({
  value,
  cwd,
  runId,
  occurrenceKey,
  pending,
  replyFiles,
  question,
  permission,
  fadesThread,
  questionResponding,
  permissionResponding,
  onQuestionResponse,
  onPermissionResponse,
}: {
  value: unknown;
  cwd?: string;
  runId?: string;
  occurrenceKey: string;
  pending: boolean;
  replyFiles: ArenaReplyFiles;
  question?: ArenaPendingQuestion;
  permission?: ArenaPendingPermission;
  /** The thread before this part fades while it waits; the first waiting part does it for all. */
  fadesThread: boolean;
  questionResponding: boolean;
  permissionResponding: boolean;
  onQuestionResponse?: (question: ArenaPendingQuestion, response: AgentPermissionResponse) => void;
  onPermissionResponse?: (
    permission: ArenaPendingPermission,
    response: ArenaPermissionReply,
  ) => void;
}) {
  const handleQuestionResponse = useCallback(
    (response: AgentPermissionResponse) => {
      if (question && onQuestionResponse) onQuestionResponse(question, response);
    },
    [onQuestionResponse, question],
  );
  const part = asRecord(value);
  if (!part) return null;
  const type = typeof part.type === "string" ? part.type : "unknown";
  const text = typeof part.text === "string" ? part.text : "";
  if (type === "text" && text) {
    return (
      <ArenaAssistantMessage
        text={text}
        files={replyFiles}
        occurrenceKey={occurrenceKey}
        pending={pending}
      />
    );
  }
  if (type === "tool" && question && onQuestionResponse) {
    return (
      <WaitingCard fadesThread={fadesThread}>
        <QuestionFormCard
          permission={question.permission}
          isResponding={questionResponding}
          responseError={null}
          onRespond={handleQuestionResponse}
          framed={false}
        />
      </WaitingCard>
    );
  }
  if (type === "tool" && permission && onPermissionResponse) {
    return (
      <ArenaPermissionCard
        permission={permission}
        fadesThread={fadesThread}
        responding={permissionResponding}
        onRespond={onPermissionResponse}
      />
    );
  }
  if (type === "tool") {
    const questionResult = arenaQuestionResult(part);
    if (questionResult) return <ArenaQuestionResultView result={questionResult} />;
    const tasks = arenaTodoWriteTasks(part);
    if (tasks !== null) return <ArenaTaskProgressCard tasks={tasks} state="snapshot" />;
    return <ArenaToolPart part={part} cwd={cwd} runId={runId} pending={pending} />;
  }
  return null;
});

function messageRole(message: unknown): string | null {
  return stringField(message, "role");
}

function messageId(message: unknown): string | null {
  return stringField(message, "id");
}

function fallbackMessageId(runId: string, message: unknown): string {
  return `${runId}:${messageRole(message) ?? "unknown"}:${stringifyBounded(message, 512)}`;
}

function messageCreatedAt(message: unknown): number | null {
  return numberField(asRecord(message)?.time, "created");
}

// OpenCode starts a new assistant message every time the model resumes after a
// tool result comes back. Group consecutive assistant messages so the thread
// does not repeat its assistant framing for an implementation sequence that
// spans several transport messages.
type RenderGroup =
  | { kind: "user"; message: unknown }
  | CompactionGroup
  | { kind: "assistant"; key: string; messageIds: string[] };

interface CompactionGroup {
  kind: "compaction";
  key: string;
  summary?: UnknownRecord;
}

function isCompactionSummary(message: unknown): boolean {
  const info = asRecord(message);
  return info?.summary === true || info?.agent === "compaction" || info?.mode === "compaction";
}

function compactionPresentation(group: CompactionGroup, runState: ArenaRun["runState"]) {
  if (group.summary?.error)
    return { label: i18n.t("arena.compactionFailed"), active: false, failed: true };
  if (numberField(group.summary?.time, "completed") !== null) {
    return { label: i18n.t("arena.compacted"), active: false, failed: false };
  }
  if (runState !== "pending") {
    return { label: i18n.t("arena.compactionInterrupted"), active: false, failed: false };
  }
  return { label: i18n.t("arena.compacting"), active: true, failed: false };
}

function buildRenderGroups(run: Pick<ArenaRun, "messages" | "parts" | "id">): RenderGroup[] {
  const groups: RenderGroup[] = [];
  const compactions = new Map<string, CompactionGroup>();
  for (const message of run.messages ?? []) {
    const id = messageId(message) ?? fallbackMessageId(run.id, message);
    if (isCompactionSummary(message)) {
      const parentID = stringField(message, "parentID");
      const group = parentID ? compactions.get(parentID) : undefined;
      if (group) group.summary = asRecord(message) ?? undefined;
      continue;
    }
    if (messageRole(message) === "user") {
      const shown = userMessageShows(id, run.parts?.[id] ?? []);
      if (shown === "compaction") {
        const group: CompactionGroup = { kind: "compaction", key: id };
        compactions.set(id, group);
        groups.push(group);
      } else if (shown === "user") {
        groups.push({ kind: "user", message });
      }
      continue;
    }
    const last = groups.at(-1);
    if (last?.kind === "assistant") {
      last.messageIds.push(id);
    } else {
      groups.push({ kind: "assistant", key: id, messageIds: [id] });
    }
  }
  return groups;
}

/** How a user message shows in the thread: as a compaction, as itself, or not at all. */
function userMessageShows(id: string, parts: readonly unknown[]): "compaction" | "user" | null {
  if (parts.some((part) => stringField(part, "type") === "compaction")) return "compaction";
  const content = arenaUserMessageContent(id, parts);
  if (!content.text && content.images.length === 0 && content.attachments.length === 0) {
    return null;
  }
  return "user";
}

/**
 * The compaction a thread ends on, as `buildRenderGroups` groups it. A subagent's row shows it,
 * and every packet draws that row again, so this reads back from the end of the transcript.
 */
function trailingCompaction(
  run: Pick<ArenaRun, "messages" | "parts" | "id">,
): CompactionGroup | undefined {
  const messages = run.messages ?? [];
  // A compaction keeps the last summary written for it: the first one met from the end.
  const summaries = new Map<string, UnknownRecord>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isCompactionSummary(message)) {
      const parentID = stringField(message, "parentID");
      const summary = asRecord(message);
      if (parentID && summary && !summaries.has(parentID)) summaries.set(parentID, summary);
      continue;
    }
    if (messageRole(message) !== "user") return undefined;
    const id = messageId(message) ?? fallbackMessageId(run.id, message);
    const shown = userMessageShows(id, run.parts?.[id] ?? []);
    if (shown === "compaction") return { kind: "compaction", key: id, summary: summaries.get(id) };
    if (shown === "user") return undefined;
  }
  return undefined;
}

interface AssistantPartsContext {
  run: ArenaRun;
  replyFiles: ArenaReplyFiles;
  subagents: Map<unknown, ArenaSessionThread>;
  sessionPath: string[];
  pendingQuestions: ArenaPendingQuestion[];
  pendingPermissions: ArenaPendingPermission[];
  /** The first part waiting on an answer; undefined while none waits. */
  firstWaitingPart: unknown;
  respondingQuestionId: string | null;
  respondingPermissionId: string | null;
  onQuestionResponse?: (question: ArenaPendingQuestion, response: AgentPermissionResponse) => void;
  onPermissionResponse?: (
    permission: ArenaPendingPermission,
    response: ArenaPermissionReply,
  ) => void;
}

function pendingQuestionForPart(
  part: unknown,
  pendingQuestions: readonly ArenaPendingQuestion[],
): ArenaPendingQuestion | undefined {
  const record = asRecord(part);
  const state = asRecord(record?.state);
  const isActiveQuestion =
    record?.type === "tool" &&
    record.tool === "question" &&
    (state?.status === "running" || state?.status === "pending");
  if (!isActiveQuestion) return undefined;

  const callId = stringField(record, "callID");
  return pendingQuestions.find(
    (candidate) =>
      candidate.toolCallId === callId || (pendingQuestions.length === 1 && !candidate.toolCallId),
  );
}

function pendingPermissionForPart(
  part: unknown,
  pendingPermissions: readonly ArenaPendingPermission[],
): ArenaPendingPermission | undefined {
  const record = asRecord(part);
  if (record?.type !== "tool") return undefined;

  const callId = stringField(record, "callID");
  return pendingPermissions.find(
    (candidate) =>
      candidate.toolCallId === callId || (pendingPermissions.length === 1 && !candidate.toolCallId),
  );
}

function arenaPartShouldFold(part: unknown, context: AssistantPartsContext): boolean {
  if (!arenaPartIsWork(part)) return false;
  if (pendingQuestionForPart(part, context.pendingQuestions)) return false;
  if (pendingPermissionForPart(part, context.pendingPermissions)) return false;
  return true;
}

function ArenaActivityPartView({
  entry,
  context,
}: {
  entry: ArenaActivityPart;
  context: AssistantPartsContext;
}) {
  const {
    pendingQuestions,
    pendingPermissions,
    respondingQuestionId,
    respondingPermissionId,
    onQuestionResponse,
    onPermissionResponse,
  } = context;
  const question = pendingQuestionForPart(entry.part, pendingQuestions);
  const permission = pendingPermissionForPart(entry.part, pendingPermissions);
  const subagent = context.subagents.get(entry.part);
  if (subagent && !context.sessionPath.includes(subagent.id) && !question && !permission) {
    return <ArenaSubagent session={subagent} context={context} />;
  }
  return (
    <ArenaPart
      value={entry.part}
      cwd={context.run.worktree}
      runId={context.run.id}
      occurrenceKey={`${context.run.id}:${activityPartKey(entry)}`}
      pending={context.run.runState === "pending"}
      replyFiles={context.replyFiles}
      question={question}
      permission={permission}
      fadesThread={entry.part === context.firstWaitingPart}
      questionResponding={question?.id === respondingQuestionId}
      permissionResponding={permission?.id === respondingPermissionId}
      // The pane binds these handlers to its run, so each packet brings new ones. Only the part
      // waiting on an answer takes them; every other part keeps its props and skips the render.
      onQuestionResponse={question ? onQuestionResponse : undefined}
      onPermissionResponse={permission ? onPermissionResponse : undefined}
    />
  );
}

function activityPartKey(entry: ArenaActivityPart): string {
  return `${entry.messageId}:${entry.partIndex}`;
}

/** Whether one of these parts, or a subagent one started, is waiting on an answer. */
function partsNeedInput(
  parts: readonly ArenaActivityPart[],
  context: AssistantPartsContext,
): boolean {
  return parts.some(({ part }) => {
    if (pendingQuestionForPart(part, context.pendingQuestions)) return true;
    if (pendingPermissionForPart(part, context.pendingPermissions)) return true;
    const child = context.subagents.get(part);
    return child ? sessionNeedsInput(child, context) : false;
  });
}

function rowNeedsInput(row: ArenaActivityRow, context: AssistantPartsContext): boolean {
  const segments = row.kind === "earlier" ? row.segments : [row.segment];
  return segments.some((segment) =>
    partsNeedInput(
      segment.content ? [segment.content, ...segment.trailing] : segment.trailing,
      context,
    ),
  );
}

function sessionNeedsInput(session: ArenaSessionThread, context: AssistantPartsContext): boolean {
  // Every packet draws each subagent's row again. With nothing waiting on an answer, no part of
  // its transcript can be, so the walk is skipped.
  if (context.pendingQuestions.length === 0 && context.pendingPermissions.length === 0) {
    return false;
  }
  const visited = new Set<string>();
  function needsInput(current: ArenaSessionThread): boolean {
    if (visited.has(current.id)) return false;
    visited.add(current.id);
    return current.messages.some((message) => {
      const id = messageId(message);
      const parts = id ? (context.run.parts?.[id] ?? []) : [];
      return parts.some((part) => {
        if (pendingQuestionForPart(part, context.pendingQuestions)) return true;
        if (pendingPermissionForPart(part, context.pendingPermissions)) return true;
        const child = context.subagents.get(part);
        return child ? needsInput(child) : false;
      });
    });
  }
  return needsInput(session);
}

/**
 * A session's last work part. A subagent's row shows only its latest work, and every packet draws
 * that row again, so this reads back from the end of the transcript.
 */
function latestSessionWork(messages: readonly unknown[], parts: ArenaRun["parts"]): unknown {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (messageRole(message) !== "assistant" || isCompactionSummary(message)) continue;
    const id = messageId(message);
    const work = id ? parts?.[id]?.findLast(arenaPartIsWork) : undefined;
    if (work !== undefined) return work;
  }
  return undefined;
}

const NO_DETAILS = () => null;

/**
 * A row's details close over the run, so they are a new function on every packet. The badge is
 * memoized and draws them only while open, so a closed row hands it one that never changes and
 * skips the render when its label is the same.
 */
function openDetails(expanded: boolean, renderDetails: () => ReactNode): () => ReactNode {
  return expanded ? renderDetails : NO_DETAILS;
}

function ArenaActivitySegmentView({
  segment,
  context,
  isLatest,
  awaitingResponse,
}: {
  segment: ArenaActivitySegment;
  context: AssistantPartsContext;
  isLatest: boolean;
  awaitingResponse: boolean;
}) {
  useTranslation();
  const [expanded, toggle] = useThreadRowExpanded(segment.key);
  const workEntries = segment.trailing.filter((entry) => arenaPartShouldFold(entry.part, context));
  const visibleEntries = segment.trailing.filter(
    (entry) => !arenaPartShouldFold(entry.part, context),
  );
  const presentation = presentArenaWork({
    parts: workEntries.map((entry) => entry.part),
    runState: context.run.runState,
    isLatest,
    awaitingResponse,
    cwd: context.run.worktree,
  });
  const detailEntries = workEntries.filter((entry) => stringField(entry.part, "type") === "tool");
  const hasWork = workEntries.length > 0;
  const hasDetails = detailEntries.length > 0;
  // One tool is drawn as itself, opening onto its own output, not as a group that holds it. A
  // subagent keeps its folded row: drawn as itself it would open its whole transcript in place.
  const onlyTool = detailEntries.length === 1 ? detailEntries[0] : undefined;
  const singleTool =
    presentation.kind === "tool" && onlyTool && !context.subagents.has(onlyTool.part)
      ? onlyTool
      : undefined;
  const renderDetails = useCallback(
    () => (
      <View style={styles.workDetails}>
        {detailEntries.map((entry) => (
          <ArenaActivityPartView key={activityPartKey(entry)} entry={entry} context={context} />
        ))}
      </View>
    ),
    [context, detailEntries],
  );
  return (
    <View style={styles.activitySegment}>
      {segment.content ? <ArenaActivityPartView entry={segment.content} context={context} /> : null}
      {singleTool ? <ArenaActivityPartView entry={singleTool} context={context} /> : null}
      {!singleTool && (hasWork || awaitingResponse) ? (
        <ExpandableBadge
          testID="arena-activity-group"
          label={presentation.label}
          secondaryLabel={presentation.kind === "tool" ? presentation.secondaryLabel : undefined}
          icon={arenaWorkIcon(presentation)}
          isLoading={presentation.active}
          isError={presentation.kind === "tool" && presentation.failed}
          isExpanded={hasDetails && expanded}
          onToggle={hasDetails ? toggle : undefined}
          renderDetails={hasDetails ? openDetails(expanded, renderDetails) : undefined}
          disableOuterSpacing
          borderlessWhenExpanded
          bandWhenExpanded
          compactLabel
          flushRow
        />
      ) : null}
      {visibleEntries.map((entry) => (
        <ArenaActivityPartView key={activityPartKey(entry)} entry={entry} context={context} />
      ))}
    </View>
  );
}

function segmentStandsAlone(
  segment: ArenaActivitySegment,
  subagents: AssistantPartsContext["subagents"],
): boolean {
  if (!segment.content) return false;
  return isArenaQuestionPart(segment.content.part) || subagents.has(segment.content.part);
}

function ArenaEarlierActivity({
  segments,
  context,
}: {
  segments: ArenaActivitySegment[];
  context: AssistantPartsContext;
}) {
  const [expanded, setExpanded] = useState(false);
  const rowRef = useRef<View>(null);
  const pauseFollow = useArenaPauseFollow();
  const holdStreamPosition = useHoldStreamPosition();
  // A done pane is only as tall as its content, so opening the row grows the battle; the chat
  // would follow its end and carry the row up from under the pointer.
  const toggle = useCallback(() => {
    pauseFollow?.();
    const row = rowRef.current;
    if (isWeb && row instanceof HTMLElement) holdStreamPosition?.(row);
    setExpanded((current) => !current);
  }, [holdStreamPosition, pauseFollow]);
  const parts = useMemo(
    () =>
      segments.flatMap((segment) =>
        [segment.content, ...segment.trailing]
          .filter((entry) => entry !== null)
          .map((entry) => entry.part),
      ),
    [segments],
  );
  const hasWork = parts.some(arenaPartIsWork);
  const label = useMemo(() => {
    if (hasWork) return arenaWorkSummaryLabel(summarizeArenaWork(parts), false);
    const updates = segments.filter((segment) => segment.content !== null).length;
    return `${updates} earlier ${updates === 1 ? "update" : "updates"}`;
  }, [hasWork, parts, segments]);
  const renderDetails = useCallback(
    () => (
      <View style={styles.historyDetails}>
        {segments.map((segment) => (
          <ArenaActivitySegmentView
            key={segment.key}
            segment={segment}
            context={context}
            isLatest={false}
            awaitingResponse={false}
          />
        ))}
      </View>
    ),
    [context, segments],
  );
  return (
    <View ref={rowRef} collapsable={false}>
      <ExpandableBadge
        testID="arena-earlier-activity"
        label={label}
        icon={Layers2}
        isExpanded={expanded}
        onToggle={toggle}
        renderDetails={openDetails(expanded, renderDetails)}
        disableOuterSpacing
        borderlessWhenExpanded
        bandWhenExpanded
        compactLabel
        flushRow
      />
    </View>
  );
}

interface ActivityGroupRows {
  rows: ArenaActivityRow[];
  /** The segment the run is working on: the last one of a thread's last group. */
  latest: ArenaActivitySegment | undefined;
  awaitingResponse: boolean;
}

function activityGroupRows(
  messageIds: string[],
  context: Pick<AssistantPartsContext, "run" | "subagents">,
  isLatest: boolean,
): ActivityGroupRows {
  const { run, subagents } = context;
  const segments = projectArenaActivitySegments(
    messageIds,
    run.parts ?? {},
    (part) => subagents.has(part),
    // A group a later message followed is settled, as is every group once the run stops.
    { settled: !isLatest || run.runState !== "pending" },
  );
  const awaitingResponse = isLatest && arenaRunIsAwaitingResponse(run);
  const visible =
    segments.length === 0 && awaitingResponse
      ? [{ key: `${messageIds[0]}:activity`, content: null, trailing: [] }]
      : segments;
  return {
    rows: projectArenaActivityRows(
      visible,
      run.runState,
      (segment) => segmentStandsAlone(segment, subagents),
      { superseded: !isLatest },
    ),
    latest: isLatest ? visible.at(-1) : undefined,
    awaitingResponse,
  };
}

function ArenaActivityGroup({
  group,
  hidden,
  context,
}: {
  group: ActivityGroupRows;
  /** How many of the group's first rows the thread leaves out. */
  hidden: number;
  context: AssistantPartsContext;
}) {
  return group.rows
    .slice(hidden)
    .map((row) =>
      row.kind === "earlier" ? (
        <ArenaEarlierActivity key={row.key} segments={row.segments} context={context} />
      ) : (
        <ArenaActivitySegmentView
          key={row.key}
          segment={row.segment}
          context={context}
          isLatest={row.segment === group.latest}
          awaitingResponse={group.awaitingResponse && row.segment === group.latest}
        />
      ),
    );
}

function ArenaSubagent({
  session,
  context,
}: {
  session: ArenaSessionThread;
  context: AssistantPartsContext;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const childContext = useMemo(
    () => ({
      ...context,
      sessionPath: [...context.sessionPath, session.id],
      run: {
        ...context.run,
        sessionID: session.id,
        messages: session.messages,
        runState: arenaSubagentRunState(context.run.runState, session.task, {
          messages: session.messages,
          parts: context.run.parts,
        }),
      },
    }),
    [context, session],
  );
  const latestWork = latestSessionWork(session.messages, context.run.parts);
  const awaitingResponse = arenaRunIsAwaitingResponse(childContext.run);
  const responding = arenaRunIsResponding(childContext.run);
  const needsInput = sessionNeedsInput(session, context);
  const workPresentation = presentArenaWork({
    // Presenting the latest work reads only its last part.
    parts: latestWork === undefined ? [] : [latestWork],
    runState: childContext.run.runState,
    isLatest: true,
    awaitingResponse,
    responding,
    cwd: childContext.run.worktree,
  });
  const statusLabels = {
    pending: t("arena.workingStatus"),
    complete: t("arena.completed"),
    stopped: t("arena.stopped"),
    interrupted: t("arena.interrupted"),
    error: t("arena.failed"),
  };
  const status = statusLabels[childContext.run.runState];
  const pending = childContext.run.runState === "pending";
  const lastCompaction = trailingCompaction(childContext.run);
  const compaction = lastCompaction
    ? compactionPresentation(lastCompaction, childContext.run.runState)
    : null;
  const latest = compaction ? { kind: "reasoning" as const, ...compaction } : workPresentation;
  const hasActivity =
    pending && (latestWork !== undefined || awaitingResponse || responding || latest.active);
  const activityLabel = hasActivity ? latest.label : status;
  const showTool = hasActivity && latest.kind === "tool";
  let activityIcon = arenaWorkIcon(latest);
  if (!pending) activityIcon = childContext.run.runState === "complete" ? Check : CircleStop;
  return (
    <View testID="arena-subagent">
      <ExpandableBadge
        testID="arena-subagent-heading"
        label={t("arena.subagent", { name: session.name })}
        icon={Users}
        isExpanded={expanded || needsInput}
        onToggle={toggle}
        disableOuterSpacing
        borderlessWhenExpanded
        transparentWhenExpanded
        compactLabel
        flushRow
      />
      <View style={styles.subagentActivity} testID="arena-subagent-activity">
        <ExpandableBadge
          testID="arena-subagent-latest"
          label={activityLabel}
          secondaryLabel={showTool ? latest.secondaryLabel : undefined}
          icon={activityIcon}
          isLoading={pending && latest.active}
          isError={childContext.run.runState === "error"}
          isExpanded={false}
          disableOuterSpacing
          compactLabel
          flushRow
        />
        {expanded || needsInput ? <ArenaSessionMessages context={childContext} /> : null}
      </View>
    </View>
  );
}

/** A delegation prompt is written for the model, not by the user, so it opens on request. */
function ArenaTaskPrompt({ text }: { text: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const renderDetails = useCallback(
    () => (
      <View style={styles.workDetails}>
        <MarkdownRenderer text={text} compact subdued />
      </View>
    ),
    [text],
  );
  return (
    <ExpandableBadge
      testID="arena-subagent-prompt"
      label={t("arena.taskPrompt")}
      icon={FileText}
      isExpanded={expanded}
      onToggle={toggle}
      renderDetails={renderDetails}
      disableOuterSpacing
      borderlessWhenExpanded
      bandWhenExpanded
      compactLabel
    />
  );
}

function ArenaSessionMessages({
  context,
  leading,
}: {
  context: AssistantPartsContext;
  /** Shows above the session's first row, so it waits until that row is drawn. */
  leading?: ReactNode;
}) {
  useTranslation();
  const { run } = context;
  const isSubagent = context.sessionPath.length > 1;
  const chat = useContext(ArenaPartSourceContext);
  const imageSource = useMemo(
    () => (chat ? { serverId: chat.serverId, agentId: chat.agentId, runId: run.id } : undefined),
    [chat, run.id],
  );
  const renderGroups = useMemo(
    () => buildRenderGroups({ messages: run.messages, parts: run.parts, id: run.id }),
    [run.messages, run.parts, run.id],
  );
  const { subagents } = context;
  // The fold walks the whole exchange, and a new fold makes the folded row summarize its work
  // again, so it is worked out only when the run changes rather than on every render.
  const groupRows = useMemo(
    () =>
      renderGroups.map((group) =>
        group.kind === "assistant"
          ? activityGroupRows(group.messageIds, { run, subagents }, group === renderGroups.at(-1))
          : null,
      ),
    [renderGroups, run, subagents],
  );
  const rowCounts = groupRows.map((group) => group?.rows.length ?? 1);
  const hiddenRows = useHiddenThreadRows(
    rowCounts.reduce((sum, count) => sum + count, 0),
    firstRowNeedingInput(groupRows, context),
    !isSubagent,
  );
  let rowsAbove = 0;
  const messages = renderGroups.map((group, index) => {
    const hidden = hiddenRows - rowsAbove;
    rowsAbove += rowCounts[index];
    if (hidden >= rowCounts[index] && hidden > 0) return null;
    if (group.kind === "compaction") {
      const presentation = compactionPresentation(group, run.runState);
      return (
        <ExpandableBadge
          key={group.key}
          testID="arena-compaction"
          label={presentation.label}
          icon={FileText}
          isLoading={presentation.active}
          isError={presentation.failed}
          isExpanded={false}
          disableOuterSpacing
          compactLabel
          flushRow
        />
      );
    }
    if (group.kind === "user") {
      const message = group.message;
      const id = messageId(message) ?? fallbackMessageId(run.id, message);
      const content = arenaUserMessageContent(id, run.parts?.[id] ?? [], imageSource);
      if (!content.text && content.images.length === 0 && content.attachments.length === 0) {
        return null;
      }
      if (isSubagent && content.text) return <ArenaTaskPrompt key={id} text={content.text} />;
      const fallbackTimestamp = new Date(
        run.firstEventAt ?? run.startedAt ?? run.completedAt ?? 0,
      ).getTime();
      const userMessage = (
        <UserMessage
          messageId={id}
          message={content.text}
          images={content.images}
          attachmentPills={arenaMessageAttachmentPills(content.attachments)}
          timestamp={messageCreatedAt(message) ?? fallbackTimestamp}
          disableOuterSpacing
          withoutTrailingRow
        />
      );
      if (isSubagent) return <Fragment key={id}>{userMessage}</Fragment>;
      return (
        <ArenaMessageAnchor key={id} messageId={id}>
          {userMessage}
        </ArenaMessageAnchor>
      );
    }
    const rows = groupRows[index];
    return rows ? (
      <View key={group.key} style={styles.assistantMessage}>
        <ArenaActivityGroup group={rows} hidden={Math.max(0, hidden)} context={context} />
      </View>
    ) : null;
  });
  return (
    <>
      {hiddenRows === 0 ? leading : null}
      {messages}
    </>
  );
}

/** The row a question or permission waits in, which a thread never leaves out. */
function firstRowNeedingInput(
  groups: readonly (ActivityGroupRows | null)[],
  context: AssistantPartsContext,
): number {
  if (context.pendingQuestions.length === 0 && context.pendingPermissions.length === 0) {
    return Infinity;
  }
  let above = 0;
  for (const group of groups) {
    const index = group?.rows.findIndex((row) => rowNeedsInput(row, context)) ?? -1;
    if (index >= 0) return above + index;
    above += group?.rows.length ?? 1;
  }
  return Infinity;
}

// Every packet renders the battle again. A packet leaves the runs it does not touch as they were
// (`applyArenaChanges` in the protocol), so the thread of the side it did not change skips the
// render.
export const ArenaRunThread = memo(function ArenaRunThread({
  run,
  applied = false,
  stoppedByEarlyPick = false,
  leading,
  queuedSteers,
  respondingQuestionId = null,
  respondingPermissionId = null,
  onQuestionResponse,
  onPermissionResponse,
}: {
  run: ArenaRun;
  /** This side's result was written to the chat's workspace. */
  applied?: boolean;
  /** This side was cancelled by an early pick of the other, so its end is not a failure. */
  stoppedByEarlyPick?: boolean;
  /** The thread's first line, above everything the run has done. */
  leading?: ReactNode;
  /** Steers the model has not received yet; they show after everything the run has done. */
  queuedSteers?: ReactNode;
  respondingQuestionId?: string | null;
  respondingPermissionId?: string | null;
  onQuestionResponse?: (question: ArenaPendingQuestion, response: AgentPermissionResponse) => void;
  onPermissionResponse?: (
    permission: ArenaPendingPermission,
    response: ArenaPermissionReply,
  ) => void;
}) {
  const { t } = useTranslation();
  // A steer the model has not received yet shows as queued at the end, not as sent.
  const visibleMessages = useMemo(() => {
    const queued = new Set(arenaQueuedSteering(run).map((message) => message.id));
    return arenaThreadMessages(run).filter((message) => {
      const id = messageId(message);
      return id === null || !queued.has(id);
    });
  }, [run]);
  const replyFiles = useMemo(
    () => arenaReplyFiles({ worktree: run.worktree, worktreeActive: run.worktreeActive }, applied),
    [applied, run.worktree, run.worktreeActive],
  );
  const pendingQuestions = useMemo(() => arenaPendingQuestions(run), [run]);
  const pendingPermissions = useMemo(() => arenaPendingPermissions(run), [run]);
  const firstWaitingPart = useMemo(() => {
    if (pendingQuestions.length === 0 && pendingPermissions.length === 0) return undefined;
    for (const message of visibleMessages) {
      const parts = run.parts?.[messageId(message) ?? ""] ?? [];
      const waiting = parts.find(
        (part) =>
          pendingQuestionForPart(part, pendingQuestions) ??
          pendingPermissionForPart(part, pendingPermissions),
      );
      if (waiting) return waiting;
    }
    return undefined;
  }, [pendingPermissions, pendingQuestions, run.parts, visibleMessages]);
  const pending = run.runState === "pending";
  const tasks = useMemo(() => (pending ? [] : arenaRunTasks(run)), [pending, run]);
  const errorToShow = arenaRunErrorToShow({ error: run.error, stoppedByEarlyPick });
  const sessions = useMemo(
    () => projectArenaSessions({ ...run, messages: visibleMessages }, t),
    [visibleMessages, run, t],
  );
  const assistantPartsContext: AssistantPartsContext = useMemo(
    () => ({
      run: { ...run, messages: sessions.root.messages },
      replyFiles,
      subagents: sessions.byTask,
      sessionPath: [sessions.root.id],
      pendingQuestions,
      pendingPermissions,
      firstWaitingPart,
      respondingQuestionId,
      respondingPermissionId,
      onQuestionResponse,
      onPermissionResponse,
    }),
    [
      run,
      replyFiles,
      sessions,
      pendingQuestions,
      pendingPermissions,
      firstWaitingPart,
      respondingQuestionId,
      respondingPermissionId,
      onQuestionResponse,
      onPermissionResponse,
    ],
  );

  return (
    <WaitingThread style={styles.thread}>
      <ArenaSessionMessages
        context={assistantPartsContext}
        leading={
          <>
            {leading}
            {run.activityOmitted ? (
              <Text style={styles.muted} testID="arena-run-activity-omitted">
                {t("arena.earlierTooLarge")}
              </Text>
            ) : null}
          </>
        }
      />
      {sessions.unattached.map((session) => (
        <ArenaSubagent key={session.id} session={session} context={assistantPartsContext} />
      ))}
      <BlockedPublishingNote actions={run.blockedPublishing} />
      {queuedSteers}
      {tasks.length > 0 ? <ArenaTaskProgressCard key={run.id} tasks={tasks} state="ended" /> : null}
      {/* The note reports the pick; anything the run recorded for its own reasons still shows
          under it. */}
      {stoppedByEarlyPick ? (
        <Text style={styles.stoppedNote} testID="arena-run-stopped-by-early-pick">
          {stoppedByEarlyPickNote()}
        </Text>
      ) : null}
      {errorToShow ? <Text style={styles.error}>{errorToShow}</Text> : null}
      {/* Names the program alone: what it holds is often a file of its own that nobody can close. */}
      {run.waitingForFile ? (
        <Text style={styles.warning} testID="arena-run-waiting-for-file">
          {t("arena.closeProgramToSave", { program: run.waitingForFile.program })}
        </Text>
      ) : null}
      {run.unmergedPaths?.length ? (
        <Text style={styles.muted} testID="arena-run-unmerged">
          {t("arena.mergeLeftOpen", { files: fewPaths(run.unmergedPaths) })}
        </Text>
      ) : null}
    </WaitingThread>
  );
});

const styles = StyleSheet.create((theme) => ({
  // One rhythm down the thread: a work row sits 13.5px between glyphs below its text and the
  // next text 13.5px below the row. The segment's step sets the first, this gap the second.
  // Uneven spacing here read as lopsided, and a row with no step above it read as glued on.
  thread: {
    gap: theme.spacing[3],
    padding: theme.spacing[3],
  },
  // The rows line up under the heading the way the chat's do: the badge hangs
  // into the pane's padding, and these put that back. The chat leaves the rows
  // their own padding for separation rather than adding a gap; so does this.
  // The expanded band paints 4px into this padding, so 8px here leaves 4px under the bar.
  workDetails: {
    paddingTop: theme.spacing[2],
    paddingHorizontal: EXPANDABLE_BADGE_DETAIL_INSET,
  },
  historyDetails: {
    paddingTop: theme.spacing[2],
    paddingHorizontal: EXPANDABLE_BADGE_DETAIL_INSET,
    gap: theme.spacing[3],
  },
  activitySegment: {
    gap: theme.spacing[2],
  },
  subagentActivity: {
    paddingLeft: theme.spacing[6],
    gap: theme.spacing[2],
  },
  // 8px here measures 12px between glyphs once the summary row's slack and the next text's
  // line box are counted, matching the 12px above the summary.
  assistantMessage: {
    gap: theme.spacing[2],
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
  },
  warning: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.base,
  },
  stoppedNote: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
  },
}));
