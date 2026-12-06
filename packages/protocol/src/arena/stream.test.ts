import { describe, expect, it } from "vitest";
import { applyArenaChanges, ArenaStreamMismatch, reconcileArenaSnapshot } from "./stream.js";
import { ArenaSnapshotSchema, type ArenaRun, type ArenaSnapshot } from "./rpc-schemas.js";

function fixture() {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "canonical",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    history: [],
    events: [],
    runs: ["a", "b"].map((side) => ({
      id: side,
      side,
      sessionID: side,
      descendantSessionIDs: [],
      worktree: "/tmp/" + side,
      worktreeName: side,
      worktreeActive: true,
      runState: "pending",
      durationMs: null,
      selectable: false,
      applicable: false,
      canRetry: false,
      messages: [{ id: "m", sessionID: side, role: "assistant" }],
      parts: { m: [{ id: "p", messageID: "m", sessionID: side, type: "text", text: "hello" }] },
    })),
  });
}

describe("Arena push changes", () => {
  it("appends text at its expected position without replacing the other run", () => {
    const before = fixture();
    const after = applyArenaChanges(before, [
      { kind: "text", runId: "a", messageId: "m", partId: "p", offset: 5, text: " world" },
    ]);
    expect(after.runs[0].parts?.m[0]).toEqual({
      id: "p",
      messageID: "m",
      sessionID: "a",
      type: "text",
      text: "hello world",
    });
    expect(after.runs[1]).toBe(before.runs[1]);
    expect(after.runs[0].messages).toBe(before.runs[0].messages);
    expect(before.runs[0].parts?.m[0]).toMatchObject({ text: "hello" });
  });
  it("requires resynchronization instead of dropping a missing text range", () => {
    expect(() =>
      applyArenaChanges(fixture(), [
        { kind: "text", runId: "a", messageId: "m", partId: "p", offset: 9, text: "!" },
      ]),
    ).toThrow(ArenaStreamMismatch);
  });
  it("upserts final parts and removes messages together with their parts", () => {
    const after = applyArenaChanges(fixture(), [
      {
        kind: "part",
        runId: "a",
        part: { id: "p", messageID: "m", sessionID: "a", type: "text", text: "complete" },
      },
      { kind: "remove_message", runId: "b", messageId: "m" },
    ]);
    expect(after.runs[0].parts?.m).toHaveLength(1);
    expect(after.runs[0].parts?.m[0]).toMatchObject({ text: "complete" });
    expect(after.runs[1].messages).toEqual([]);
    expect(after.runs[1].parts).toEqual({});
  });
  it("preserves transcripts when state changes and rejects a different run session", () => {
    const before = fixture();
    const state = {
      ...before,
      runs: before.runs.map((run) =>
        Object.assign({}, run, {
          messages: undefined,
          parts: undefined,
          runState: "complete" as const,
        }),
      ),
    };
    const after = applyArenaChanges(before, [{ kind: "state", snapshot: state }]);
    expect(after.runs[0].parts).toBe(before.runs[0].parts);
    expect(after.runs[0].runState).toBe("complete");
    const other = {
      ...state,
      runs: state.runs.map((run) => Object.assign({}, run, { sessionID: "other" })),
    };
    expect(() => applyArenaChanges(before, [{ kind: "state", snapshot: other }])).toThrow(
      ArenaStreamMismatch,
    );
  });
  it("keeps a trimmed thread's note through a state change", () => {
    const fixed = fixture();
    const before = {
      ...fixed,
      runs: fixed.runs.map((run) => Object.assign({}, run, { activityOmitted: 8 })),
    };
    const state = {
      ...fixed,
      runs: fixed.runs.map((run) =>
        Object.assign({}, run, {
          messages: undefined,
          parts: undefined,
          runState: "complete" as const,
        }),
      ),
    };
    const after = applyArenaChanges(before, [{ kind: "state", snapshot: state }]);
    expect(after.runs.map((run) => run.activityOmitted)).toEqual([8, 8]);
    expect(after.runs[0].runState).toBe("complete");
    expect(after.runs[0].messages).toBe(before.runs[0].messages);
  });
  it("merges descendant activity into its assigned run before the descendant list catches up", () => {
    const before = fixture();
    const after = applyArenaChanges(before, [
      {
        kind: "message",
        runId: "a",
        message: { id: "child", sessionID: "descendant", role: "assistant" },
      },
      {
        kind: "part",
        runId: "a",
        part: {
          id: "child-part",
          messageID: "child",
          sessionID: "descendant",
          type: "text",
          text: "",
        },
      },
      {
        kind: "text",
        runId: "a",
        messageId: "child",
        partId: "child-part",
        offset: 0,
        text: "Working",
      },
    ]);
    expect(after.runs[0].messages?.at(-1)).toMatchObject({ id: "child", sessionID: "descendant" });
    expect(after.runs[0].parts?.child[0]).toMatchObject({ text: "Working" });
    expect(after.runs[1]).toBe(before.runs[1]);
  });
});

function toolPart(sessionID: string, step: number, state: Record<string, unknown> = {}) {
  return {
    id: `m${step}-tool`,
    messageID: `m${step}`,
    sessionID,
    type: "tool",
    tool: "read",
    state: {
      status: "completed",
      input: { filePath: `/f${step}` },
      output: "x".repeat(40),
      ...state,
    },
  };
}

/** A battle whose sides each worked `steps` steps: one assistant message with a tool and a text part. */
function battle(steps: number) {
  const snapshot = fixture();
  snapshot.history = [
    { id: "h1", index: 1, state: "complete", createdAt: "t", updatedAt: "t" },
    { id: "h2", index: 2, state: "complete", createdAt: "t", updatedAt: "t" },
  ];
  snapshot.runs = snapshot.runs.map((run) => {
    const messages = [];
    const parts: Record<string, unknown[]> = {};
    for (let step = 0; step < steps; step++) {
      const id = `m${step}`;
      messages.push({ id, sessionID: run.sessionID, role: "assistant", time: { created: step } });
      parts[id] = [
        toolPart(run.sessionID, step),
        { id: `${id}-text`, messageID: id, sessionID: run.sessionID, type: "text", text: "ok" },
      ];
    }
    return { ...run, messages, parts };
  });
  return snapshot;
}

function setPart(run: ArenaRun, messageId: string, index: number, part: unknown) {
  const list = [...(run.parts?.[messageId] ?? [])];
  list[index] = part;
  run.parts = { ...run.parts, [messageId]: list };
}

/** How many message and part objects of `next` are not the ones `previous` held. */
function rebuilt(previous: ArenaSnapshot, next: ArenaSnapshot) {
  const kept = new Set<unknown>();
  for (const run of previous.runs) {
    for (const message of run.messages ?? []) kept.add(message);
    for (const list of Object.values(run.parts ?? {})) for (const part of list) kept.add(part);
  }
  let count = 0;
  for (const run of next.runs) {
    for (const message of run.messages ?? []) if (!kept.has(message)) count++;
    for (const list of Object.values(run.parts ?? {}))
      for (const part of list) if (!kept.has(part)) count++;
  }
  return count;
}

const clone = (snapshot: ArenaSnapshot): ArenaSnapshot => JSON.parse(JSON.stringify(snapshot));

describe("reconcileArenaSnapshot", () => {
  it("keeps every object of a resnapshot that repeats what is on screen", () => {
    const shown = battle(2_000);
    const fresh = clone(shown);
    expect(rebuilt(shown, fresh)).toBe(12_000);
    const reconciled = reconcileArenaSnapshot(shown, fresh);
    expect(rebuilt(shown, reconciled)).toBe(0);
    expect(reconciled).toBe(shown);
  });

  it("replaces only what changed, and the result equals the fresh snapshot", () => {
    const shown = battle(3);
    const fresh = clone(shown);
    const [a, b] = fresh.runs;
    const failed = toolPart("a", 1, { status: "error" });
    setPart(a, "m1", 0, failed);
    a.lastEventAt = "later";
    fresh.history[1].updatedAt = "later";
    const reconciled = reconcileArenaSnapshot(shown, fresh);
    expect(reconciled).toStrictEqual(fresh);
    expect(rebuilt(shown, reconciled)).toBe(1);
    expect(reconciled.runs[0].parts?.m1[0]).toBe(failed);
    expect(reconciled.runs[0].parts?.m1[1]).toBe(shown.runs[0].parts?.m1[1]);
    expect(reconciled.runs[0].parts?.m0).toBe(shown.runs[0].parts?.m0);
    expect(reconciled.runs[0].messages).toBe(shown.runs[0].messages);
    expect(reconciled.runs[1]).toBe(shown.runs[1]);
    expect(b).not.toBe(shown.runs[1]);
    expect(reconciled.history[0]).toBe(shown.history[0]);
    expect(reconciled.history[1]).toBe(fresh.history[1]);
    expect(reconciled.chat).toBe(shown.chat);
  });

  it("follows messages by ID when the oldest are trimmed away", () => {
    const shown = battle(4);
    const fresh = clone(shown);
    const run = fresh.runs[0];
    run.messages = run.messages?.slice(1);
    delete run.parts?.m0;
    run.activityOmitted = 1;
    const reconciled = reconcileArenaSnapshot(shown, fresh);
    expect(reconciled).toStrictEqual(fresh);
    expect(rebuilt(shown, reconciled)).toBe(0);
    expect(reconciled.runs[0].messages?.[0]).toBe(shown.runs[0].messages?.[1]);
    expect(reconciled.runs[0].parts?.m3).toBe(shown.runs[0].parts?.m3);
  });

  it.each([
    ["key order", { filePath: "/f0", offset: 1 }, { offset: 1, filePath: "/f0" }],
    ["a number as text", { filePath: "/f0", offset: "1" }, { filePath: "/f0", offset: 1 }],
    ["a missing field", { filePath: "/f0" }, { filePath: "/f0", offset: undefined }],
    ["a date", { at: new Date(1) }, { at: new Date(2) }],
  ])("never keeps a part that differs by %s", (_difference, shownInput, freshInput) => {
    const shown = battle(1);
    setPart(shown.runs[0], "m0", 0, toolPart("a", 0, { input: shownInput }));
    const fresh = battle(1);
    const freshTool = toolPart("a", 0, { input: freshInput });
    setPart(fresh.runs[0], "m0", 0, freshTool);
    const reconciled = reconcileArenaSnapshot(shown, fresh);
    expect(reconciled.runs[0].parts?.m0[0]).toBe(freshTool);
    expect(reconciled.runs[0].parts?.m0[1]).toBe(shown.runs[0].parts?.m0[1]);
  });

  it("replaces a part too large to compare instead of walking it", () => {
    const shown = battle(1);
    const lines = Array.from({ length: 30_000 }, (_, line) => ({ line }));
    setPart(shown.runs[0], "m0", 0, toolPart("a", 0, { metadata: { lines } }));
    const fresh = clone(shown);
    const reconciled = reconcileArenaSnapshot(shown, fresh);
    expect(reconciled).toStrictEqual(fresh);
    expect(reconciled.runs[0].parts?.m0[0]).toBe(fresh.runs[0].parts?.m0[0]);
    expect(reconciled.runs[0].parts?.m0[1]).toBe(shown.runs[0].parts?.m0[1]);
  });
});

describe("Arena state changes", () => {
  /** The control state the engine sends: the same snapshot without threads, decoded afresh. */
  function control(snapshot: ArenaSnapshot): ArenaSnapshot {
    const state = clone(snapshot);
    for (const run of state.runs) {
      delete run.messages;
      delete run.parts;
    }
    return state;
  }

  it("keeps history, turn and chat when a state change leaves them alone", () => {
    const before = battle(2);
    before.turn = {
      id: "turn",
      index: 3,
      state: "running",
      prompt: "hello",
      baseSHA: "sha",
      comparisonState: "pending",
      canVote: false,
      canTie: false,
      canDiscardBattle: false,
      canResumeBattle: false,
      canRetryResolution: false,
      revealed: false,
      createdAt: "t",
      updatedAt: "t",
    };
    const state = control(before);
    state.runs[0].lastEventAt = "later";
    const after = applyArenaChanges(before, [{ kind: "state", snapshot: state }]);
    expect(after.runs[0].lastEventAt).toBe("later");
    expect(after.history).toBe(before.history);
    expect(after.turn).toBe(before.turn);
    expect(after.chat).toBe(before.chat);
    expect(after.environment).toBe(before.environment);
    expect(after.runs[1]).toBe(before.runs[1]);
    expect(after.runs[0].parts).toBe(before.runs[0].parts);

    const changed = control(after);
    changed.history[1].updatedAt = "later";
    const next = applyArenaChanges(after, [{ kind: "state", snapshot: changed }]);
    expect(next.history[0]).toBe(after.history[0]);
    expect(next.history[1]).toStrictEqual(changed.history[1]);
    expect(next.turn).toBe(after.turn);
    expect(applyArenaChanges(next, [{ kind: "state", snapshot: control(next) }])).toBe(next);
  });
});
