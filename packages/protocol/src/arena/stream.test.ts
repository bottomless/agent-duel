import { describe, expect, it } from "vitest";
import {
  applyArenaChanges,
  ArenaStreamMismatch,
  mergeArenaAnswer,
  reconcileArenaSnapshot,
  type ArenaChange,
} from "./stream.js";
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

describe("a packet of many changes", () => {
  type RunChange = Exclude<ArenaChange, { kind: "state" }>;

  function text(runId: string, step: number, offset: number, more: string): RunChange {
    return {
      kind: "text",
      runId,
      messageId: `m${step}`,
      partId: `m${step}-text`,
      offset,
      text: more,
    };
  }

  const ids = (run: ArenaRun) =>
    (run.messages ?? []).map((message) => (message as { id: string }).id);

  /** Text, part, message and removal changes across both runs, several on the same part. */
  function packet(): RunChange[] {
    const changes: RunChange[] = [];
    for (let step = 100; step < 110; step++) {
      changes.push(text("a", step, 2, " and"), text("a", step, 6, " more"));
      changes.push({ kind: "part", runId: "a", part: toolPart("a", step, { status: "error" }) });
    }
    for (let step = 4_000; step < 4_004; step++) {
      const id = `m${step}`;
      changes.push({ kind: "message", runId: "a", message: { id, sessionID: "a" } });
      changes.push({
        kind: "part",
        runId: "a",
        part: { id: `${id}-text`, messageID: id, sessionID: "a", type: "text", text: "" },
      });
      changes.push(text("a", step, 0, "new"), text("a", step, 3, " work"));
    }
    changes.push({ kind: "remove_part", runId: "a", messageId: "m200", partId: "m200-tool" });
    changes.push({ kind: "remove_message", runId: "a", messageId: "m201" });
    changes.push({ kind: "remove_message", runId: "a", messageId: "m4003" });
    changes.push(text("b", 7, 2, "!"), text("b", 7, 3, "!"));
    return changes;
  }

  it("matches applying the changes one at a time and leaves the input and packet alone", () => {
    const before = battle(4_000);
    const changes = packet();
    const input = structuredClone(before);
    const sent = structuredClone(changes);
    const after = applyArenaChanges(before, changes);
    const oneByOne = changes.reduce(
      (current, change) => applyArenaChanges(current, [change]),
      before,
    );
    expect(after).toStrictEqual(oneByOne);
    expect(before).toStrictEqual(input);
    expect(changes).toStrictEqual(sent);
    expect(after.runs[0].parts?.m101[1]).toMatchObject({ text: "ok and more" });
    expect(after.runs[0].parts?.m101[0]).toMatchObject({ state: { status: "error" } });
    expect(after.runs[0].parts?.m200.map((part) => (part as { id: string }).id)).toEqual([
      "m200-text",
    ]);
    expect(after.runs[0].parts?.m4002).toEqual([
      { id: "m4002-text", messageID: "m4002", sessionID: "a", type: "text", text: "new work" },
    ]);
    expect(after.runs[0].parts?.m201).toBeUndefined();
    expect(after.runs[0].parts?.m4003).toBeUndefined();
    expect(ids(after.runs[0])).toEqual([
      ...ids(before.runs[0]).filter((id) => id !== "m201"),
      "m4000",
      "m4001",
      "m4002",
    ]);
    expect(after.runs[1].parts?.m7[1]).toMatchObject({ text: "ok!!" });
    expect(after.runs[0].parts?.m0).toBe(before.runs[0].parts?.m0);
    expect(after.runs[0].parts?.m3999).toBe(before.runs[0].parts?.m3999);
    expect(after.runs[1].parts?.m8).toBe(before.runs[1].parts?.m8);
    expect(after.runs[1].messages).toBe(before.runs[1].messages);
  });

  it("matches applying them one at a time around a state change in the same packet", () => {
    const before = battle(40);
    const state = structuredClone(before);
    for (const run of state.runs) {
      delete run.messages;
      delete run.parts;
    }
    state.runs[0].runState = "complete";
    const changes: ArenaChange[] = [
      text("a", 3, 2, " and"),
      { kind: "state", snapshot: state },
      text("a", 3, 6, " more"),
      { kind: "remove_message", runId: "a", messageId: "m4" },
      { kind: "state", snapshot: structuredClone(state) },
      text("a", 5, 2, "!"),
    ];
    const input = structuredClone(before);
    const after = applyArenaChanges(before, changes);
    const oneByOne = changes.reduce(
      (current, change) => applyArenaChanges(current, [change]),
      before,
    );
    expect(after).toStrictEqual(oneByOne);
    expect(before).toStrictEqual(input);
    expect(after.runs[0].runState).toBe("complete");
    expect(after.runs[0].parts?.m3[1]).toMatchObject({ text: "ok and more" });
    expect(after.runs[0].parts?.m5[1]).toMatchObject({ text: "ok!" });
    expect(after.runs[1]).toBe(before.runs[1]);
  });

  it("leaves the snapshot it was given alone when a change in the packet does not apply", () => {
    const before = battle(40);
    const input = structuredClone(before);
    expect(() =>
      applyArenaChanges(before, [
        text("a", 3, 2, " and"),
        { kind: "remove_message", runId: "a", messageId: "m4" },
        text("a", 5, 9, "!"),
      ]),
    ).toThrow(ArenaStreamMismatch);
    expect(before).toStrictEqual(input);
  });

  it("costs about the same per change in a long thread as in a short one", () => {
    // The engine sends up to 256 changes in one packet. Each step's text grows by one character.
    const changes = Array.from({ length: 256 }, (_, index) =>
      text("a", index % 40, 2 + Math.floor(index / 40), "."),
    );
    const fastest = (snapshot: ArenaSnapshot) => {
      let best = Infinity;
      for (let attempt = 0; attempt < 7; attempt++) {
        const start = performance.now();
        applyArenaChanges(snapshot, changes);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    const short = fastest(battle(40));
    const long = fastest(battle(4_000));
    // Copying the parts record for every change made the long thread hundreds of times slower;
    // copied once, it costs one copy more than the short one.
    expect(long).toBeLessThan(short * 10 + 2);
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

  it("keeps a run a state change touched when a resnapshot repeats it", () => {
    // The daemon parses every frame, which puts a run's fields in schema order: the thread before
    // the live status, permissions and questions.
    const live = battle(3);
    for (const run of live.runs)
      Object.assign(run, { status: "busy", permissions: [], questions: [] });
    const before = ArenaSnapshotSchema.parse(live);
    const state = ArenaSnapshotSchema.parse(control(before));
    state.runs[1].status = "idle";
    const after = applyArenaChanges(before, [{ kind: "state", snapshot: state }]);
    expect(after.runs[1].status).toBe("idle");

    const fresh = ArenaSnapshotSchema.parse(clone(after));
    const reconciled = reconcileArenaSnapshot(after, fresh);
    expect(reconciled.runs[1]).toBe(after.runs[1]);
    expect(reconciled).toBe(after);
  });
});

describe("mergeArenaAnswer", () => {
  /** An action's answer: the battle's controls, decoded afresh, without the contestants' threads. */
  function controls(snapshot: ArenaSnapshot): ArenaSnapshot {
    const answer = clone(snapshot);
    for (const run of answer.runs) {
      delete run.messages;
      delete run.parts;
      delete run.activityOmitted;
    }
    return answer;
  }

  it("keeps the threads on screen and takes the answer's controls", () => {
    const shown = battle(2_000);
    shown.runs[0].activityOmitted = 3;
    const answer = controls(shown);
    answer.runs[0].runState = "complete";
    answer.chat.status = "ready";
    const merged = mergeArenaAnswer(shown, answer);
    expect(rebuilt(shown, merged)).toBe(0);
    expect(merged.runs[0].messages).toBe(shown.runs[0].messages);
    expect(merged.runs[0].parts).toBe(shown.runs[0].parts);
    expect(merged.runs[0].activityOmitted).toBe(3);
    expect(merged.runs[0].runState).toBe("complete");
    expect(merged.chat.status).toBe("ready");
    expect(merged.runs[1]).toBe(shown.runs[1]);
    expect(merged.history).toBe(shown.history);
    expect(mergeArenaAnswer(shown, controls(shown))).toBe(shown);
  });

  it("takes a run whose session changed as the answer has it", () => {
    const shown = battle(2);
    const answer = controls(shown);
    answer.runs[0].sessionID = "retried";
    const merged = mergeArenaAnswer(shown, answer);
    expect(merged.runs[0].messages).toBeUndefined();
    expect(merged.runs[0].sessionID).toBe("retried");
    expect(merged.runs[1].messages).toBe(shown.runs[1].messages);
  });

  it("takes a new battle as the answer has it", () => {
    const shown = battle(2);
    const answer = controls(shown);
    answer.turn = {
      id: "next",
      index: 4,
      state: "creating",
      prompt: "again",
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
    const merged = mergeArenaAnswer(shown, answer);
    expect(merged.runs.every((run) => run.messages === undefined)).toBe(true);
    expect(merged.turn?.id).toBe("next");
  });

  it("shows a thread the answer carries, keeping what did not change", () => {
    const shown = battle(3);
    const answer = clone(shown);
    const removed = answer.runs[0].messages?.pop() as { id: string };
    delete answer.runs[0].parts?.[removed.id];
    const merged = mergeArenaAnswer(shown, answer);
    expect(merged).toStrictEqual(answer);
    expect(rebuilt(shown, merged)).toBe(0);
    expect(merged.runs[1]).toBe(shown.runs[1]);
  });

  it("shows the answer as it is when nothing is on screen", () => {
    const answer = controls(battle(1));
    expect(mergeArenaAnswer(undefined, answer)).toBe(answer);
  });
});
