import { describe, expect, test } from "bun:test"
import {
  abortedResolution,
  acceptedFailedSide,
  canAcceptFailed,
  canDiscardBattle,
  canReopenInterruptedBattle,
  canResumeBattle,
  battleRetries,
  canRetryBattle,
  canTie,
  canTransition,
  canVote,
  chatSlug,
  completedBeforeHalt,
  discardStage,
  earlyResolution,
  generationName,
  identitiesRevealed,
  interruptedComparisonState,
  isFinalState,
  isVoteReady,
  operationID,
  retryAction,
  runFailure,
  requireTransition,
  RESULT_NOT_SAVED_MESSAGE,
  SIDE_FILES_DELETED_MESSAGE,
  stoppedResolution,
  turnID,
  isParkedPromotion,
  isStopAbort,
  failedBeforeHalt,
  MAX_MANUAL_RUN_RETRIES,
  SLOT_PATH_PATTERN,
  spareName,
  voteDiscardedReason,
  voteResolution,
} from "../../src/arena/domain"
import { contentFilterMessage } from "@agent-duel/arena-service/request-error"

describe("Arena domain", () => {
  test("permits the normal battle lifecycle and idempotent retries", () => {
    const states = [
      "creating",
      "worktrees_ready",
      "running",
      "finalizing",
      "awaiting_vote",
      "applying",
      "canonicalizing",
      "complete",
    ] as const

    states.slice(1).forEach((state, index) => requireTransition(states[index], state))
    expect(canTransition("running", "running")).toBe(true)
    expect(isVoteReady("awaiting_vote")).toBe(true)
    expect(isFinalState("complete")).toBe(true)
  })

  test("rejects transitions that skip finalization or apply a discarded battle", () => {
    expect(canTransition("running", "awaiting_vote")).toBe(false)
    expect(() => requireTransition("discarded", "applying")).toThrow(
      "Arena battle cannot transition from discarded to applying",
    )
  })

  test("supports recoverable failures and stopped-battle resolution", () => {
    expect(canTransition("application_failed", "applying")).toBe(true)
    expect(canTransition("awaiting_vote", "running")).toBe(true)
    expect(canTransition("awaiting_vote", "discarding")).toBe(true)
    expect(canTransition("interrupted_recovery", "awaiting_stop_resolution")).toBe(true)
    expect(canTransition("finalization_failed", "awaiting_stop_resolution")).toBe(true)
    expect(canTransition("awaiting_stop_resolution", "discarding")).toBe(true)
    expect(canTransition("awaiting_stop_resolution", "running")).toBe(true)
    expect(canTransition("creation_failed", "discarding")).toBe(true)
    expect(canTransition("finalization_failed", "discarding")).toBe(true)
    expect(canTransition("interrupted_recovery", "discarding")).toBe(true)
    expect(stoppedResolution("discard")).toEqual({
      kind: "stopped",
      resolution: "discard",
    })
    expect(stoppedResolution("apply_b")).toMatchObject({ appliedSide: "b" })
    expect(abortedResolution("failed before resolution")).toEqual({
      kind: "aborted",
      reason: "failed before resolution",
    })
  })

  test("reveals every decision except a battle that never started", () => {
    expect(identitiesRevealed(undefined)).toBe(false)
    expect(identitiesRevealed(voteResolution("a"))).toBe(true)
    expect(identitiesRevealed(stoppedResolution("discard"))).toBe(true)
    expect(identitiesRevealed(abortedResolution("failed after running"))).toBe(true)
    expect(identitiesRevealed(stoppedResolution("discard", { revealed: false }))).toBe(false)
    const unstarted = abortedResolution("failed while creating", { revealed: false })
    expect(unstarted).toEqual({ kind: "aborted", reason: "failed while creating", revealed: false })
    expect(identitiesRevealed(unstarted)).toBe(false)
  })

  test("keeps ties as completed votes while deterministically applying A", () => {
    expect(voteResolution("tie")).toEqual({
      kind: "vote",
      vote: "tie",
      appliedSide: "a",
    })
  })

  test("records an early side selection", () => {
    expect(canTransition("running", "early_selected")).toBe(true)
    expect(canTransition("early_selected", "applying")).toBe(true)
    expect(earlyResolution("b")).toEqual({
      kind: "early",
      vote: "b",
      appliedSide: "b",
    })
  })

  test("makes collision-safe turn and operation identifiers stable across retries", () => {
    expect(turnID("chat|a", 2)).toBe("turn|6:chat|a|1:2")
    expect(operationID({ turnID: turnID("chat|a", 2), operation: "session-fork", side: "a" })).toBe(
      "operation|17:turn|6:chat|a|1:2|12:session-fork|1:a|1:0",
    )
    expect(operationID({ turnID: "turn", operation: "stop" })).toBe(operationID({ turnID: "turn", operation: "stop" }))
    expect(() => turnID("chat", -1)).toThrow("Arena turn index")
    expect(() => operationID({ turnID: "turn", operation: "stop", attempt: -1 })).toThrow("Arena operation attempt")
  })
})

describe("isParkedPromotion", () => {
  test("covers the states a promotion waits on the user in", () => {
    for (const application of ["conflicted", "review", "manual", "blocked"]) {
      expect(isParkedPromotion({ state: "application_failed", gitApplication: { state: application } })).toBe(true)
    }
  })

  test("excludes every other failure, which still owns the checkout", () => {
    for (const application of ["failed", "pending", "applied"]) {
      expect(isParkedPromotion({ state: "application_failed", gitApplication: { state: application } })).toBe(false)
    }
    expect(isParkedPromotion({ state: "application_failed" })).toBe(false)
    expect(isParkedPromotion({ state: "running", gitApplication: { state: "conflicted" } })).toBe(false)
    expect(isParkedPromotion({ state: "canonicalization_failed", gitApplication: { state: "conflicted" } })).toBe(false)
  })
})

describe("failedBeforeHalt", () => {
  const haltedAt = new Date(1_700_000_010_000)
  test("keeps a failure that ended before the stop took effect", () => {
    expect(failedBeforeHalt({ failed: true, haltedAt, endedAt: new Date(1_700_000_009_000) })).toBe(true)
  })

  test("treats a failure that ends while the stop tears the run down as the stop", () => {
    expect(failedBeforeHalt({ failed: true, haltedAt, endedAt: new Date(1_700_000_011_000) })).toBe(false)
  })

  test("never turns a run that did not fail into a failure", () => {
    expect(failedBeforeHalt({ failed: false, haltedAt, endedAt: new Date(1_700_000_009_000) })).toBe(false)
    expect(failedBeforeHalt({ failed: true, endedAt: new Date(1_700_000_009_000) })).toBe(false)
    expect(failedBeforeHalt({ failed: true, haltedAt })).toBe(false)
  })
})

describe("isStopAbort", () => {
  test("treats the abort that ends a stopped run as the stop, not a fault", () => {
    expect(isStopAbort({ stopped: true, error: { name: "MessageAbortedError" } })).toBe(true)
  })

  test("keeps every other error on a stopped run", () => {
    expect(isStopAbort({ stopped: true, error: { name: "ProviderAuthError" } })).toBe(false)
    expect(isStopAbort({ stopped: true, error: undefined })).toBe(false)
  })

  test("keeps an abort on a run nobody stopped", () => {
    expect(isStopAbort({ stopped: false, error: { name: "MessageAbortedError" } })).toBe(false)
  })
})

describe("retryAction", () => {
  const failed = { side: "a" as const, runState: "error", failure: "model" as const, finalizedAt: new Date() }

  test("continues a committed failure of any kind but a content filter", () => {
    expect(retryAction(failed)).toBe("continue")
    expect(retryAction({ ...failed, failure: "external" })).toBe("continue")
    expect(retryAction({ ...failed, failure: "background_wait" })).toBe("continue")
    expect(retryAction({ ...failed, failure: "content_filter" })).toBeUndefined()
  })

  test("caps only the model's own failures", () => {
    expect(retryAction({ ...failed, modelRetries: MAX_MANUAL_RUN_RETRIES - 1 })).toBe("continue")
    expect(retryAction({ ...failed, modelRetries: MAX_MANUAL_RUN_RETRIES })).toBeUndefined()
    expect(retryAction({ ...failed, failure: "external", modelRetries: MAX_MANUAL_RUN_RETRIES })).toBe("continue")
  })

  test("only saves again an answer whose model finished, and continues one whose model failed", () => {
    const unsaved = { ...failed, failure: undefined, error: `${RESULT_NOT_SAVED_MESSAGE}\nGit timed out` }
    expect(retryAction(unsaved)).toBe("save")
    expect(retryAction({ ...unsaved, failure: "external" })).toBe("continue")
  })

  test("offers nothing for a side whose files were deleted", () => {
    const deleted = { ...failed, failure: undefined, error: `${RESULT_NOT_SAVED_MESSAGE}\n${SIDE_FILES_DELETED_MESSAGE}` }
    expect(retryAction(deleted)).toBeUndefined()
    expect(retryAction({ ...deleted, failure: "external" })).toBeUndefined()
  })

  test("resumes a side the restart cut off", () => {
    expect(retryAction({ side: "a", runState: "interrupted", finalizedAt: new Date() })).toBe("resume")
  })

  test("refuses a run that did not fail, has not committed it, lost its worktree, or can never apply", () => {
    expect(retryAction({ ...failed, runState: "complete" })).toBeUndefined()
    expect(retryAction({ ...failed, runState: "stopped" })).toBeUndefined()
    expect(retryAction({ ...failed, finalizedAt: undefined })).toBeUndefined()
    expect(retryAction({ ...failed, worktreeRemovedAt: new Date() })).toBeUndefined()
    expect(retryAction({ ...failed, applicability: "blocked" })).toBeUndefined()
  })

  test("reads what ended a run from before the failure was recorded", () => {
    const legacy = { side: "a" as const, runState: "error", finalizedAt: new Date() }
    expect(runFailure({ ...legacy, errorRetryable: true })).toBe("external")
    expect(runFailure({ ...legacy, error: 'Contestant assistant error: {"name":"APIError"}' })).toBe("model")
    expect(
      runFailure({
        ...legacy,
        error:
          'Contestant assistant error: {"name":"APIError","data":{"message":"The agent could not complete this run.","isRetryable":false,"statusCode":402}}',
      }),
    ).toBe("external")
    expect(runFailure({ ...legacy, error: contentFilterMessage })).toBe("content_filter")
    expect(
      runFailure({
        ...legacy,
        error: 'Contestant assistant error: {"name":"UnknownError","data":{"message":"Provider blocked the response"}}',
      }),
    ).toBe("content_filter")
    expect(
      runFailure({
        ...legacy,
        error: "Error: Background child agents or commands exceeded the 5h wait time limit",
      }),
    ).toBe("background_wait")
    expect(retryAction({ ...legacy, error: contentFilterMessage })).toBeUndefined()
  })
})

describe("battleRetries", () => {
  const failed = { runState: "error", failure: "external" as const, finalizedAt: new Date() }
  const complete = { runState: "complete", selectable: true, finalizedAt: new Date() }
  const interrupted = { runState: "interrupted", finalizedAt: new Date() }
  const sides = (retries: ReturnType<typeof battleRetries>) =>
    retries.map((retry) => [retry.run.side, retry.action])

  test("retries only the failed side of a battle whose other side finished", () => {
    const runs = [
      { side: "a" as const, ...complete },
      { side: "b" as const, ...failed },
    ]
    expect(sides(battleRetries({ state: "awaiting_vote" }, runs))).toEqual([["b", "continue"]])
    expect(sides(battleRetries({ state: "running" }, runs))).toEqual([["b", "continue"]])
  })

  test("retries every failed and interrupted side together", () => {
    const runs = [
      { side: "a" as const, ...interrupted },
      { side: "b" as const, ...failed },
    ]
    expect(sides(battleRetries({ state: "awaiting_vote" }, runs))).toEqual([
      ["a", "resume"],
      ["b", "continue"],
    ])
  })

  test("resumes no interrupted side unless every one can", () => {
    const runs = [
      { side: "a" as const, ...interrupted },
      { side: "b" as const, ...interrupted, worktreeRemovedAt: new Date() },
    ]
    expect(battleRetries({ state: "awaiting_vote" }, runs)).toEqual([])
  })

  test("reopens a battle parked after a failed save, but not one the voter stopped", () => {
    const unsaved = { side: "b" as const, runState: "error", error: RESULT_NOT_SAVED_MESSAGE, finalizedAt: new Date() }
    const runs = [{ side: "a" as const, ...complete }, unsaved]
    const parked = { finalizing: new Date(), finalization_failed: new Date(), awaiting_stop_resolution: new Date() }
    expect(
      sides(battleRetries({ state: "awaiting_stop_resolution", transitionTimestamps: parked }, runs)),
    ).toEqual([["b", "save"]])
    expect(
      battleRetries(
        { state: "awaiting_stop_resolution", transitionTimestamps: { ...parked, stopping: new Date() } },
        runs,
      ),
    ).toEqual([])
    expect(
      battleRetries({ state: "awaiting_stop_resolution", transitionTimestamps: parked }, [
        { side: "a", runState: "stopped", finalizedAt: new Date() },
        unsaved,
      ]),
    ).toEqual([])
  })

  test("offers nothing once the battle is decided or on its way out", () => {
    const runs = [{ side: "a" as const, ...failed }]
    expect(canRetryBattle({ state: "awaiting_vote" }, runs)).toBe(true)
    expect(canRetryBattle({ state: "awaiting_vote", resolution: voteResolution("b") }, runs)).toBe(false)
    expect(canRetryBattle({ state: "stopping" }, runs)).toBe(false)
    expect(canRetryBattle({ state: "applying" }, runs)).toBe(false)
    expect(canRetryBattle({ state: "awaiting_vote" }, [{ side: "a", ...complete }])).toBe(false)
  })
})

describe("canResumeBattle", () => {
  const interrupted = { runState: "interrupted", finalizedAt: new Date() }
  const complete = { runState: "complete", finalizedAt: new Date() }

  test("resumes an undecided battle with committed interrupted sides", () => {
    expect(canResumeBattle({ state: "awaiting_vote" }, [interrupted, interrupted])).toBe(true)
    expect(canResumeBattle({ state: "awaiting_vote" }, [complete, interrupted])).toBe(true)
  })

  test("refuses a battle with nothing interrupted, or one that is decided or running", () => {
    expect(canResumeBattle({ state: "awaiting_vote" }, [complete, complete])).toBe(false)
    expect(canResumeBattle({ state: "awaiting_vote", resolution: voteResolution("a") }, [interrupted])).toBe(false)
    expect(canResumeBattle({ state: "running" }, [interrupted, interrupted])).toBe(false)
    expect(canResumeBattle({ state: "awaiting_stop_resolution" }, [interrupted, interrupted])).toBe(false)
  })

  test("records a discard of a battle the restart cut off as recovery, not a vote", () => {
    expect(discardStage({ state: "awaiting_vote" }, [complete, interrupted])).toBe("recovery")
    expect(discardStage({ state: "interrupted_recovery" }, [])).toBe("recovery")
    expect(discardStage({ state: "finalization_failed" }, [])).toBe("recovery")
    expect(discardStage({ state: "awaiting_vote" }, [complete, complete])).toBe("vote")
    expect(discardStage({ state: "awaiting_stop_resolution" }, [interrupted, interrupted])).toBe("stop")
  })

  test("leaves Discard as the only other choice while the battle can resume", () => {
    const finished = { side: "a" as const, selectable: true, ...complete }
    const cutOff = { side: "b" as const, selectable: false, ...interrupted }
    expect(canDiscardBattle({ state: "awaiting_vote" }, [finished, cutOff])).toBe(true)
    expect(canTie({ state: "awaiting_vote" }, [finished, cutOff])).toBe(false)
  })

  test("refuses unless every interrupted side can resume, so none goes on alone", () => {
    expect(canResumeBattle({ state: "awaiting_vote" }, [interrupted, { ...interrupted, finalizedAt: undefined }])).toBe(
      false,
    )
    expect(
      canResumeBattle({ state: "awaiting_vote" }, [interrupted, { ...interrupted, worktreeRemovedAt: new Date() }]),
    ).toBe(false)
  })
})

describe("canReopenInterruptedBattle", () => {
  const settled = { finalizedAt: new Date() }
  const working = { environmentReadyAt: new Date() }

  test("reopens a running or finalizing battle whose sides settled or had their environment", () => {
    expect(canReopenInterruptedBattle({ state: "running" }, [settled, working])).toBe(true)
    expect(canReopenInterruptedBattle({ state: "running" }, [working, working])).toBe(true)
    expect(canReopenInterruptedBattle({ state: "finalizing" }, [settled, settled])).toBe(true)
    expect(canReopenInterruptedBattle({ state: "interrupted_recovery" }, [settled, working])).toBe(true)
  })

  test("leaves a battle the voter stopped, or one still in setup, to the stopped recovery", () => {
    expect(
      canReopenInterruptedBattle({ state: "interrupted_recovery", transitionTimestamps: { stopping: new Date() } }, [
        settled,
        working,
      ]),
    ).toBe(false)
    expect(canReopenInterruptedBattle({ state: "stopping" }, [settled, working])).toBe(false)
    expect(canReopenInterruptedBattle({ state: "creating" }, [working, working])).toBe(false)
    expect(canReopenInterruptedBattle({ state: "running" }, [settled, {}])).toBe(false)
    expect(
      canReopenInterruptedBattle({ state: "running" }, [settled, { ...working, worktreeRemovedAt: new Date() }]),
    ).toBe(false)
    expect(canReopenInterruptedBattle({ state: "running" }, [working])).toBe(false)
  })
})

describe("interruptedComparisonState", () => {
  const stopped = { transitionTimestamps: { running: new Date(), stopping: new Date() } }
  const voting = { transitionTimestamps: { running: new Date(), awaiting_vote: new Date() } }

  test("leaves a battle the voter stopped without a summary, not with one to retry", () => {
    expect(interruptedComparisonState(stopped)).toBe("skipped")
    expect(interruptedComparisonState(stopped, { state: "pending" })).toBe("skipped")
    expect(interruptedComparisonState(stopped, { state: "running" })).toBe("skipped")
  })

  test("fails a summary a restart cut off in a battle that was not stopped, so it can be retried", () => {
    expect(interruptedComparisonState(voting)).toBe("failed")
    expect(interruptedComparisonState(voting, { state: "running" })).toBe("failed")
    expect(interruptedComparisonState({ transitionTimestamps: {} })).toBe("failed")
  })

  test("keeps a record that settled", () => {
    expect(interruptedComparisonState(voting, { state: "complete" })).toBe("complete")
    expect(interruptedComparisonState(voting, { state: "failed" })).toBe("failed")
    expect(interruptedComparisonState(stopped, { state: "complete" })).toBe("complete")
  })
})

describe("canTie and canDiscardBattle", () => {
  const chosen = (side: "a" | "b") => ({ side, selectable: true })
  const failed = (side: "a" | "b") => ({ side, selectable: false })
  const both = [chosen("a"), chosen("b")]
  const neither = [failed("a"), failed("b")]
  const one = [failed("a"), chosen("b")]

  test("ties only two results that can be chosen", () => {
    expect(canTie({ state: "awaiting_vote" }, both)).toBe(true)
    expect(canTie({ state: "awaiting_vote" }, one)).toBe(false)
    expect(canTie({ state: "awaiting_vote" }, neither)).toBe(false)
    expect(canTie({ state: "awaiting_vote" }, [chosen("a")])).toBe(false)
  })

  test("discards a battle at its vote whatever its results", () => {
    expect(canDiscardBattle({ state: "awaiting_vote" }, neither)).toBe(true)
    expect(canDiscardBattle({ state: "awaiting_vote" }, one)).toBe(true)
    expect(canDiscardBattle({ state: "awaiting_vote" }, both)).toBe(true)
  })

  describe("canAcceptFailed", () => {
    const awaiting = { state: "awaiting_vote" as const }
    const saved = {
      side: "a" as const,
      runState: "error",
      selectable: false,
      finalizedAt: new Date(0),
      applicability: "applicable",
      finalCommit: "commit",
      finalIndexTree: "tree",
    }
    const finished = { side: "b" as const, selectable: true, runState: "complete", finalizedAt: new Date(0) }

    test("accepts a failed side whose result was saved, beside a finished or a failed side", () => {
      expect(canAcceptFailed(awaiting, [saved, finished], "a")).toBe(true)
      expect(canAcceptFailed(awaiting, [saved, { ...saved, side: "b" }], "b")).toBe(true)
    })

    test("refuses a side that did not fail", () => {
      expect(canAcceptFailed(awaiting, [saved, finished], "b")).toBe(false)
      expect(canAcceptFailed(awaiting, [{ ...saved, runState: "stopped" }, finished], "a")).toBe(false)
    })

    test("refuses a side with no usable result", () => {
      const { finalCommit: _commit, ...noCommit } = saved
      const { finalIndexTree: _tree, ...noIndex } = saved
      expect(canAcceptFailed(awaiting, [noCommit, finished], "a")).toBe(false)
      expect(canAcceptFailed(awaiting, [noIndex, finished], "a")).toBe(false)
      expect(canAcceptFailed(awaiting, [{ ...saved, applicability: "blocked" }, finished], "a")).toBe(false)
      // The commit is an earlier attempt's: this attempt's work never reached it.
      expect(canAcceptFailed(awaiting, [{ ...saved, error: `${RESULT_NOT_SAVED_MESSAGE}\nboom` }, finished], "a")).toBe(
        false,
      )
    })

    test("refuses outside an open vote", () => {
      expect(canAcceptFailed({ state: "running" }, [saved, finished], "a")).toBe(false)
      expect(canAcceptFailed({ ...awaiting, resolution: voteResolution("a") }, [saved, finished], "a")).toBe(false)
      const cutOff = { side: "b" as const, runState: "interrupted", finalizedAt: new Date(0) }
      expect(canAcceptFailed(awaiting, [saved, cutOff], "a")).toBe(false)
    })
  })

  test("names the applied side only when it had failed", () => {
    const failedA = { side: "a" as const, runState: "error" }
    const finishedB = { side: "b" as const, runState: "complete" }
    expect(acceptedFailedSide(voteResolution("a"), [failedA, finishedB])).toBe("a")
    expect(acceptedFailedSide(stoppedResolution("apply_a"), [failedA, finishedB])).toBe("a")
    expect(acceptedFailedSide(voteResolution("b"), [failedA, finishedB])).toBeUndefined()
    expect(acceptedFailedSide(stoppedResolution("discard"), [failedA, finishedB])).toBeUndefined()
    expect(acceptedFailedSide(undefined, [failedA, finishedB])).toBeUndefined()
  })

  test("votes only for a result that can be chosen", () => {
    const awaiting = { state: "awaiting_vote" as const }
    expect(canVote(awaiting, neither, "a")).toBe(false)
    expect(canVote(awaiting, neither, "b")).toBe(false)
    expect(canVote(awaiting, neither, "tie")).toBe(false)
    expect(canVote(awaiting, one, "a")).toBe(false)
    expect(canVote(awaiting, one, "b")).toBe(true)
    expect(canVote(awaiting, both, "tie")).toBe(true)
    expect(canVote({ state: "awaiting_vote", resolution: voteResolution("a") }, both, "a")).toBe(false)
    expect(canVote({ state: "running" }, both, "a")).toBe(false)
  })

  test("a vote against a failed side is recorded as discarded", () => {
    const settled = (side: "a" | "b", selectable: boolean, runState = selectable ? "complete" : "error") => ({
      side,
      selectable,
      runState,
      finalizedAt: new Date(0),
    })
    expect(voteDiscardedReason(voteResolution("b"), [settled("a", false), settled("b", true)])).toBe(
      "contestant_failed",
    )
    expect(voteDiscardedReason(voteResolution("b"), [settled("a", true), settled("b", true)])).toBeUndefined()
    expect(voteDiscardedReason(voteResolution("tie"), [settled("a", true), settled("b", true)])).toBeUndefined()
    // An early pick needs the other side still working.
    expect(
      voteDiscardedReason(earlyResolution("a"), [settled("a", true), settled("b", false, "stopped")]),
    ).toBeUndefined()
    // A side kept after Stop counts only when the other side was cut off by the stop, not failed.
    expect(
      voteDiscardedReason(stoppedResolution("apply_a"), [settled("a", false, "stopped"), settled("b", false)]),
    ).toBe("contestant_failed")
    expect(
      voteDiscardedReason(stoppedResolution("apply_a"), [
        settled("a", false, "stopped"),
        settled("b", false, "stopped"),
      ]),
    ).toBeUndefined()
    expect(voteDiscardedReason(stoppedResolution("discard"), [settled("a", true), settled("b", false)])).toBeUndefined()
    expect(voteDiscardedReason(undefined, [settled("a", false), settled("b", true)])).toBeUndefined()
  })

  test("discards a stopped or stuck-stopping battle whatever its results", () => {
    expect(canTransition("stopping", "discarding")).toBe(true)
    expect(canDiscardBattle({ state: "awaiting_stop_resolution" }, both)).toBe(true)
    expect(canDiscardBattle({ state: "awaiting_stop_resolution" }, neither)).toBe(true)
    expect(canDiscardBattle({ state: "stopping" }, both)).toBe(true)
    expect(canDiscardBattle({ state: "stopping" }, neither)).toBe(true)
    expect(canDiscardBattle({ state: "stopping", resolution: stoppedResolution("discard") }, neither)).toBe(false)
    expect(discardStage({ state: "stopping" }, [])).toBe("stop")
  })

  test("preserves sides that completed cleanly before a halt", () => {
    const before = new Date("2026-09-01T10:00:00.000Z")
    const halt = new Date("2026-09-01T10:00:05.000Z")
    const after = new Date("2026-09-01T10:00:06.000Z")
    expect(completedBeforeHalt({ completed: true, haltedAt: halt, endedAt: before })).toBe(true)
    expect(completedBeforeHalt({ completed: true, haltedAt: halt, endedAt: halt })).toBe(false)
    expect(completedBeforeHalt({ completed: true, haltedAt: halt, endedAt: after })).toBe(false)
    expect(completedBeforeHalt({ completed: false, haltedAt: halt, endedAt: before })).toBe(false)
    expect(completedBeforeHalt({ completed: true, haltedAt: undefined, endedAt: before })).toBe(false)
  })

  test("refuses both once the battle is decided or not waiting on the voter", () => {
    const decided = { state: "awaiting_vote" as const, resolution: voteResolution("a") }
    expect(canTie(decided, both)).toBe(false)
    expect(canDiscardBattle(decided, neither)).toBe(false)
    expect(canTie({ state: "running" }, both)).toBe(false)
    expect(canDiscardBattle({ state: "running" }, neither)).toBe(false)
  })
})

describe("Arena slot names", () => {
  const slotPath = new RegExp(`^${SLOT_PATH_PATTERN}$`)

  test("the slot path pattern matches every name a slot is given", () => {
    const chat = chatSlug("chat_01HZX")
    for (const name of [
      generationName(0, "a"),
      generationName(0, "b"),
      generationName(41, "a"),
      spareName("0a1b2c3d"),
    ]) {
      expect(`${chat}/${name}`).toMatch(slotPath)
    }
  })

  test("the slot path pattern matches nothing else", () => {
    const chat = chatSlug("chat_01HZX")
    for (const path of [
      `${chat}/generation-0-a`,
      `${chat}/generation-1-c`,
      `${chat}/generation-1-a.`,
      `${chat}/spare-0a1b2c3`,
      `${chat}/my-worktree`,
      `chat/generation-1-a`,
    ]) {
      expect(path).not.toMatch(slotPath)
    }
  })
})
