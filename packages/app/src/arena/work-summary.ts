import { i18n } from "@/i18n/i18next";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { buildToolCallDisplayModel } from "@/utils/tool-call-display";
import {
  arenaToolCallDisplayCwd,
  deriveArenaToolCallDetail,
  normalizeArenaToolCallStatus,
} from "./tool-call-detail";
import { isArenaQuestionPart } from "./question";
import { arenaReasoningPartIsActive } from "./run-thread-selection";

type UnknownRecord = Record<string, unknown>;

export interface ArenaWorkSummary {
  editedFileCount: number;
  readFileCount: number;
  commandCount: number;
  searchCount: number;
  otherToolCount: number;
  reasoningCount: number;
}

export interface ArenaActivityPart {
  messageId: string;
  partIndex: number;
  part: unknown;
}

export interface ArenaActivitySegment {
  key: string;
  content: ArenaActivityPart | null;
  trailing: ArenaActivityPart[];
  /** How many of `trailing` came before `content`: the work the first text took from above it. */
  leading?: number;
}

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function partType(part: unknown): string | undefined {
  const type = asRecord(part)?.type;
  return typeof type === "string" ? type : undefined;
}

function partIsTextUpdate(part: unknown): boolean {
  const record = asRecord(part);
  return record?.type === "text" && typeof record.text === "string" && record.text.length > 0;
}

/**
 * Questions stay in conversation order, including work before the first question.
 * Other leading work moves beneath the first contestant text update, unless that text is also the
 * last thing the agent wrote: a final answer is not followed by the work that led to it
 * (`settleFinalText`).
 */
export function projectArenaActivitySegments(
  messageIds: readonly string[],
  partsByMessage: Readonly<Record<string, readonly unknown[] | undefined>>,
  isSubagent: (part: unknown) => boolean = () => false,
  options: { settled?: boolean } = {},
): ArenaActivitySegment[] {
  const segments: ArenaActivitySegment[] = [];
  const leading: ArenaActivityPart[] = [];
  let current: ArenaActivitySegment | null = null;
  // The first text, which took the work before it beneath it, and how much of that work.
  let leadingOwner: ArenaActivitySegment | null = null;
  let leadingCount = 0;

  for (const messageId of messageIds) {
    const parts = partsByMessage[messageId] ?? [];
    for (const [partIndex, part] of parts.entries()) {
      const entry = { messageId, partIndex, part };
      const standalone = isArenaQuestionPart(part) || isSubagent(part);
      if (standalone && leading.length > 0) {
        segments.push({
          key: `${leading[0].messageId}:activity`,
          content: null,
          trailing: leading.splice(0),
        });
      }
      if (partIsTextUpdate(part) || standalone) {
        if (current) segments.push(current);
        current = {
          key: `${messageId}:${partIndex}`,
          content: entry,
          trailing: segments.length === 0 ? leading.splice(0) : [],
        };
        if (segments.length === 0 && current.trailing.length > 0) {
          leadingOwner = current;
          leadingCount = current.trailing.length;
          current.leading = leadingCount;
        }
      } else if (current) {
        current.trailing.push(entry);
      } else {
        leading.push(entry);
      }
    }
  }

  if (current) segments.push(current);
  if (segments.length === 0 && leading.length > 0) {
    segments.push({
      key: `${leading[0].messageId}:activity`,
      content: null,
      trailing: leading,
    });
  }
  return settleFinalText(segments, leadingOwner, leadingCount, options.settled === true);
}

function partIsReasoning(part: unknown): boolean {
  const type = partType(part);
  return type === "reasoning" || type === "thought";
}

/**
 * Nothing the agent did to reach its final text reads after it. When the agent's first text is its
 * last, the work before it stays above it. Once the run is settled, reasoning written after the
 * final text with nothing after it (a provider can send it after the answer) joins the work above
 * the text instead of trailing it. Work that follows the final text otherwise stays beneath it:
 * while the run works, the text may not be final yet.
 */
function settleFinalText(
  segments: ArenaActivitySegment[],
  leadingOwner: ArenaActivitySegment | null,
  leadingCount: number,
  settled: boolean,
): ArenaActivitySegment[] {
  const final = segments.at(-1);
  if (!final?.content || !partIsTextUpdate(final.content.part)) return segments;
  const before = final === leadingOwner ? final.trailing.slice(0, leadingCount) : [];
  const after = final.trailing.slice(before.length);
  const folded = settled && after.length > 0 && after.every((entry) => partIsReasoning(entry.part));
  if (after.length > 0 && !folded) return segments;
  const above = [...before, ...(folded ? after : [])];
  if (above.length === 0) return segments;
  const rest = segments.slice(0, -1);
  const finalText = { key: final.key, content: final.content, trailing: [] };
  const previous = rest.at(-1);
  if (before.length === 0 && previous) {
    return [
      ...rest.slice(0, -1),
      { ...previous, trailing: [...previous.trailing, ...above] },
      finalText,
    ];
  }
  return [
    ...rest,
    { key: `${above[0].messageId}:activity`, content: null, trailing: above },
    finalText,
  ];
}

export type ArenaActivityRow =
  | { kind: "earlier"; key: string; segments: ArenaActivitySegment[] }
  | { kind: "segment"; key: string; segment: ArenaActivitySegment };

/**
 * A text this long, this many times the closing line, with at most this much work after it, is the
 * answer rather than an update. A long text followed by more work than that is a plan.
 */
const ANSWER_MIN_CHARS = 300;
const ANSWER_CLOSING_RATIO = 3;
const ANSWER_MAX_WORK_AFTER = 5;

function segmentIsTextUpdate(segment: ArenaActivitySegment): boolean {
  return segment.content !== null && partIsTextUpdate(segment.content.part);
}

function segmentTextLength(segment: ArenaActivitySegment): number {
  const text = asRecord(segment.content?.part)?.text;
  return typeof text === "string" ? text.trim().length : 0;
}

function countWork(entries: readonly ArenaActivityPart[], from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    if (arenaPartIsWork(entries[index].part)) count += 1;
  }
  return count;
}

/**
 * Where a settled exchange stops folding: its last text, unless that text is a short closing line
 * after a much longer one. Some models write the full answer, run one more check and sign off with a
 * line such as "All checks pass."; folding everything before that line hides the answer being
 * judged. Then the longest such text is the answer, and the pane stays open from there.
 */
function answerSegmentIndex(segments: readonly ArenaActivitySegment[]): number {
  let last = segments.length - 1;
  while (last >= 0 && !segmentIsTextUpdate(segments[last])) last -= 1;
  if (last < 0) return -1;
  const closing = segmentTextLength(segments[last]);
  let answer = last;
  let answerLength = 0;
  // Walks back from the closing line, adding up the work between it and each text. A settled pane
  // works this out on every render, and counting from each long text to the end instead was
  // quadratic in a long exchange. Once the work passes the limit no earlier text can be the answer.
  let workBetween = 0;
  for (let index = last - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    const { trailing } = segment;
    // Work the first text took from above it came before that text.
    const before = Math.min(segment.leading ?? 0, trailing.length);
    const after = countWork(trailing, before, trailing.length);
    if (segmentIsTextUpdate(segment)) {
      const length = segmentTextLength(segment);
      const answers =
        length >= ANSWER_MIN_CHARS &&
        length >= ANSWER_CLOSING_RATIO * closing &&
        workBetween + after <= ANSWER_MAX_WORK_AFTER;
      // The earliest of equally long answers wins.
      if (answers && length >= answerLength) {
        answer = index;
        answerLength = length;
      }
    }
    workBetween += after + countWork(trailing, 0, before);
    if (workBetween > ANSWER_MAX_WORK_AFTER) break;
  }
  return answer;
}

/**
 * A group a later message followed is settled even while the run answers that message, so a
 * follow-up does not reopen the exchanges before it.
 */
export function projectArenaActivityRows(
  segments: readonly ArenaActivitySegment[],
  runState: ArenaRun["runState"],
  isStandalone: (segment: ArenaActivitySegment) => boolean = () => false,
  options: { superseded?: boolean } = {},
): ArenaActivityRow[] {
  const settled = options.superseded === true || runState !== "pending";
  const foldBefore = settled ? answerSegmentIndex(segments) : -1;
  const rows: ArenaActivityRow[] = [];
  let earlier: ArenaActivitySegment[] = [];
  const flushEarlier = () => {
    if (earlier.length === 0) return;
    rows.push({ kind: "earlier", key: `earlier:${earlier[0].key}`, segments: earlier });
    earlier = [];
  };
  for (const [index, segment] of segments.entries()) {
    if (index < foldBefore && !isStandalone(segment)) {
      earlier.push(segment);
      continue;
    }
    flushEarlier();
    rows.push({ kind: "segment", key: segment.key, segment });
  }
  flushEarlier();
  return rows;
}

/** Tool calls and thinking — everything in a turn that is not the answer itself. */
export function arenaPartIsWork(part: unknown): boolean {
  const type = partType(part);
  return type === "tool" || type === "reasoning" || type === "thought";
}

function arenaWorkPartIsActive(part: unknown, runState: ArenaRun["runState"]): boolean {
  if (runState !== "pending") return false;
  if (arenaReasoningPartIsActive({ runState }, part)) return true;

  const record = asRecord(part);
  if (record?.type !== "tool") return false;
  const state = asRecord(record.state);
  return normalizeArenaToolCallStatus(state?.status, state?.error, state?.output) === "running";
}

export type ArenaWorkPresentation =
  | { kind: "summary" | "reasoning"; label: string; active: boolean }
  | {
      kind: "tool";
      label: string;
      secondaryLabel?: string;
      toolName: string;
      detail?: ToolCallDetail;
      active: boolean;
      failed: boolean;
    };

export function arenaRunIsAwaitingResponse(
  run: Pick<ArenaRun, "runState" | "messages" | "parts">,
): boolean {
  if (run.runState !== "pending") return false;
  const message = asRecord(run.messages?.at(-1));
  if (message?.role !== "assistant" || typeof message.id !== "string") return false;
  if (typeof asRecord(message.time)?.completed === "number") return false;
  const parts = run.parts?.[message.id] ?? [];
  return !parts.some((part) => arenaPartIsWork(part) || partIsTextUpdate(part));
}

/**
 * A subagent's reply is folded away with its transcript, so while it streams the row has to say
 * so; the finished reasoning before it would otherwise read as a stall.
 */
export function arenaRunIsResponding(
  run: Pick<ArenaRun, "runState" | "messages" | "parts">,
): boolean {
  if (run.runState !== "pending") return false;
  const message = asRecord(run.messages?.at(-1));
  if (message?.role !== "assistant" || typeof message.id !== "string") return false;
  if (typeof asRecord(message.time)?.completed === "number") return false;
  const parts = run.parts?.[message.id] ?? [];
  const latest = asRecord(
    parts.findLast((part) => arenaPartIsWork(part) || partIsTextUpdate(part)),
  );
  return latest?.type === "text" && typeof asRecord(latest.time)?.end !== "number";
}

interface ArenaWorkPresentationInput {
  parts: readonly unknown[];
  runState: ArenaRun["runState"];
  isLatest: boolean;
  awaitingResponse: boolean;
  responding?: boolean;
  /** The contestant's worktree; paths inside it are shown relative to it. */
  cwd?: string;
}

export function presentArenaWork({
  parts,
  runState,
  isLatest,
  awaitingResponse,
  responding = false,
  cwd,
}: ArenaWorkPresentationInput): ArenaWorkPresentation {
  if (!isLatest) {
    // One tool is named as itself, with its own icon; only several make a group.
    const tools = parts.filter((part) => asRecord(part)?.type === "tool");
    if (tools.length === 1) return presentArenaTool(tools[0], runState, cwd);
    return {
      kind: "summary",
      label: arenaWorkSummaryLabel(summarizeArenaWork(parts), false),
      active: false,
    };
  }

  const waitingForModel = awaitingResponse && runState === "pending";
  if (waitingForModel) return { kind: "reasoning", label: i18n.t("arena.thinking"), active: true };
  if (responding && runState === "pending") {
    return { kind: "reasoning", label: i18n.t("arena.responding"), active: true };
  }

  // Completion can arrive out of order. It controls animation, never recency.
  const current = parts.at(-1);
  const active = arenaWorkPartIsActive(current, runState);
  if (asRecord(current)?.type !== "tool") {
    return {
      kind: "reasoning",
      label: active ? i18n.t("arena.reasoning") : i18n.t("arena.reasoned"),
      active,
    };
  }
  return presentArenaTool(current, runState, cwd);
}

type ArenaToolPresentation = Omit<Extract<ArenaWorkPresentation, { kind: "tool" }>, "active">;

// Every packet renders every row of the pane whose run it changed again. A packet replaces the part
// objects it changes and never edits one in place (`applyArenaChanges` in the protocol), so what a
// call shows is worked out once per part object. A part belongs to one run, so one worktree per
// part is kept.
const toolPresentations = new WeakMap<object, { cwd?: string; value: ArenaToolPresentation }>();

function presentArenaTool(
  part: unknown,
  runState: ArenaRun["runState"],
  cwd: string | undefined,
): ArenaWorkPresentation {
  // Whether the call runs depends on the run's state too, so it is never kept.
  return { ...toolPresentation(part, cwd), active: arenaWorkPartIsActive(part, runState) };
}

function toolPresentation(part: unknown, cwd: string | undefined): ArenaToolPresentation {
  const record = asRecord(part);
  if (!record) return deriveToolPresentation({}, cwd);
  const cached = toolPresentations.get(record);
  if (cached && cached.cwd === cwd) return cached.value;
  const value = deriveToolPresentation(record, cwd);
  toolPresentations.set(record, { cwd, value });
  return value;
}

function deriveToolPresentation(
  record: UnknownRecord,
  cwd: string | undefined,
): ArenaToolPresentation {
  const state = asRecord(record.state) ?? {};
  const toolName = typeof record.tool === "string" ? record.tool : "tool";
  const detail = deriveArenaToolCallDetail(toolName, state.input, state.output, cwd);
  const status = normalizeArenaToolCallStatus(state.status, state.error, state.output);
  const display = buildToolCallDisplayModel({
    name: toolName,
    status,
    cwd: arenaToolCallDisplayCwd(detail, cwd),
    metadata: { subAgentActivity: asRecord(state.input)?.description },
    error: state.error ?? null,
    detail: detail ?? {
      type: "unknown",
      input: state.input ?? null,
      output: state.output ?? null,
    },
  });
  return {
    kind: "tool",
    label: display.displayName,
    secondaryLabel: display.summary,
    toolName,
    detail,
    failed: status === "failed",
  };
}

export function isSearchTool(tool: string): boolean {
  const normalized = tool.trim().toLowerCase();
  return (
    normalized === "grep" ||
    normalized === "glob" ||
    normalized === "search" ||
    normalized === "web_search" ||
    normalized === "llm_context" ||
    /(?:^|[_.:/])(?:web_search|llm_context)$/.test(normalized)
  );
}

interface ArenaFileToolSummary {
  kind: "edited" | "read";
  filePath: string;
}

interface ArenaCountedToolSummary {
  kind: "command" | "search" | "other";
}

type ArenaToolSummary = ArenaFileToolSummary | ArenaCountedToolSummary;

// Kept per part object for the same reason as `toolPresentations`.
const toolSummaries = new WeakMap<object, ArenaToolSummary>();

function summarizeToolPart(part: UnknownRecord): ArenaToolSummary {
  const cached = toolSummaries.get(part);
  if (cached) return cached;
  const summary = deriveToolSummary(part);
  toolSummaries.set(part, summary);
  return summary;
}

function deriveToolSummary(part: UnknownRecord): ArenaToolSummary {
  const tool = typeof part.tool === "string" ? part.tool : "tool";
  const state = asRecord(part.state);
  const detail = deriveArenaToolCallDetail(tool, state?.input, state?.output);
  if (detail?.type === "edit" || detail?.type === "write") {
    return { kind: "edited", filePath: detail.filePath };
  }
  if (detail?.type === "read") return { kind: "read", filePath: detail.filePath };
  if (detail?.type === "shell") return { kind: "command" };
  if (detail?.type === "search" || isSearchTool(tool)) return { kind: "search" };
  return { kind: "other" };
}

export function summarizeArenaWork(parts: readonly unknown[]): ArenaWorkSummary {
  const editedFiles = new Set<string>();
  const readFiles = new Set<string>();
  let commandCount = 0;
  let searchCount = 0;
  let otherToolCount = 0;
  let reasoningCount = 0;

  for (const part of parts) {
    const record = asRecord(part);
    const type = partType(part);
    if (type === "reasoning" || type === "thought") {
      reasoningCount += 1;
      continue;
    }
    if (type !== "tool") continue;

    if (!record) continue;
    const toolSummary = summarizeToolPart(record);
    switch (toolSummary.kind) {
      case "edited":
        editedFiles.add(toolSummary.filePath);
        break;
      case "read":
        readFiles.add(toolSummary.filePath);
        break;
      case "command":
        commandCount += 1;
        break;
      case "search":
        searchCount += 1;
        break;
      case "other":
        otherToolCount += 1;
        break;
    }
  }

  return {
    editedFileCount: editedFiles.size,
    readFileCount: readFiles.size,
    commandCount,
    searchCount,
    otherToolCount,
    reasoningCount,
  };
}

function countLabel(count: number, kind: "file" | "command" | "search" | "other tool"): string {
  const keys = {
    file: ["arena.oneFile", "arena.fileCount"],
    command: ["arena.commandOne", "arena.commandMany"],
    search: ["arena.searchOne", "arena.searchMany"],
    "other tool": ["arena.toolOne", "arena.toolMany"],
  } as const;
  const labels = keys[kind];
  return i18n.t(count === 1 ? labels[0] : labels[1], { total: count });
}

function hasWork(summary: ArenaWorkSummary): boolean {
  return (
    summary.editedFileCount > 0 ||
    summary.readFileCount > 0 ||
    summary.commandCount > 0 ||
    summary.searchCount > 0 ||
    summary.otherToolCount > 0 ||
    summary.reasoningCount > 0
  );
}

export function arenaWorkSummaryLabel(summary: ArenaWorkSummary, active: boolean): string {
  if (!hasWork(summary)) return active ? i18n.t("arena.workingEllipsis") : i18n.t("arena.worked");

  const labels: string[] = [];
  if (summary.readFileCount > 0) {
    labels.push(
      i18n.t(active ? "arena.readingFiles" : "arena.readFiles", {
        files: countLabel(summary.readFileCount, "file"),
      }),
    );
  }
  if (summary.commandCount > 0) {
    labels.push(
      i18n.t(active ? "arena.runningCommands" : "arena.ranCommands", {
        commands: countLabel(summary.commandCount, "command"),
      }),
    );
  }
  if (summary.editedFileCount > 0) {
    labels.push(
      i18n.t(active ? "arena.editingFiles" : "arena.editedFiles", {
        files: countLabel(summary.editedFileCount, "file"),
      }),
    );
  }
  if (summary.searchCount > 0) {
    labels.push(
      i18n.t(active ? "arena.runningSearches" : "arena.ranSearches", {
        searches: countLabel(summary.searchCount, "search"),
      }),
    );
  }
  if (summary.otherToolCount > 0) {
    labels.push(
      i18n.t(active ? "arena.usingTools" : "arena.usedTools", {
        tools: countLabel(summary.otherToolCount, "other tool"),
      }),
    );
  }
  if (summary.reasoningCount > 0 && labels.length === 0) {
    labels.push(active ? i18n.t("arena.reasoning") : i18n.t("arena.reasoned"));
  }
  return labels.join(" · ");
}
