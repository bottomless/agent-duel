/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, cleanup, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { applyArenaChanges } from "@getpaseo/protocol/arena/stream";

vi.stubGlobal("React", React);

// What a packet reads of the subagents' transcripts, by the walk that reads it: the latest work,
// whether one waits on an answer, and how its thread groups.
const reads = vi.hoisted(() => ({
  counts: { work: 0, lookups: 0, prompts: 0 },
  isChildPart(value: unknown) {
    if (typeof value !== "object" || value === null) return false;
    const sessionID = (value as Record<string, unknown>).sessionID;
    return typeof sessionID === "string" && sessionID.startsWith("child-");
  },
}));

vi.mock("./work-summary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./work-summary")>();
  return {
    ...actual,
    arenaPartIsWork: (part: unknown) => {
      if (reads.isChildPart(part)) reads.counts.work += 1;
      return actual.arenaPartIsWork(part);
    },
  };
});
vi.mock("./subagents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagents")>();
  return {
    ...actual,
    projectArenaSessions: (...args: Parameters<typeof actual.projectArenaSessions>) => {
      const sessions = actual.projectArenaSessions(...args);
      // The thread looks a part up here to find the subagent it opens.
      const byTask = new Map(sessions.byTask);
      const get = byTask.get.bind(byTask);
      byTask.get = (part: unknown) => {
        if (reads.isChildPart(part)) reads.counts.lookups += 1;
        return get(part);
      };
      return { ...sessions, byTask };
    },
  };
});
vi.mock("./prompt-images", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./prompt-images")>();
  return {
    ...actual,
    arenaUserMessageContent: (...args: Parameters<typeof actual.arenaUserMessageContent>) => {
      if (args[0].startsWith("child-")) reads.counts.prompts += 1;
      return actual.arenaUserMessageContent(...args);
    },
  };
});
vi.mock("./assistant-message", () => ({ ArenaAssistantMessage: () => null }));
vi.mock("@/components/message", () => ({
  EXPANDABLE_BADGE_DETAIL_INSET: 13,
  ExpandableBadge: ({
    testID,
    label,
    secondaryLabel,
  }: {
    testID: string;
    label: string;
    secondaryLabel?: string;
  }) => (
    <div data-testid={testID}>
      {label}
      {secondaryLabel ? ` ${secondaryLabel}` : ""}
    </div>
  ),
  ToolCall: () => null,
  UserMessage: () => null,
}));
vi.mock("@/components/question-form-card", () => ({ QuestionFormCard: () => null }));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("./permission", () => ({
  ArenaPermissionCard: () => null,
  arenaPendingPermissions: () => [],
}));
vi.mock("./task-progress-card", () => ({ ArenaTaskProgressCard: () => null }));
vi.mock("./prompt-attachment-pills", () => ({ arenaMessageAttachmentPills: () => [] }));
vi.mock("./run-turns", () => ({
  ArenaMessageAnchor: ({ children }: { children: React.ReactNode }) => children,
  useArenaPauseFollow: () => null,
}));

import { ArenaRunThread } from "./run-thread";

const SUBAGENTS = 50;
// Two calls a step: 100 parts in each subagent's transcript.
const CHILD_STEPS = 50;
const WORKTREE = "/tmp/b";

function childCall(child: string, step: number, tool: "read" | "bash") {
  const id = `${child}-${tool}-${step}`;
  const input =
    tool === "read" ? { filePath: `${WORKTREE}/${id}.ts` } : { command: `npm test -- ${id}` };
  return {
    id,
    callID: id,
    sessionID: child,
    messageID: `${child}-m-${step}`,
    type: "tool",
    tool,
    state: { status: "completed", input, output: "ok" },
  };
}

/** A running side that delegated to many subagents, each deep into its own work. */
function delegatingRun(): ArenaRun {
  const messages: unknown[] = [{ id: "prompt", role: "user", sessionID: "session-b" }];
  const parts: Record<string, unknown[]> = {
    prompt: [{ id: "prompt-text", type: "text", text: "Fix the build" }],
  };
  for (let index = 0; index < SUBAGENTS; index += 1) {
    const child = `child-${index}`;
    messages.push({ id: `m-${index}`, role: "assistant", sessionID: "session-b" });
    parts[`m-${index}`] = [
      { id: `t-${index}`, type: "text", text: `Delegating job ${index}` },
      {
        id: `task-${index}`,
        callID: `task-${index}`,
        type: "tool",
        tool: "task",
        state: {
          status: "running",
          input: { description: `Job ${index}` },
          metadata: { sessionId: child },
        },
      },
    ];
    messages.push({ id: `${child}-prompt`, role: "user", sessionID: child });
    parts[`${child}-prompt`] = [
      { id: `${child}-prompt-text`, sessionID: child, type: "text", text: `Do job ${index}` },
    ];
    for (let step = 0; step < CHILD_STEPS; step += 1) {
      messages.push({ id: `${child}-m-${step}`, role: "assistant", sessionID: child });
      parts[`${child}-m-${step}`] = [
        childCall(child, step, "read"),
        childCall(child, step, "bash"),
      ];
    }
  }
  messages.push({ id: "m-last", role: "assistant", sessionID: "session-b" });
  parts["m-last"] = [{ id: "t-last", type: "text", text: "Writing" }];
  return {
    id: "run-b",
    side: "b",
    sessionID: "session-b",
    descendantSessionIDs: [],
    worktree: WORKTREE,
    worktreeName: "b",
    worktreeActive: true,
    runState: "pending",
    durationMs: 10,
    selectable: false,
    applicable: false,
    canRetry: false,
    startedAt: "2026-12-06T12:00:00.000Z",
    promptMessageID: "prompt",
    messages,
    parts,
  } as ArenaRun;
}

function battle(run: ArenaRun): ArenaSnapshot {
  return {
    chat: { id: "chat", status: "battle_active" },
    turn: { id: "turn", index: 0, state: "running", prompt: "Fix the build" },
    runs: [run],
  } as unknown as ArenaSnapshot;
}

function only(snapshot: ArenaSnapshot): ArenaRun {
  const run = snapshot.runs[0];
  if (!run) throw new Error("The battle has no run");
  return run;
}

function clearReads() {
  reads.counts.work = 0;
  reads.counts.lookups = 0;
  reads.counts.prompts = 0;
}

beforeEach(clearReads);
afterEach(cleanup);

describe("a running pane with many subagents taking a packet", () => {
  it("reads each subagent's latest call rather than its whole transcript", () => {
    let snapshot = battle(delegatingRun());
    const view = render(<ArenaRunThread run={only(snapshot)} />);
    const rows = view.getAllByTestId("arena-subagent");
    expect(rows).toHaveLength(SUBAGENTS);
    expect(
      within(rows[7] as HTMLElement).getByTestId("arena-subagent-latest").textContent,
    ).toContain(`npm test -- child-7-bash-${CHILD_STEPS - 1}`);

    clearReads();
    snapshot = applyArenaChanges(snapshot, [
      {
        kind: "text",
        runId: "run-b",
        messageId: "m-last",
        partId: "t-last",
        offset: "Writing".length,
        text: " the fix",
      },
    ]);
    act(() => view.rerender(<ArenaRunThread run={only(snapshot)} />));

    // Every subagent row is drawn again, and each reads only the call it shows.
    expect(reads.counts).toEqual({ work: SUBAGENTS, lookups: 0, prompts: 0 });
    expect(
      within(view.getAllByTestId("arena-subagent")[7] as HTMLElement).getByTestId(
        "arena-subagent-latest",
      ).textContent,
    ).toContain(`npm test -- child-7-bash-${CHILD_STEPS - 1}`);
  });

  it("shows the last summary written for a subagent's compaction", () => {
    const view = render(<ArenaRunThread run={compactedRun("child-0")} />);
    const row = view.getAllByTestId("arena-subagent")[0] as HTMLElement;
    expect(within(row).getByTestId("arena-subagent-latest").textContent).toBe("Context compacted");
  });
});

/** The run, with one subagent ending on a compaction whose first summary failed and second did not. */
function compactedRun(child: string): ArenaRun {
  const run = delegatingRun();
  return {
    ...run,
    messages: [
      ...(run.messages ?? []),
      { id: `${child}-compact`, role: "user", sessionID: child },
      {
        id: `${child}-failed`,
        role: "assistant",
        sessionID: child,
        parentID: `${child}-compact`,
        summary: true,
        error: { name: "APIError" },
      },
      {
        id: `${child}-summary`,
        role: "assistant",
        sessionID: child,
        parentID: `${child}-compact`,
        summary: true,
        time: { completed: 1 },
      },
    ],
    parts: { ...run.parts, [`${child}-compact`]: [{ type: "compaction", auto: true }] },
  };
}
