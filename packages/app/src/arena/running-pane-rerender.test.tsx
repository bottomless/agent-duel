/**
 * @vitest-environment jsdom
 */
import React, { useCallback } from "react";
import { act, cleanup, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { applyArenaChanges, type ArenaChange } from "@getpaseo/protocol/arena/stream";
import type { ArenaPendingPermission, ArenaPermissionReply } from "./permission";
import type { ArenaPendingQuestion } from "./question";

vi.stubGlobal("React", React);

// What a packet draws again: texts by their key, tool rows by their part, work rows by their label.
const drawn = vi.hoisted(() => ({
  texts: [] as string[],
  tools: [] as string[],
  badges: [] as string[],
}));

vi.mock("./assistant-message", () => ({
  ArenaAssistantMessage: ({ occurrenceKey }: { occurrenceKey: string }) => {
    drawn.texts.push(occurrenceKey);
    return null;
  },
}));
// A tool row reads its full part on every render, so this counts the rows drawn again.
vi.mock("./full-tool-part", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./full-tool-part")>();
  const onOpenedChange = () => {};
  return {
    ...actual,
    useFullToolPart: (part: Record<string, unknown>) => {
      drawn.tools.push(String(part.id));
      return { part, onOpenedChange };
    },
  };
});
vi.mock("@/components/message", async () => {
  const { memo } = await import("react");
  return {
    EXPANDABLE_BADGE_DETAIL_INSET: 13,
    // The real badge is memoized, so this one is too: it counts what the real one draws again.
    ExpandableBadge: memo(function ExpandableBadge({
      testID,
      label,
      secondaryLabel,
      isExpanded,
      onToggle,
      renderDetails,
    }: {
      testID: string;
      label: string;
      secondaryLabel?: string;
      isExpanded: boolean;
      onToggle?: () => void;
      renderDetails?: () => React.ReactNode;
    }) {
      drawn.badges.push(`${testID}:${label}`);
      return (
        <div data-testid={testID}>
          <button type="button" onClick={onToggle}>
            {label}
          </button>
          {secondaryLabel ? ` ${secondaryLabel}` : ""}
          {isExpanded ? renderDetails?.() : null}
        </div>
      );
    }),
    ToolCall: () => null,
    UserMessage: () => null,
  };
});
vi.mock("@/components/question-form-card", () => ({
  QuestionFormCard: () => <div data-testid="pending-question" />,
}));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
// The real pending list, read from the run; the card answers once when pressed.
vi.mock("./permission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./permission")>();
  const { useCallback: useCardCallback } = await import("react");
  function ArenaPermissionCard({
    permission,
    onRespond,
  }: {
    permission: ArenaPendingPermission;
    onRespond: (permission: ArenaPendingPermission, response: ArenaPermissionReply) => void;
  }) {
    const allowOnce = useCardCallback(() => onRespond(permission, "once"), [onRespond, permission]);
    return <button type="button" data-testid="pending-permission" onClick={allowOnce} />;
  }
  return { ...actual, ArenaPermissionCard };
});
vi.mock("./task-progress-card", () => ({ ArenaTaskProgressCard: () => null }));
vi.mock("./prompt-attachment-pills", () => ({ arenaMessageAttachmentPills: () => [] }));
vi.mock("./run-turns", () => ({
  ArenaMessageAnchor: ({ children }: { children: React.ReactNode }) => children,
  useArenaPauseFollow: () => null,
}));

import { ArenaRunThread } from "./run-thread";

const STEPS = 2_000;
const WORKTREE = "/tmp/b";

function bash(id: string) {
  return {
    id,
    callID: id,
    type: "tool",
    tool: "bash",
    state: { status: "completed", input: { command: `npm test -- ${id}` }, output: "ok" },
  };
}

function read(id: string) {
  return {
    id,
    callID: id,
    type: "tool",
    tool: "read",
    state: { status: "completed", input: { filePath: `${WORKTREE}/${id}.ts` }, output: "x" },
  };
}

/**
 * A running side deep into its work: each step is a short update and its calls, one call drawn as
 * itself or two in a group row, and the last step is the update it is writing now.
 */
function longRun(): ArenaRun {
  const messages: unknown[] = [{ id: "prompt", role: "user", sessionID: "session-b" }];
  const parts: Record<string, unknown[]> = {
    prompt: [{ id: "prompt-text", type: "text", text: "Fix the build" }],
  };
  for (let step = 0; step < STEPS; step += 1) {
    const id = `m-${step}`;
    messages.push({ id, role: "assistant", sessionID: "session-b" });
    const text = { id: `t-${step}`, type: "text", text: `Step ${step}` };
    if (step === STEPS - 1) parts[id] = [{ ...text, text: "Writing" }];
    else if (step % 2 === 0) parts[id] = [text, bash(`bash-${step}`)];
    else parts[id] = [text, read(`read-${step}`), bash(`bash-${step}`)];
  }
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

const respond = vi.fn();

// The battle pane binds its answer handlers to the run, so every packet hands the thread new ones.
function Pane({ run }: { run: ArenaRun }) {
  const onQuestionResponse = useCallback(
    (question: ArenaPendingQuestion, response: AgentPermissionResponse) =>
      respond(run, question, response),
    [run],
  );
  const onPermissionResponse = useCallback(
    (permission: ArenaPendingPermission, response: ArenaPermissionReply) =>
      respond(run, permission, response),
    [run],
  );
  return (
    <ArenaRunThread
      run={run}
      onQuestionResponse={onQuestionResponse}
      onPermissionResponse={onPermissionResponse}
    />
  );
}

function pane(run: ArenaRun) {
  return <Pane run={run} />;
}

function clearDrawn() {
  drawn.texts.length = 0;
  drawn.tools.length = 0;
  drawn.badges.length = 0;
}

beforeEach(clearDrawn);
afterEach(cleanup);

describe("a running pane taking a packet", () => {
  it("draws only the rows of the update the packet changed", () => {
    let snapshot = battle(longRun());
    const view = render(pane(only(snapshot)));
    expect(drawn.texts).toHaveLength(STEPS);
    expect(drawn.tools).toHaveLength(STEPS / 2);
    expect(drawn.badges).toHaveLength(STEPS / 2 - 1);

    clearDrawn();
    snapshot = applyArenaChanges(snapshot, [
      {
        kind: "text",
        runId: "run-b",
        messageId: `m-${STEPS - 1}`,
        partId: `t-${STEPS - 1}`,
        offset: "Writing".length,
        text: " the fix",
      },
    ]);
    act(() => view.rerender(pane(only(snapshot))));

    expect({
      texts: drawn.texts.length,
      tools: drawn.tools.length,
      badges: drawn.badges.length,
    }).toEqual({ texts: 1, tools: 0, badges: 0 });
    expect(drawn.texts).toEqual([`run-b:m-${STEPS - 1}:0`]);
  });

  it("still draws a changed call inside a group the reader opened", () => {
    let snapshot = battle(longRun());
    const view = render(pane(only(snapshot)));
    const group = view.getAllByTestId("arena-activity-group")[0];
    if (!group) throw new Error("The run drew no group");
    act(() => within(group).getByRole("button").click());
    expect(drawn.tools.slice(-2)).toEqual(["read-1", "bash-1"]);

    clearDrawn();
    snapshot = applyArenaChanges(snapshot, [
      {
        kind: "part",
        runId: "run-b",
        part: {
          ...bash("bash-1"),
          messageID: "m-1",
          sessionID: "session-b",
          state: { ...bash("bash-1").state, output: "ok again" },
        },
      },
    ]);
    act(() => view.rerender(pane(only(snapshot))));

    expect(drawn.tools).toEqual(["bash-1"]);
    expect(drawn.badges).toHaveLength(1);
    expect(drawn.texts).toEqual([]);
  });

  it("leaves an earlier exchange's folded row alone while a follow-up streams", () => {
    const first = longRun();
    const run: ArenaRun = {
      ...first,
      messages: [
        ...(first.messages ?? []),
        { id: "follow-up", role: "user", sessionID: "session-b" },
        { id: "m-reply", role: "assistant", sessionID: "session-b", parentID: "follow-up" },
      ],
      parts: {
        ...first.parts,
        [`m-${STEPS - 1}`]: [{ id: `t-${STEPS - 1}`, type: "text", text: "The build passes." }],
        "follow-up": [{ id: "follow-up-text", type: "text", text: "Now the docs" }],
        "m-reply": [{ id: "reply-text", type: "text", text: "Reading" }],
      },
    };
    let snapshot = battle(run);
    const view = render(pane(only(snapshot)));
    expect(view.getAllByTestId("arena-earlier-activity")).toHaveLength(1);

    clearDrawn();
    snapshot = applyArenaChanges(snapshot, [
      {
        kind: "text",
        runId: "run-b",
        messageId: "m-reply",
        partId: "reply-text",
        offset: "Reading".length,
        text: " the docs",
      },
    ]);
    act(() => view.rerender(pane(only(snapshot))));

    expect(drawn).toEqual({ texts: ["run-b:m-reply:0"], tools: [], badges: [] });
  });

  it("turns an unchanged question call into its form when the question arrives", () => {
    const run = longRun();
    const ask = {
      id: "ask",
      callID: "ask",
      type: "tool",
      tool: "question",
      state: { status: "running", input: {} },
    };
    let snapshot = battle({
      ...run,
      messages: [
        ...(run.messages ?? []),
        { id: "m-ask", role: "assistant", sessionID: "session-b" },
      ],
      parts: { ...run.parts, "m-ask": [ask] },
    });
    const view = render(pane(only(snapshot)));
    expect(view.queryByTestId("pending-question")).toBeNull();

    const { messages: _messages, parts: _parts, ...state } = only(snapshot);
    const change: ArenaChange = {
      kind: "state",
      snapshot: {
        ...snapshot,
        runs: [
          {
            ...state,
            questions: [
              {
                id: "question",
                tool: { callID: "ask" },
                questions: [{ question: "Which scope?", header: "Scope", options: [] }],
              },
            ],
          },
        ],
      },
    };
    snapshot = applyArenaChanges(snapshot, [change]);
    expect(only(snapshot).parts?.["m-ask"]?.[0]).toBe(ask);
    act(() => view.rerender(pane(only(snapshot))));

    expect(view.getByTestId("pending-question")).toBeTruthy();
  });

  it("turns an unchanged call into its permission card when the permission arrives", () => {
    const run = longRun();
    const edit = {
      id: "edit",
      callID: "edit",
      type: "tool",
      tool: "edit",
      state: { status: "running", input: { filePath: `${WORKTREE}/src/app.ts` } },
    };
    let snapshot = battle({
      ...run,
      messages: [
        ...(run.messages ?? []),
        { id: "m-edit", role: "assistant", sessionID: "session-b" },
      ],
      parts: { ...run.parts, "m-edit": [edit] },
    });
    const view = render(pane(only(snapshot)));
    expect(view.queryByTestId("pending-permission")).toBeNull();
    expect(drawn.tools).toContain("edit");

    const { messages: _messages, parts: _parts, ...state } = only(snapshot);
    const change: ArenaChange = {
      kind: "state",
      snapshot: {
        ...snapshot,
        runs: [
          {
            ...state,
            permissions: [
              {
                id: "permission",
                permission: "edit",
                patterns: ["src/app.ts"],
                tool: { callID: "edit" },
              },
            ],
          },
        ],
      },
    };
    snapshot = applyArenaChanges(snapshot, [change]);
    expect(only(snapshot).parts?.["m-edit"]?.[0]).toBe(edit);
    clearDrawn();
    act(() => view.rerender(pane(only(snapshot))));

    // The call waiting on the answer draws as the card, not as its tool row.
    expect(drawn.tools).not.toContain("edit");
    act(() => view.getByTestId("pending-permission").click());
    expect(respond).toHaveBeenCalledWith(
      only(snapshot),
      { id: "permission", permission: "edit", patterns: ["src/app.ts"], toolCallId: "edit" },
      "once",
    );
  });

  it("keeps a subagent's row moving while its own parts stream", () => {
    const run = longRun();
    const task = {
      id: "task",
      callID: "task",
      type: "tool",
      tool: "task",
      state: {
        status: "running",
        input: { description: "Find vote storage" },
        metadata: { sessionId: "child" },
      },
    };
    let snapshot = battle({
      ...run,
      messages: [
        ...(run.messages ?? []),
        { id: "m-task", role: "assistant", sessionID: "session-b" },
        { id: "child-work", role: "assistant", sessionID: "child" },
      ],
      parts: {
        ...run.parts,
        "m-task": [task],
        "child-work": [{ ...read("child-read"), messageID: "child-work", sessionID: "child" }],
      },
    });
    const view = render(pane(only(snapshot)));
    const latest = () =>
      within(view.getByTestId("arena-subagent")).getByTestId("arena-subagent-latest");
    expect(latest().textContent).not.toContain("npm test -- child-bash");

    snapshot = applyArenaChanges(snapshot, [
      {
        kind: "part",
        runId: "run-b",
        part: {
          ...bash("child-bash"),
          messageID: "child-work",
          sessionID: "child",
          state: { status: "running", input: { command: "npm test -- child-bash" } },
        },
      },
    ]);
    expect(only(snapshot).parts?.["m-task"]?.[0]).toBe(task);
    act(() => view.rerender(pane(only(snapshot))));

    expect(latest().textContent).toContain("npm test -- child-bash");
  });
});
