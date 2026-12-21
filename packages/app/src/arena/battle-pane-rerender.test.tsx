/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { applyArenaChanges } from "@getpaseo/protocol/arena/stream";

vi.stubGlobal("React", React);

const noop = () => {};

// Each pane's text rows, counted per run: a pane that renders again draws its answer again.
const textRenders = vi.hoisted(() => new Map<string, number>());
// Each pane's own renders, counted per run: a pane draws the follow provider around its thread
// every time it renders, whether or not the thread inside renders again.
const paneRenders = vi.hoisted(() => new Map<string, number>());
const battleActions = vi.hoisted(() => ({
  pending: false,
  pendingAction: null,
  actionError: null,
  replyQuestion: () => {},
  replyPermission: () => {},
}));

vi.mock("./work-summary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./work-summary")>();
  return {
    ...actual,
    projectArenaActivityRows: vi.fn(actual.projectArenaActivityRows),
    summarizeArenaWork: vi.fn(actual.summarizeArenaWork),
  };
});
vi.mock("./assistant-message", () => ({
  ArenaAssistantMessage: ({ occurrenceKey }: { occurrenceKey: string }) => {
    const runId = occurrenceKey.split(":")[0] ?? "";
    textRenders.set(runId, (textRenders.get(runId) ?? 0) + 1);
    return null;
  },
}));
vi.mock("@/components/message", () => ({
  EXPANDABLE_BADGE_DETAIL_INSET: 13,
  ExpandableBadge: ({ label }: { label: string }) => <span>{label}</span>,
  MessageOuterSpacingProvider: ({ children }: { children: React.ReactNode }) => children,
  ToolCall: () => null,
  UserMessage: () => null,
}));
vi.mock("@/components/question-form-card", () => ({ QuestionFormCard: () => null }));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("@/components/ui/button", () => ({ Button: () => null }));
vi.mock("@/components/ui/alert", () => ({ Alert: () => null }));
vi.mock("./permission", () => ({
  ArenaPermissionCard: () => null,
  arenaPendingPermissions: () => [],
}));
vi.mock("./run-turns", () => ({
  ArenaMessageAnchor: ({ children }: { children: React.ReactNode }) => children,
  ArenaMessageAnchorProvider: ({ children }: { children: React.ReactNode }) => children,
  ArenaPauseFollowProvider: ({ children }: { children: React.ReactElement<{ run: ArenaRun }> }) => {
    const runId = children.props.run.id;
    paneRenders.set(runId, (paneRenders.get(runId) ?? 0) + 1);
    return children;
  },
  ArenaRunTurnsMenu: () => null,
  useArenaPauseFollow: () => null,
}));
vi.mock("./task-progress-card", () => ({
  ArenaRunTaskFooter: () => null,
  ArenaTaskProgressCard: () => null,
}));
vi.mock("./pane-actions", () => ({ ArenaPaneActions: () => null, ArenaPanePreview: () => null }));
vi.mock("./run-meta", () => ({ ARENA_RUN_META_HEIGHT: 20, ArenaRunMeta: () => null }));
vi.mock("./working-in-row", () => ({ ArenaWorkingInRow: () => null }));
vi.mock("./queued-steers", () => ({ ArenaQueuedSteers: () => null }));
vi.mock("./run-retry", () => ({ ArenaRunRetry: () => null }));
vi.mock("./transition-row", () => ({
  ArenaTransitionRow: () => null,
  arenaTransitionRowVisible: () => false,
}));
vi.mock("./transition-timeline", () => ({ ArenaTransitionTimeline: () => null }));
vi.mock("./battle-judging", () => ({ ArenaLiveReview: () => null }));
vi.mock("./battle-summary", () => ({ ArenaBattleOutcome: () => null }));
vi.mock("./review-telemetry", () => ({ useArenaReviewTelemetry: () => {} }));
vi.mock("./use-battle-actions", () => ({ useArenaBattleActions: () => battleActions }));

import { ArenaBattleView } from "./battle-view";
import { ArenaRunThread } from "./run-thread";
import { projectArenaActivityRows, summarizeArenaWork } from "./work-summary";

function TestQueryProvider({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() => new QueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const STARTED_AT = "2026-12-06T12:00:00.000Z";

/** A finished run whose long exchange folds into one row above its answer. */
function settledRun(): ArenaRun {
  const work = Array.from({ length: 40 }, (_, index) => [
    { id: `a-update-${index}`, type: "text", text: `Update ${index}` },
    {
      id: `a-call-${index}`,
      type: "tool",
      tool: "bash",
      state: { status: "completed", input: { command: `npm test -- ${index}` }, output: "ok" },
    },
  ]).flat();
  return {
    id: "run-a",
    side: "a",
    sessionID: "session-a",
    descendantSessionIDs: [],
    worktree: "/tmp/a",
    worktreeName: "a",
    worktreeActive: true,
    runState: "complete",
    durationMs: 10,
    selectable: true,
    applicable: true,
    canRetry: false,
    startedAt: STARTED_AT,
    promptMessageID: "a-prompt",
    messages: [
      { id: "a-prompt", role: "user", sessionID: "session-a" },
      { id: "a-answer", role: "assistant", sessionID: "session-a" },
    ],
    parts: {
      "a-prompt": [{ id: "a-prompt-text", type: "text", text: "Fix the build" }],
      "a-answer": [...work, { id: "a-final", type: "text", text: "The build passes." }],
    },
  };
}

function runningRun(): ArenaRun {
  return {
    ...settledRun(),
    id: "run-b",
    side: "b",
    sessionID: "session-b",
    runState: "pending",
    promptMessageID: "b-prompt",
    messages: [
      { id: "b-prompt", role: "user", sessionID: "session-b" },
      { id: "b-answer", role: "assistant", sessionID: "session-b" },
    ],
    parts: {
      "b-prompt": [{ id: "b-prompt-text", type: "text", text: "Fix the build" }],
      "b-answer": [{ id: "b-text", type: "text", text: "Working" }],
    },
  };
}

function battle(runs: ArenaRun[]): ArenaSnapshot {
  return {
    chat: { id: "chat", status: "battle_active" },
    turn: {
      id: "turn",
      index: 0,
      state: "running",
      prompt: "Fix the build",
      createdAt: STARTED_AT,
    },
    runs,
  } as unknown as ArenaSnapshot;
}

/**
 * One packet of the running side, applied the way the stream applies it: more of its reply, and
 * the battle's state with that side's new duration.
 */
function streamToB(snapshot: ArenaSnapshot, packet: number): ArenaSnapshot {
  const run = snapshot.runs.find((candidate) => candidate.id === "run-b");
  const part = run?.parts?.["b-answer"]?.[0] as { text: string };
  const state = snapshot.runs.map(({ messages: _messages, parts: _parts, ...rest }) =>
    rest.id === "run-b" ? { ...rest, durationMs: 100 + packet } : rest,
  );
  return applyArenaChanges(snapshot, [
    {
      kind: "text",
      runId: "run-b",
      messageId: "b-answer",
      partId: "b-text",
      offset: part.text.length,
      text: ` step ${packet}`,
    },
    { kind: "state", snapshot: { ...snapshot, runs: state } as ArenaSnapshot },
  ]);
}

/** Calls given any of this run's parts, directly or inside activity segments. */
function callsFor(calls: unknown[][], run: ArenaRun): number {
  const parts = new Set(Object.values(run.parts ?? {}).flat());
  const touches = (value: unknown): boolean => {
    if (parts.has(value)) return true;
    if (Array.isArray(value)) return value.some(touches);
    if (typeof value !== "object" || value === null) return false;
    const segment = value as { content?: { part?: unknown }; trailing?: unknown };
    if (segment.content?.part !== undefined && parts.has(segment.content.part)) return true;
    return Array.isArray(segment.trailing) && segment.trailing.some(touches);
  };
  return calls.filter((args) => touches(args[0])).length;
}

function workFor(run: ArenaRun) {
  return {
    rows: callsFor(vi.mocked(projectArenaActivityRows).mock.calls, run),
    summaries: callsFor(vi.mocked(summarizeArenaWork).mock.calls, run),
    texts: textRenders.get(run.id) ?? 0,
  };
}

beforeEach(() => {
  textRenders.clear();
  paneRenders.clear();
  vi.mocked(projectArenaActivityRows).mockClear();
  vi.mocked(summarizeArenaWork).mockClear();
});

afterEach(cleanup);

// Every packet from one side renders the battle again. The finished side's pane holds a run the
// packet did not touch, so nothing in it has to be drawn or worked out again.
describe("a finished pane while the other side streams", () => {
  it("does not render again when only the other run changes", () => {
    let snapshot = battle([settledRun(), runningRun()]);
    const view = render(
      <ArenaBattleView
        serverId="server"
        workspaceId="workspace"
        agentId="agent"
        snapshot={snapshot}
        onEditQueuedSteer={noop}
      />,
      { wrapper: TestQueryProvider },
    );
    const settled = snapshot.runs[0] as ArenaRun;
    expect(workFor(settled).rows).toBeGreaterThan(0);
    expect(workFor(settled).texts).toBeGreaterThan(0);
    expect(paneRenders.get("run-a")).toBeGreaterThan(0);

    textRenders.clear();
    paneRenders.clear();
    vi.mocked(projectArenaActivityRows).mockClear();
    vi.mocked(summarizeArenaWork).mockClear();
    for (let packet = 0; packet < 10; packet += 1) {
      snapshot = streamToB(snapshot, packet);
      view.rerender(
        <ArenaBattleView
          serverId="server"
          workspaceId="workspace"
          agentId="agent"
          snapshot={snapshot}
          onEditQueuedSteer={noop}
        />,
      );
    }

    expect(snapshot.runs[0]).toBe(settled);
    // The pane itself skips the render, not only the thread inside it.
    expect(paneRenders.get("run-a") ?? 0).toBe(0);
    expect(workFor(settled)).toEqual({ rows: 0, summaries: 0, texts: 0 });
    // The running side still draws every packet.
    expect(paneRenders.get("run-b")).toBe(10);
    expect(textRenders.get("run-b")).toBe(10);
  });
});

// The line a pane's thread opens with until the vote.
const FOLDER_LINE = <span>Working in a</span>;

describe("a finished thread rendered again", () => {
  it("does not render again with the same run", () => {
    const run = settledRun();
    const view = render(<ArenaRunThread run={run} />, { wrapper: TestQueryProvider });
    textRenders.clear();
    vi.mocked(projectArenaActivityRows).mockClear();
    vi.mocked(summarizeArenaWork).mockClear();

    view.rerender(<ArenaRunThread run={run} />);

    expect(workFor(run)).toEqual({ rows: 0, summaries: 0, texts: 0 });
  });

  it("keeps its fold when only the line above the thread changes", () => {
    const run = settledRun();
    const view = render(<ArenaRunThread run={run} leading={FOLDER_LINE} />, {
      wrapper: TestQueryProvider,
    });
    vi.mocked(projectArenaActivityRows).mockClear();
    vi.mocked(summarizeArenaWork).mockClear();

    // The vote takes the folder line away from both panes.
    view.rerender(<ArenaRunThread run={run} leading={null} />);

    expect(workFor(run)).toMatchObject({ rows: 0, summaries: 0 });
  });
});
