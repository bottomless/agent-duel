import { describe, expect, it } from "vitest";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  arenaDecisionPhase,
  arenaRunningWaitingSide,
  decisionBarShowsPhase,
  showsArenaDecisionBar,
} from "./decision-state";
import { isArenaBattleOnScreen } from "./summary-anchor";

type TurnState = NonNullable<ArenaSnapshot["turn"]>["state"];
type Turn = NonNullable<ArenaSnapshot["turn"]>;

function run(input: Partial<ArenaRun> = {}): ArenaRun {
  return {
    id: "run-a",
    side: "a",
    sessionID: "session-a",
    descendantSessionIDs: [],
    worktree: "/tmp/a",
    worktreeName: "a",
    worktreeActive: true,
    runState: "pending",
    durationMs: null,
    selectable: false,
    applicable: false,
    ...input,
  };
}

function snapshot(input: {
  state?: TurnState;
  runs?: ArenaRun[];
  turn?: Partial<Turn> | null;
  chatStatus?: ArenaSnapshot["chat"]["status"];
  environment?: ArenaSnapshot["environment"];
}): ArenaSnapshot {
  const turn: Turn = {
    id: "turn-1",
    index: 0,
    state: input.state ?? "running",
    prompt: "make it faster",
    baseSHA: "abc",
    comparisonState: "pending",
    canVote: false,
    canTie: false,
    canDiscardBattle: false,
    canResumeBattle: false,
    canRetry: false,
    canRetryResolution: false,
    revealed: false,
    createdAt: "2026-09-03T10:00:00.000Z",
    updatedAt: "2026-09-03T10:00:00.000Z",
    ...input.turn,
  };
  return {
    chat: {
      id: "chat-1",
      status: input.chatStatus ?? "battle_active",
      canonicalSessionID: "session-canonical",
      canonicalSHA: "abc",
      trunk: { worktreeName: "repository", branch: "main" },
    },
    environment: input.environment ?? {},
    ...(input.turn === null ? {} : { turn }),
    history: [],
    runs: input.runs ?? [
      run({ id: "run-a", side: "a", selectable: true }),
      run({ id: "run-b", side: "b", selectable: true }),
    ],
    events: [],
  };
}

describe("showsArenaDecisionBar", () => {
  it("takes the composer slot while a battle is unresolved", () => {
    expect(showsArenaDecisionBar(snapshot({ state: "running" }))).toBe(true);
    expect(showsArenaDecisionBar(snapshot({ state: "awaiting_vote" }))).toBe(true);
    expect(showsArenaDecisionBar(snapshot({ turn: null }))).toBe(true);
  });

  it("stays while a recorded resolution can still be retried", () => {
    const retryable = snapshot({
      state: "application_failed",
      turn: { resolution: { kind: "vote", vote: "a", appliedSide: "a" }, canRetryResolution: true },
    });
    expect(showsArenaDecisionBar(retryable)).toBe(true);
  });

  it("hands the slot back once the vote is being applied", () => {
    const applying = snapshot({
      state: "applying",
      turn: { resolution: { kind: "vote", vote: "a", appliedSide: "a" } },
    });
    expect(showsArenaDecisionBar(applying)).toBe(false);
    expect(showsArenaDecisionBar(snapshot({ chatStatus: "ready" }))).toBe(false);
    expect(showsArenaDecisionBar(undefined)).toBe(false);
  });
});

describe("arenaDecisionPhase", () => {
  it("prepares while the turn has not arrived or the worktrees are being made", () => {
    expect(arenaDecisionPhase(snapshot({ turn: null }))).toEqual({
      kind: "transitional",
      label: "Preparing workspaces",
      busy: true,
    });
    expect(arenaDecisionPhase(snapshot({ state: "creating" })).kind).toBe("transitional");
    expect(arenaDecisionPhase(snapshot({ state: "worktrees_ready" })).kind).toBe("transitional");
  });

  it("offers stop and early picks while both sides are running", () => {
    const phase = arenaDecisionPhase(snapshot({ state: "running" }));
    expect(phase).toMatchObject({
      kind: "running",
      waitingFor: null,
      canStop: true,
      canPickA: true,
      canPickB: true,
    });
  });

  it("only offers an early pick for a selectable side", () => {
    const phase = arenaDecisionPhase(
      snapshot({
        state: "running",
        runs: [run({ id: "run-a", side: "a" }), run({ id: "run-b", side: "b", selectable: true })],
      }),
    );
    expect(phase).toMatchObject({ kind: "running", canPickA: false, canPickB: true });
  });

  it("offers only stop while files are still copying", () => {
    const phase = arenaDecisionPhase(
      snapshot({ state: "running", turn: { activeOperations: ["copying_environment"] } }),
    );
    expect(phase).toMatchObject({
      kind: "running",
      canStop: true,
      canPickA: false,
      canPickB: false,
    });
  });

  it("names the side still working once the other has settled", () => {
    const phase = arenaDecisionPhase(
      snapshot({
        state: "running",
        runs: [
          run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
          run({ id: "run-b", side: "b", selectable: true }),
        ],
      }),
    );
    expect(phase).toMatchObject({ kind: "running", waitingFor: "b" });
  });

  it("offers Retry for a side that failed while the other still works", () => {
    const phase = arenaDecisionPhase(
      snapshot({
        state: "running",
        turn: { canRetry: true },
        runs: [run({ id: "run-a", side: "a", runState: "error" }), run({ id: "run-b", side: "b" })],
      }),
    );
    expect(phase).toMatchObject({
      kind: "running",
      canPickA: false,
      canPickB: false,
      canRetry: true,
    });
  });

  it("finishes up before the vote opens", () => {
    expect(arenaDecisionPhase(snapshot({ state: "finalizing" }))).toEqual({
      kind: "transitional",
      label: "Finishing up",
      busy: true,
    });
  });

  it("opens the vote for selectable sides", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_vote",
          runs: [
            run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
            run({ id: "run-b", side: "b", runState: "error" }),
          ],
        }),
      ),
    ).toEqual({
      kind: "awaiting_vote",
      canChooseA: true,
      canChooseB: false,
      canTie: false,
      canDiscard: false,
      bothFailed: false,
      canAcceptA: false,
      canAcceptB: false,
      canRetry: false,
      canResume: false,
      failedSide: "b",
    });
  });

  it("offers no Discard when both results can be chosen", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_vote",
          turn: { canDiscardBattle: true, canTie: true },
          runs: [
            run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
            run({ id: "run-b", side: "b", runState: "complete", selectable: true }),
          ],
        }),
      ),
    ).toMatchObject({ kind: "awaiting_vote", canTie: true, canDiscard: false, failedSide: null });
  });

  it("offers Retry and Discard without Tie when both sides failed", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_vote",
          turn: { canDiscardBattle: true, canRetry: true },
          runs: [
            run({ id: "run-a", side: "a", runState: "error" }),
            run({ id: "run-b", side: "b", runState: "error" }),
          ],
        }),
      ),
    ).toEqual({
      kind: "awaiting_vote",
      canChooseA: false,
      canChooseB: false,
      canTie: false,
      canDiscard: true,
      bothFailed: true,
      canAcceptA: false,
      canAcceptB: false,
      canRetry: true,
      canResume: false,
      failedSide: null,
    });
  });

  it("offers Accept for a failed side the engine says can be taken", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_vote",
          turn: { canDiscardBattle: true },
          runs: [
            run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
            run({ id: "run-b", side: "b", runState: "error", canAcceptFailed: true }),
          ],
        }),
      ),
    ).toMatchObject({
      canChooseA: true,
      canChooseB: false,
      canAcceptA: false,
      canAcceptB: true,
      canDiscard: true,
      bothFailed: false,
      failedSide: "b",
    });
  });

  it("offers Retry when the engine's restart cut off the battle", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_vote",
          turn: { canDiscardBattle: true, canResumeBattle: true, canRetry: true },
          runs: [
            run({ id: "run-a", side: "a", runState: "complete", selectable: true }),
            run({ id: "run-b", side: "b", runState: "interrupted" }),
          ],
        }),
      ),
    ).toMatchObject({
      kind: "awaiting_vote",
      canChooseA: false,
      canChooseB: false,
      canDiscard: true,
      canRetry: true,
      canResume: true,
    });
  });

  it("waits while a stop is in flight and exposes discard metadata for stuck stops, then asks what to keep", () => {
    expect(arenaDecisionPhase(snapshot({ state: "stopping" }))).toEqual({
      kind: "transitional",
      label: "Stopping the battle",
      busy: true,
    });
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "stopping",
          turn: {
            canDiscardBattle: true,
            stoppingAt: "2026-09-03T10:01:00.000Z",
            activeOperations: ["stopping_agents"],
          },
        }),
      ),
    ).toEqual({
      kind: "transitional",
      label: "Stopping the battle · Canceling agents",
      busy: true,
      canDiscard: true,
      stoppingAt: "2026-09-03T10:01:00.000Z",
    });
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_stop_resolution",
          runs: [
            run({ id: "run-a", side: "a", runState: "stopped", applicable: true }),
            run({ id: "run-b", side: "b", runState: "stopped" }),
          ],
        }),
      ),
    ).toEqual({
      kind: "awaiting_stop_resolution",
      canKeepA: true,
      canKeepB: false,
      failedA: false,
      failedB: false,
      canRetry: false,
    });
  });

  it("offers Retry when a result could not be saved and nobody stopped the battle", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "awaiting_stop_resolution",
          turn: { canRetry: true },
          runs: [
            run({ id: "run-a", side: "a", runState: "complete", applicable: true }),
            run({ id: "run-b", side: "b", runState: "error" }),
          ],
        }),
      ),
    ).toMatchObject({ kind: "awaiting_stop_resolution", failedB: true, canRetry: true });
  });

  it.each([
    { canKeepA: true, canKeepB: true },
    { canKeepA: true, canKeepB: false },
    { canKeepA: false, canKeepB: true },
    { canKeepA: false, canKeepB: false },
  ])("keeps pending stop choices visible: A=$canKeepA B=$canKeepB", ({ canKeepA, canKeepB }) => {
    const pending = snapshot({
      state: "awaiting_stop_resolution",
      runs: [
        run({ id: "run-a", side: "a", runState: "stopped", applicable: canKeepA }),
        run({ id: "run-b", side: "b", runState: "stopped", applicable: canKeepB }),
      ],
    });

    expect(isArenaBattleOnScreen(pending)).toBe(true);
    expect(showsArenaDecisionBar(pending)).toBe(true);
    expect(arenaDecisionPhase(pending)).toMatchObject({
      kind: "awaiting_stop_resolution",
      canKeepA,
      canKeepB,
    });
  });

  it.each<NonNullable<Turn["resolution"]>>([
    { kind: "stopped", resolution: "apply_a", appliedSide: "a" },
    { kind: "stopped", resolution: "apply_b", appliedSide: "b" },
    { kind: "stopped", resolution: "discard" },
  ])("hides stopped choices after $resolution while the panes remain", (resolution) => {
    const retained = snapshot({
      state: "awaiting_stop_resolution",
      turn: { resolution },
      runs: [
        run({ id: "run-a", side: "a", runState: "stopped", applicable: true }),
        run({ id: "run-b", side: "b", runState: "stopped", applicable: true }),
      ],
    });

    expect(isArenaBattleOnScreen(retained)).toBe(true);
    expect(showsArenaDecisionBar(retained)).toBe(false);
    expect(arenaDecisionPhase(retained)).toEqual({
      kind: "transitional",
      label: "Resolving the battle",
      busy: true,
    });
  });

  it.each<[TurnState, NonNullable<Turn["resolution"]>]>([
    ["awaiting_vote", { kind: "vote", vote: "a", appliedSide: "a" }],
    ["awaiting_vote", { kind: "vote", vote: "b", appliedSide: "b" }],
    ["awaiting_vote", { kind: "vote", vote: "tie", appliedSide: "a" }],
    ["awaiting_vote", { kind: "stopped", resolution: "discard" }],
    ["running", { kind: "early", vote: "a", appliedSide: "a" }],
    ["running", { kind: "early", vote: "b", appliedSide: "b" }],
    ["creation_failed", { kind: "aborted", reason: "setup failed" }],
  ])("hides decisions in %s after recording %j", (state, resolution) => {
    const decided = snapshot({ state, turn: { resolution } });

    expect(showsArenaDecisionBar(decided)).toBe(false);
    expect(arenaDecisionPhase(decided)).toEqual({
      kind: "transitional",
      label: "Resolving the battle",
      busy: true,
    });
  });

  it("offers to finish a saved discard without suggesting there is a winner", () => {
    const pending = snapshot({
      state: "awaiting_vote",
      turn: { resolution: { kind: "stopped", resolution: "discard" }, canRetryResolution: true },
    });
    expect(showsArenaDecisionBar(pending)).toBe(true);
    expect(arenaDecisionPhase(pending)).toEqual({
      kind: "retry_resolution",
      detail: "Battle discarded. Retry to finish cleanup.",
    });
  });

  it("offers to check the decision before promising a winner", () => {
    const pending = snapshot({ state: "running", turn: { canRetryResolution: true } });
    expect(showsArenaDecisionBar(pending)).toBe(true);
    expect(arenaDecisionPhase(pending)).toEqual({
      kind: "retry_resolution",
      detail: "Retry to check whether your choice was saved.",
    });
  });

  it("surfaces a retryable resolution even though the turn is resolved", () => {
    const phase = arenaDecisionPhase(
      snapshot({
        state: "canonicalization_failed",
        turn: {
          resolution: { kind: "vote", vote: "a", appliedSide: "a" },
          canRetryResolution: true,
        },
      }),
    );
    expect(phase.kind).toBe("retry_resolution");
    expect(phase.kind === "retry_resolution" && phase.detail.length > 0).toBe(true);
  });

  it("hands the slot to the composer for every parked promotion", () => {
    // Each renders as a callout above a live composer instead, in the one place callouts live.
    for (const state of ["conflicted", "review", "manual"] as const) {
      const parked = snapshot({
        state: "application_failed",
        turn: {
          resolution: { kind: "vote", vote: "a", appliedSide: "a" },
          canRetryResolution: true,
          gitApplication: { state, conflicts: ["src/api.ts"], review: { items: [], planned: [] } },
        },
      });
      expect(showsArenaDecisionBar(parked)).toBe(false);
    }
  });

  it("keeps the ordinary retry for every other failed application", () => {
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "canonicalization_failed",
          turn: {
            resolution: { kind: "vote", vote: "a", appliedSide: "a" },
            canRetryResolution: true,
            gitApplication: { state: "applied" },
          },
        }),
      ).kind,
    ).toBe("retry_resolution");
  });

  it("reports failures without a spinner and recovery with one", () => {
    expect(arenaDecisionPhase(snapshot({ state: "creation_failed" }))).toEqual({
      kind: "transitional",
      label: "Battle failed to start",
      busy: false,
    });
    expect(arenaDecisionPhase(snapshot({ state: "finalization_failed" }))).toEqual({
      kind: "transitional",
      label: "Battle failed to finish",
      busy: false,
    });
    expect(arenaDecisionPhase(snapshot({ state: "interrupted_recovery" }))).toEqual({
      kind: "transitional",
      label: "Recovering the interrupted battle",
      busy: true,
    });
  });
});

describe("arenaDecisionPhase while the next battle is prepared", () => {
  it("does not infer activity from retained services or an earlier warm-up failure", () => {
    expect(arenaDecisionPhase(snapshot({ state: "creating" }))).toEqual({
      kind: "transitional",
      label: "Preparing workspaces",
      busy: true,
    });
    expect(
      arenaDecisionPhase(
        snapshot({
          state: "creating",
          environment: {
            retainedWinner: {
              runID: "run-a",
              side: "a",
              worktreeName: "generation-1-a",
              state: "stopping",
            },
          },
        }),
      ),
    ).toMatchObject({ kind: "transitional", label: "Preparing workspaces" });
    expect(
      arenaDecisionPhase(
        snapshot({
          turn: null,
          environment: { warmPair: { generation: 2, state: "failed", sides: [] } },
        }),
      ),
    ).toMatchObject({ kind: "transitional", label: "Preparing workspaces" });
  });
});

describe("decisionBarShowsPhase", () => {
  it("keeps the slot for resolution retries and transitions", () => {
    expect(decisionBarShowsPhase({ kind: "retry_resolution", detail: "failed" })).toBe(true);
    expect(decisionBarShowsPhase({ kind: "transitional", label: "Preparing", busy: true })).toBe(
      true,
    );
  });

  it("leaves battle actions to the floating pill", () => {
    expect(decisionBarShowsPhase(arenaDecisionPhase(snapshot({ state: "running" })))).toBe(false);
    expect(decisionBarShowsPhase(arenaDecisionPhase(snapshot({ state: "awaiting_vote" })))).toBe(
      false,
    );
    expect(
      decisionBarShowsPhase(arenaDecisionPhase(snapshot({ state: "awaiting_stop_resolution" }))),
    ).toBe(false);
  });
});

describe("arenaRunningWaitingSide", () => {
  const finishedB = run({ id: "run-b", side: "b", runState: "complete", selectable: true });

  it("names the side still working once the other can be picked early", () => {
    const phase = arenaDecisionPhase(
      snapshot({ state: "running", runs: [run({ id: "run-a", side: "a" }), finishedB] }),
    );
    expect(phase).toMatchObject({ kind: "running", waitingFor: "a", canPickB: true });
    expect(arenaRunningWaitingSide(phase)).toBe("a");
  });

  it("keeps naming a side that finished until its result can be picked", () => {
    // The run settles a moment before the engine saves its result and makes it selectable.
    const settling = arenaDecisionPhase(
      snapshot({
        state: "running",
        runs: [run({ id: "run-a", side: "a", runState: "complete" }), finishedB],
      }),
    );
    expect(arenaRunningWaitingSide(settling)).toBe("a");
  });

  it("names no side that failed or stopped while the other can be picked", () => {
    for (const runState of ["error", "interrupted", "stopped"] as const) {
      const phase = arenaDecisionPhase(
        snapshot({
          state: "running",
          runs: [run({ id: "run-a", side: "a", runState }), finishedB],
        }),
      );
      expect(arenaRunningWaitingSide(phase)).toBeNull();
    }
  });

  it("says nothing while both run, before a pick is offered, or once the vote is open", () => {
    expect(arenaRunningWaitingSide(arenaDecisionPhase(snapshot({ state: "running" })))).toBeNull();
    const copying = snapshot({
      state: "running",
      runs: [run({ id: "run-a", side: "a" }), finishedB],
      turn: { activeOperations: ["copying_environment"] },
    });
    expect(arenaRunningWaitingSide(arenaDecisionPhase(copying))).toBeNull();
    expect(
      arenaRunningWaitingSide(arenaDecisionPhase(snapshot({ state: "awaiting_vote" }))),
    ).toBeNull();
  });
});
