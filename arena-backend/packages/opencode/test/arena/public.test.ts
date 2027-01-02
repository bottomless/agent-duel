import { gitFailureCases } from "./git-failure-cases"
import { fileInUseMessage, SIDE_FILES_DELETED_MESSAGE } from "@/arena/domain"
import { ArenaResponseRecovery } from "@/arena/response-recovery"
import { conversationBlockedMessage, requestTooLargeMessage } from "@agent-duel/arena-service/request-error"
import { afterEach, describe, expect, test } from "bun:test"
import { setArenaCredentials } from "../../src/arena/credentials"
import type { ArenaActiveOperation } from "../../src/arena/operation-tracker"
import { jsonValue, parseSnapshot, project } from "../../src/arena/public"
import type { BattleSnapshot } from "../../src/arena/records"

function snapshot(revealed: boolean): BattleSnapshot {
  const now = new Date("2026-08-05T12:00:00.000Z")
  const assignment = {
    assignmentID: "private-assignment",
    model: "GLM 5.2",
    requestedReasoning: { effort: "high" },
    enforcedReasoning: { effort: "high" },
  }
  return {
    chat: {
      _id: "chat",
      repository: { projectID: "project", root: "/repo", branch: "main" },
      arenaBranch: "main",
      initialCanonicalSHA: "base",
      currentCanonicalSHA: "base",
      canonicalSessionID: "canonical",
      canonicalTranscriptVersion: 1,
      canonicalTranscriptHash: "hash",
      turnCount: 1,
      activeTurnID: "turn",
      status: "battle_active",
      agentDuelCommit: "commit",
      agentDuelBuildNumber: 0,
      opencodeVersion: "version",
      agentDuelVersion: "0.4.0-beta.3",
      configuration: {
        modelPool: "private",
        agent: "private",
        plugins: "private",
        mcp: "private",
        skills: "private",
        tools: "private",
        system: "private",
      },
      utilityPromptVersion: "utility-v1",
      createdAt: now,
      updatedAt: now,
    },
    turn: {
      _id: "turn",
      chatID: "chat",
      participantID: "cid_private-participant",
      turnIndex: 1,
      userPrompt: "prompt",
      frozenBaseSHA: "base",
      sourceCanonicalSessionID: "canonical",
      canonicalTranscriptHash: "hash",
      pair: ["private-assignment", "private-assignment-b"],
      placement: {
        a: assignment,
        b: {
          ...assignment,
          assignmentID: "private-assignment-b",
          model: "Qwen 3.8 Max",
        },
      },
      runIDs: { a: "run-a", b: "run-b" },
      state: revealed ? "applying" : "awaiting_vote",
      transitionTimestamps: {},
      comparisonState: "complete",
      ...(revealed
        ? {
            resolution: {
              kind: "vote" as const,
              vote: "a" as const,
              appliedSide: "a" as const,
            },
            selectedEarly: false,
            canonicalUserMessageID: "message-a",
            canonicalLastMessageID: "message-z",
          }
        : {}),
      createdAt: now,
      updatedAt: now,
    },
    runs: [
      {
        _id: "run-a",
        turnID: "turn",
        side: "a",
        rootSessionID: "session-a",
        descendantSessionIDs: [],
        sourceCanonicalSessionID: "canonical",
        forkOperationID: "fork-a",
        moveOperationID: "move-a",
        proxyAssignmentID: "private-assignment",
        assignment: {
          assignmentID: assignment.assignmentID,
          requestedReasoning: assignment.requestedReasoning,
          enforcedReasoning: assignment.enforcedReasoning,
        },
        worktree: "/worktree-a",
        worktreeCreatedAt: now,
        runState: "complete",
        durationMs: null,
        retries: [],
        permissionOutcomes: [],
        questionOutcomes: [],
        toolCount: 0,
        testCommands: [],
        createdAt: now,
        updatedAt: now,
      },
    ],
    events: [],
  }
}

function now(): Date {
  return new Date("2026-08-05T12:00:00.000Z")
}

function containsUndefined(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsUndefined)
  if (typeof value !== "object" || value === null) return value === undefined
  return Object.values(value).some(containsUndefined)
}

describe("ArenaPublic", () => {
  afterEach(() => setArenaCredentials(undefined))

  test.each([1, 2])("offers Retry with neutral copy when %s side(s) have an empty summary", (failedSides) => {
    const input = snapshot(false)
    input.turn!.state = failedSides === 2 ? "awaiting_vote" : "running"
    const original = input.runs[0]!
    const runs = (["a", "b"] as const).map((side, index) => ({
      ...original,
      _id: `run-${side}`,
      side,
      rootSessionID: `session-${side}`,
      runState: index < failedSides ? ("error" as const) : ("pending" as const),
      ...(index < failedSides
        ? {
            error: `Contestant assistant error: ${JSON.stringify({
              name: "APIError",
              data: { message: ArenaResponseRecovery.COMPACTION_EMPTY, isRetryable: true },
            })}`,
            failure: "external" as const,
            finalizedAt: now(),
          }
        : {}),
    }))
    const output = project({ ...input, runs })
    expect(output.runs[0]).toMatchObject({
      error: "The agent could not summarize its context. Retry to continue.",
      selectable: false,
    })
    expect(output.runs[1].error).toBe(failedSides === 2 ? ArenaResponseRecovery.COMPACTION_EMPTY : undefined)
    expect(output.runs.every((run) => run.identity === undefined)).toBe(true)
    expect(output.turn).toMatchObject({
      canRetry: true,
      canVote: false,
      canTie: false,
      canDiscardBattle: failedSides === 2,
    })
    expect(JSON.stringify(output)).not.toMatch(/GLM|Qwen|private-assignment/)
    const exhausted = project({
      ...input,
      runs: runs.map((run) => ({ ...run, failure: "model" as const, modelRetries: 2 })),
    })
    expect(exhausted.turn?.canRetry).toBe(false)
  })

  test.each([false, true])("explains a rejected BYOK key on both sides, revealed=%s", (revealed) => {
    setArenaCredentials({ mode: "byok", openRouterApiKey: "test-key", controlTokenHash: "test-hash" })
    const input = snapshot(revealed)
    const run = input.runs[0]!
    const runs = (["a", "b"] as const).map((side) => ({
      ...run,
      _id: `run-${side}`,
      side,
      rootSessionID: `session-${side}`,
      runState: "error" as const,
      error: `Contestant assistant error: ${JSON.stringify({
        name: "APIError",
        data: {
          statusCode: 401,
          message: `User not found: private-provider private-model-${side}`,
          responseBody: JSON.stringify({ error: { message: `private-provider private-model-${side}` } }),
        },
      })}`,
    }))
    const output = project({ ...input, runs })
    expect(output.runs.map((run) => run.error)).toEqual([
      "OpenRouter rejected your key. Check the key in Settings.",
      "OpenRouter rejected your key. Check the key in Settings.",
    ])
    expect(JSON.stringify(output)).not.toMatch(/private-provider|private-model|User not found/)
    if (!revealed) expect(output.runs.every((run) => run.identity === undefined)).toBe(true)
  })

  test.each([false, true])("keeps hosted auth errors unchanged, revealed=%s", (revealed) => {
    setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control-plane.invalid",
      researchPartition: "test-partition",
      researchAccountID: "test-account",
      controlTokenHash: "test-hash",
    })
    const input = snapshot(revealed)
    const error = `Contestant assistant error: ${JSON.stringify({
      name: "APIError",
      data: { statusCode: 401, message: "Arena contestant request failed" },
    })}`
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = error
    expect(project(input).runs[0]?.error).toBe(revealed ? error : "Contestant run failed")
  })

  test.each([400, 429, 500])("keeps unrelated BYOK failures masked, status=%s", (statusCode) => {
    setArenaCredentials({ mode: "byok", openRouterApiKey: "test-key", controlTokenHash: "test-hash" })
    const input = snapshot(false)
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = `Contestant assistant error: ${JSON.stringify({
      name: "APIError",
      data: { statusCode, message: "private-provider failure" },
    })}`
    expect(project(input).runs[0]?.error).toBe("Contestant run failed")
  })

  test.each(gitFailureCases)("a full disk takes precedence over $detail", ({ detail }) => {
    const input = snapshot(false)
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = `Arena result finalization failed\nNo space left on device\n${detail}`
    expect(project(input).runs[0]?.error).toContain("Free some space")
  })

  test.each(gitFailureCases)(
    "explains result save errors without exposing diagnostics: $detail",
    ({ detail, code }) => {
      for (const revealed of [false, true]) {
        const input = snapshot(revealed)
        input.runs[0]!.runState = "error"
        input.runs[0]!.error = `Arena result finalization failed\n${detail}\n    at private-path:10:5`
        const message = project(input).runs[0]?.error
        expect(message).toContain("git fsck")
        expect(message).toContain(code === "arena_git_corruption" ? "damaged data" : "verify")
        expect(message).not.toContain("private-path")
        expect(message).not.toContain(detail)
      }
    },
  )

  test.each([false, true])("hides a saved Git timeout stack even after reveal, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "stopped"
    input.runs[0]!.error =
      "Arena result finalization failed\nError: Git timed out while importing result refs\n    at private-path:10:5"
    expect(project(input).runs[0]?.error).toBe("Git timed out before this side’s changes could be saved.")
  })

  test("projects active transition operations only for current active turns", () => {
    const input = snapshot(true)
    input.turn!.activeOperations = ["preparing_workspaces", "applying_changes"]
    input.turn!.operationProgress = [
      { operation: "preparing_workspaces", startedAt: 10, state: "running" },
      { operation: "applying_changes", startedAt: 20, finishedAt: 30, state: "completed" },
    ]
    const activeStates = [
      "creating",
      "worktrees_ready",
      "running",
      "early_selected",
      "applying",
      "canonicalizing",
      "cleanup_pending",
    ] as const
    for (const state of activeStates) {
      input.turn!.state = state
      expect(project(input).turn?.activeOperations).toEqual(["preparing_workspaces", "applying_changes"])
      expect(project(input).turn?.operationProgress).toEqual(input.turn!.operationProgress)
    }

    for (const state of ["awaiting_vote", "complete", "creation_failed", "application_failed"] as const) {
      input.turn!.state = state
      expect(project(input).turn?.activeOperations).toBeUndefined()
      expect(project(input).turn?.operationProgress).toEqual([
        { operation: "applying_changes", startedAt: 20, finishedAt: 30, state: "completed" },
      ])
    }

    input.turn!.state = "complete"
    expect(project({ ...input, history: [input.turn!] }).history[0]?.activeOperations).toBeUndefined()
  })

  test("names nobody for a battle that failed while it was being created", () => {
    const input = snapshot(false)
    const turn = input.turn!
    turn.state = "discarded"
    turn.resolution = { kind: "aborted", reason: "Arena battle failed before resolution", revealed: false }
    // The placement still holds no names; projecting identities would throw.
    turn.placement = {
      a: { ...turn.placement.a, model: undefined },
      b: { ...turn.placement.b, model: undefined },
    }
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = "Arena battle could not start"
    const projected = project({ ...input, history: [turn] })
    expect(projected.turn?.revealed).toBe(false)
    expect(projected.turn?.identities).toBeUndefined()
    expect(projected.runs[0]?.identity).toBeUndefined()
    expect(projected.runs[0]?.error).toBe("Contestant run failed")
    expect(projected.history[0]?.identities).toBeUndefined()
    expect(projected.history[0]?.resolution).toMatchObject({ kind: "aborted" })
  })

  test("drops transition operations this build does not know", () => {
    const input = snapshot(true)
    input.turn!.state = "applying"
    const unknown = "renamed_step" as ArenaActiveOperation
    input.turn!.activeOperations = ["applying_changes", unknown]
    input.turn!.operationProgress = [
      { operation: unknown, startedAt: 10, finishedAt: 20, state: "completed" },
      { operation: "applying_changes", startedAt: 20, state: "running" },
    ]
    // `project` validates against the snapshot schema, so an unknown name that got through throws.
    const projected = project(input)
    expect(projected.turn?.activeOperations).toEqual(["applying_changes"])
    expect(projected.turn?.operationProgress).toEqual([
      { operation: "applying_changes", startedAt: 20, state: "running" },
    ])
  })

  test.each([false, true])(
    "explains exhausted output recovery without revealing the contestant, revealed=%s",
    (revealed) => {
      const input = snapshot(revealed)
      input.runs[0]!.runState = "error"
      input.runs[0]!.error = `${ArenaResponseRecovery.EXHAUSTED}\nprivate-provider detail`
      const output = project(input)
      expect(output.runs[0]?.error).toBe(ArenaResponseRecovery.EXHAUSTED)
      expect(output.runs[0]?.error).not.toContain("private-provider")
    },
  )

  test.each([false, true])(
    "explains exhausted idle recovery without exposing provider details, revealed=%s",
    (revealed) => {
      const input = snapshot(revealed)
      input.runs[0]!.runState = "error"
      input.runs[0]!.error = JSON.stringify({
        name: "APIError",
        data: { message: ArenaResponseRecovery.IDLE_EXHAUSTED, detail: "private-provider" },
      })
      expect(project(input).runs[0]?.error).toBe(ArenaResponseRecovery.IDLE_EXHAUSTED)
    },
  )

  test.each([false, true])(
    "explains exhausted pre-header timeouts without exposing provider details, revealed=%s",
    (revealed) => {
      const input = snapshot(revealed)
      input.runs[0]!.runState = "error"
      input.runs[0]!.error = JSON.stringify({
        name: "APIError",
        data: { message: ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED, detail: "private-provider" },
      })
      expect(project(input).runs[0]?.error).toBe(ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED)
    },
  )

  test.each([false, true])("explains a blocked conversation only after reveal, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = `Contestant assistant error: ${JSON.stringify({
      name: "APIError",
      data: { statusCode: 400, message: conversationBlockedMessage, responseBody: "private provider detail" },
    })}`
    expect(project(input).runs[0]?.error).toBe(revealed ? conversationBlockedMessage : "Contestant run failed")
  })

  test.each([false, true])("asks the voter to shorten a request no model call can take, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = JSON.stringify({ name: "APIError", data: { message: requestTooLargeMessage } })
    expect(project(input).runs[0]?.error).toBe(requestTooLargeMessage)
  })

  test.each([false, true])("says the changes were not saved after the model's own error, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "error"
    input.runs[0]!.startedAt = new Date("2026-08-05T12:00:00.000Z")
    const shown = (error: string, save = "ArenaGitOperationError: warning: private-path") => {
      input.runs[0]!.error = `Arena result finalization failed\n${save}`
      input.runs[0]!.errorBeforeSave = error
      return project(input).runs[0]?.error
    }
    const lost = "This side’s changes could not be saved."
    expect(shown(requestTooLargeMessage)).toBe(`${requestTooLargeMessage} ${lost}`)
    // Nothing was preserved here, whatever the model's error says when the save works.
    expect(shown(ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED)).toBe(
      `No response arrived before the request timed out. Retry to continue. ${lost}`,
    )
    // The blind view masks the model's own words, not that the changes are gone.
    const masked = "Contestant assistant error: private-provider failure"
    expect(shown(masked)).toBe(`${revealed ? masked : "Contestant run failed"}. ${lost}`)
    expect(shown(conversationBlockedMessage)).toBe(
      `${revealed ? conversationBlockedMessage : "Contestant run failed."} ${lost}`,
    )
    // Each error is read for its own cause.
    expect(shown(requestTooLargeMessage, "Git timed out while saving worktree changes")).toBe(
      `${requestTooLargeMessage} Git timed out before this side’s changes could be saved.`,
    )
    expect(shown(requestTooLargeMessage, SIDE_FILES_DELETED_MESSAGE)).toBe(
      `${requestTooLargeMessage} ${SIDE_FILES_DELETED_MESSAGE}`,
    )
    expect(shown(requestTooLargeMessage, `fatal: adding files failed\n${fileInUseMessage("a.txt", "Word")}`)).toBe(
      `${requestTooLargeMessage} ${fileInUseMessage("a.txt", "Word")}`,
    )
    expect(shown("Contestant assistant error: No space left on device")).not.toContain("Free some space")
    // The setup's failure can replace the save's afterwards. It is what ended the side.
    input.runs[0]!.error = "Arena environment setup failed\nprivate-path"
    expect(project(input).runs[0]?.error).toBe(revealed ? input.runs[0]!.error : "Contestant run failed")
    // An earlier attempt's result is not this one's.
    input.runs[0]!.refVerifiedAt = new Date("2026-08-05T11:59:00.000Z")
    expect(shown(requestTooLargeMessage)).toBe(`${requestTooLargeMessage} ${lost}`)
    // Only the transcripts failed, or a restart saved the side after all and kept the error.
    input.runs[0]!.refVerifiedAt = new Date("2026-08-05T12:01:00.000Z")
    for (const save of ["warning: private-path", "No space left on device"]) {
      expect(shown(ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED, save)).toBe(
        ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED,
      )
    }
  })

  test.each([false, true])("does not blame the contestant when only the save failed, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    const run = input.runs[0]!
    run.runState = "error"
    run.startedAt = new Date("2026-08-05T12:00:00.000Z")
    run.error = "Arena result finalization failed\nArenaGitOperationError: warning: private-path"
    const shown = () => project(input).runs[0]?.error
    const lost = "This side’s changes could not be saved."
    expect(shown()).toBe(revealed ? run.error : lost)
    // An earlier attempt's result is not this one's.
    run.refVerifiedAt = new Date("2026-08-05T11:59:00.000Z")
    expect(shown()).toBe(revealed ? run.error : lost)
    // The contestant failed too, before its own error was kept.
    run.failure = "model"
    expect(shown()).toBe(revealed ? run.error : "Contestant run failed")
    run.failure = undefined
    // The changes were saved, and something after that failed.
    run.refVerifiedAt = new Date("2026-08-05T12:01:00.000Z")
    expect(shown()).toBe(revealed ? run.error : "Something went wrong while saving this side’s result.")
  })

  test.each([false, true])("names the program that kept a file from being saved, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "error"
    const message = fileInUseMessage("Temp/UnityLockfile", "Unity Editor")
    input.runs[0]!.error = `Arena result finalization failed\nArenaGitOperationError: error: open("Temp/UnityLockfile"): Permission denied\n${message}\n    at private-path`
    expect(project(input).runs[0]?.error).toBe(
      "Unity Editor has “Temp/UnityLockfile” open, so this side’s changes could not be saved. Close it and try again.",
    )
  })

  test.each([false, true])("hides billing details in payment errors, revealed=%s", (revealed) => {
    const input = snapshot(revealed)
    input.runs[0]!.runState = "error"
    input.runs[0]!.error = `Contestant assistant error: ${JSON.stringify({
      name: "APIError",
      data: {
        statusCode: 402,
        responseBody: JSON.stringify({ error: { code: "arena_credit_limit", model: "private-model" } }),
      },
    })}`
    const output = project(input)
    expect(output.runs[0]?.error).toBe("The agent could not complete this run.")
    expect(output.runs[0]?.error).not.toMatch(/credit|spending|payment|budget/i)
    expect(JSON.stringify(output)).not.toContain("private-model")
  })
  test("keeps the battle end boundary stable after background updates", () => {
    const input = snapshot(true)
    const endedAt = new Date("2026-08-05T12:05:00.000Z")
    const turn = {
      ...input.turn!,
      state: "complete" as const,
      transitionTimestamps: { complete: endedAt },
      updatedAt: new Date("2026-08-05T12:10:00.000Z"),
    }
    const value = project({ ...input, turn, history: [turn] })
    expect(value.history[0]?.endedAt).toBe(endedAt.toISOString())
    expect(value.turn?.endedAt).toBe(endedAt.toISOString())
    const discarded = { ...turn, state: "discarded" as const, transitionTimestamps: { discarded: endedAt } }
    expect(project({ ...input, turn: discarded, history: [discarded] }).history[0]?.endedAt).toBe(endedAt.toISOString())
    expect(project(snapshot(false)).turn?.endedAt).toBeUndefined()
  })

  test("projects stoppingAt and canDiscardBattle while a battle is stopping", () => {
    const input = snapshot(false)
    const stoppingAt = new Date("2026-08-05T12:04:00.000Z")
    const turn = {
      ...input.turn!,
      state: "stopping" as const,
      transitionTimestamps: { stopping: stoppingAt },
    }
    const output = project({ ...input, turn })
    expect(output.turn?.canDiscardBattle).toBe(true)
    expect(output.turn?.stoppingAt).toBe(stoppingAt.toISOString())
  })

  test("shows single-agent rating state and reveals identity only after its separate thumbs vote", () => {
    const input = snapshot(false)
    input.singleAgentRating = {
      _id: "single-agent|canonical",
      sessionID: "canonical",
      messageID: "message",
      modelSize: "frontier",
      assignment: input.turn!.placement.a,
      createdAt: input.chat.createdAt,
      updatedAt: input.chat.updatedAt,
    }

    expect(project(input).singleAgent).toEqual({
      id: "single-agent|canonical",
      modelSize: "frontier",
      ratingRequired: true,
      completed: false,
      stopped: false,
      revealed: false,
    })

    input.singleAgentRating.completedAt = input.chat.updatedAt
    const hidden = project(input)
    expect(hidden.singleAgent).toEqual({
      id: "single-agent|canonical",
      modelSize: "frontier",
      ratingRequired: true,
      completed: true,
      stopped: false,
      revealed: false,
    })
    expect(JSON.stringify(hidden.singleAgent)).not.toContain("GLM 5.2")

    input.singleAgentRating.vote = "up"
    input.singleAgentRating.voteAt = input.chat.updatedAt
    input.singleAgentRating.revealAt = input.chat.updatedAt
    const revealed = project(input)
    expect(revealed.singleAgent).toEqual({
      id: "single-agent|canonical",
      modelSize: "frontier",
      ratingRequired: false,
      completed: true,
      stopped: false,
      revealed: true,
      vote: "up",
      identity: { name: "GLM 5.2" },
    })
  })

  test("shows the fixed Medium identity without requiring a rating", () => {
    const input = snapshot(false)
    input.singleAgentRating = {
      _id: "single-agent|medium",
      sessionID: "canonical",
      messageID: "message",
      modelSize: "medium",
      assignment: input.turn!.placement.a,
      createdAt: input.chat.createdAt,
      updatedAt: input.chat.updatedAt,
    }

    expect(project(input).singleAgent).toEqual({
      id: "single-agent|medium",
      modelSize: "medium",
      ratingRequired: false,
      completed: false,
      stopped: false,
      revealed: true,
      identity: { name: "GPT Luna 5.6 Xhigh" },
    })
  })

  test("offers a stopped frontier rating without requiring it", () => {
    const input = snapshot(false)
    input.singleAgentRating = {
      _id: "single-agent|stopped",
      sessionID: "canonical",
      messageID: "message",
      modelSize: "frontier",
      assignment: input.turn!.placement.a,
      completedAt: input.chat.updatedAt,
      stoppedAt: input.chat.updatedAt,
      createdAt: input.chat.createdAt,
      updatedAt: input.chat.updatedAt,
    }

    const stopped = project(input)
    expect(stopped.singleAgent).toEqual({
      id: "single-agent|stopped",
      modelSize: "frontier",
      ratingRequired: false,
      completed: true,
      stopped: true,
      revealed: false,
    })
    expect(JSON.stringify(stopped.singleAgent)).not.toContain("GLM 5.2")
  })

  test("keeps legacy ratings visible without retroactively requiring a vote", () => {
    const input = snapshot(false)
    input.singleAgentRating = {
      _id: "single-agent|legacy",
      sessionID: "canonical",
      messageID: "message",
      assignment: input.turn!.placement.a,
      completedAt: input.chat.updatedAt,
      createdAt: input.chat.createdAt,
      updatedAt: input.chat.updatedAt,
    }

    expect(project(input).singleAgent).toMatchObject({
      id: "single-agent|legacy",
      modelSize: "frontier",
      ratingRequired: false,
      completed: true,
    })
  })

  test("does not expose identity, usage, cost, or private configuration before a decision", () => {
    const value = project(snapshot(false))
    const json = JSON.stringify(value)
    expect(value.runs[0]?.identity).toBeUndefined()
    expect(json).not.toContain("anthropic/")
    expect(json).not.toContain("private-assignment")
    expect(json).not.toContain("cid_private-participant")
    expect(json).not.toContain("modelPool")
    expect(value.runs[0]?.selectable).toBe(false)
    expect(value.turn?.selectedEarly).toBeUndefined()
  })

  test("exposes only a boolean selectability signal before a decision", () => {
    const input = snapshot(false)
    input.runs[0]!.selectable = true
    input.runs[0]!.diff = { files: 1, additions: 1, deletions: 0 }
    input.runs[0]!.durationMs = 125
    const value = project(input)
    expect(value.runs[0]?.selectable).toBe(true)
    expect(value.runs[0]?.durationMs).toBe(125)
    expect(JSON.stringify(value)).not.toContain("private-assignment")
  })

  test("sends when a side waited for the user, its last wait open only while the side runs", () => {
    const input = snapshot(false)
    const run = input.runs[0]!
    run.runState = "pending"
    run.startedAt = new Date("2026-08-05T12:00:00.000Z")
    run.userWaits = {
      per_1: { askedAt: new Date("2026-08-05T12:03:00.000Z"), endedAt: new Date("2026-08-05T12:05:00.000Z") },
      frm_1: { askedAt: new Date("2026-08-05T12:04:00.000Z"), endedAt: new Date("2026-08-05T12:06:00.000Z") },
      frm_2: { askedAt: new Date("2026-08-05T12:10:00.000Z") },
    }
    expect(project(input).runs[0]?.userWaits).toEqual([
      { startedAt: "2026-08-05T12:03:00.000Z", endedAt: "2026-08-05T12:06:00.000Z" },
      { startedAt: "2026-08-05T12:10:00.000Z" },
    ])

    run.runState = "stopped"
    run.completedAt = new Date("2026-08-05T12:12:00.000Z")
    expect(project(input).runs[0]?.userWaits?.at(-1)).toEqual({
      startedAt: "2026-08-05T12:10:00.000Z",
      endedAt: "2026-08-05T12:12:00.000Z",
    })
  })

  test("names the files of an open merge once the result that holds them is saved", () => {
    const input = snapshot(false)
    const run = input.runs[0]!
    run.finalCommit = "commit"
    run.applicability = "applicable"
    run.unmergedPaths = ["conflicted.txt"]
    expect(project(input).runs[0]?.unmergedPaths).toEqual(["conflicted.txt"])

    // A reply can finish the merge, and the recorded result is then the earlier attempt's.
    run.runState = "pending"
    expect(project(input).runs[0]?.unmergedPaths).toBeUndefined()
    run.runState = "error"
    run.applicability = "unknown"
    expect(project(input).runs[0]?.unmergedPaths).toBeUndefined()

    run.applicability = "applicable"
    run.unmergedPaths = []
    expect(project(input).runs[0]).not.toHaveProperty("unmergedPaths")
  })

  test("offers an answered side that only waits for a command until the battle moves on", () => {
    const input = snapshot(false)
    const turn = input.turn!
    const run = { ...input.runs[0]!, runState: "pending" as const, waitingForCommand: true }
    turn.state = "running"
    delete run.finalizedAt
    const selectable = (patch: Partial<typeof input.runs[0]> = {}) =>
      project({ ...input, runs: [{ ...run, ...patch }] }).runs[0]?.selectable
    expect(selectable()).toBe(true)
    // The vote ended the wait and the result is being saved.
    expect(selectable({ runState: "complete" })).toBe(true)
    expect(selectable({ waitingForCommand: false })).toBe(false)
    // A restart cut the wait off, the save failed, or the saved result cannot be chosen.
    expect(selectable({ runState: "interrupted" })).toBe(false)
    expect(selectable({ runState: "error" })).toBe(false)
    expect(selectable({ runState: "complete", finalizedAt: now() })).toBe(false)
    turn.state = "stopping"
    expect(selectable()).toBe(false)
  })

  test("keeps a finalized empty result selectable", () => {
    const input = snapshot(false)
    input.runs[0]!.selectable = true
    input.runs[0]!.diff = { files: 0, additions: 0, deletions: 0 }

    expect(project(input).runs[0]?.selectable).toBe(true)
  })

  test("projects a missing trunk as a durable blocked state", () => {
    const input = snapshot(false)
    input.chat.status = "blocked"
    input.chat.blockedReason = "The trunk worktree is unavailable."

    expect(project(input).chat).toMatchObject({
      status: "blocked",
      blockedReason: "The trunk worktree is unavailable.",
    })
  })

  test("projects workspace lifecycle metadata without copy identities and preserves inactive routes", () => {
    const input = snapshot(true)
    const omissions = [
      {
        relativePath: "cache.bin",
        fileType: "file" as const,
        logicalBytes: 42,
        sourceIdentity: "/repo/cache.bin:identity",
        omissionReason: "ignored_file_too_large" as const,
      },
    ]
    input.runs[0]!.worktreeName = "generation-1-a"
    input.runs[0]!.branchAtRun = "main"
    input.runs[0]!.retention = "retained_until_next_send"
    input.chat.retainedWinner = {
      runID: "run-a",
      worktree: "/worktree-a",
      resultRef: "refs/battles/chat/1/selected",
      state: "live",
    }
    input.turn!.warmPreparation = {
      generation: 2,
      state: "ready",
      worktrees: {
        a: {
          side: "a",
          name: "generation-2-a",
          directory: "/worktree-2-a",
          branch: "main",
          sourceCommit: "base",
          copyManifestID: "manifest",
          ready: true,
        },
        b: {
          side: "b",
          name: "generation-2-b",
          directory: "/worktree-2-b",
          branch: "main",
          sourceCommit: "base",
          copyManifestID: "manifest",
          ready: true,
        },
      },
    }
    input.runs[0]!.copyOmissions = omissions
    input.runs[0]!.services = [
      {
        kind: "environment",
        command: "Arena preview environment",
        args: [],
        env: { PASEO_PORT: "43121" },
        relativeCwd: ".",
        listeners: [{ port: 43121, alias: "PASEO_PORT", verifiedAt: now() }],
        proxyRoutes: [{ hostname: "reserved.localhost", active: true }],
        capturedAt: now(),
        verifiedAt: now(),
      },
      {
        kind: "owned_process",
        command: "npm run dev",
        args: [],
        env: {},
        relativeCwd: ".",
        listeners: [{ port: 43121, alias: "PASEO_PORT", verifiedAt: now() }],
        proxyRoutes: [
          { hostname: "active.localhost", url: "http://active.localhost", active: true },
          { hostname: "inactive.localhost", active: false },
        ],
        capturedAt: now(),
        verifiedAt: now(),
      },
    ]
    input.turn!.transitionEvent = {
      id: "transition-1",
      previousWinningRunID: "run-old",
      stoppedCommands: [
        {
          command: "npm run dev",
          relativeCwd: ".",
          status: "stopped",
          verified: true,
          listeners: [{ alias: "PASEO_PORT" }, { alias: "PASEO_PORT2" }, { alias: "PASEO_PORT3" }],
        },
      ],
      copyOmissions: omissions,
      summary: {
        commandsStopped: 1,
        commandsAlreadyAbsent: 0,
        stopFailures: 0,
        listenersReleased: 3,
        pathsOmitted: 1,
      },
      createdAt: now(),
    }

    const value = project(input)
    expect(value.environment).toEqual({
      retainedWinner: {
        runID: "run-a",
        side: "a",
        worktreeName: "generation-1-a",
        branch: "main",
        state: "live",
      },
      warmPair: {
        generation: 2,
        state: "ready",
        sides: [
          { side: "a", worktreeName: "generation-2-a", branch: "main", ready: true },
          { side: "b", worktreeName: "generation-2-b", branch: "main", ready: true },
        ],
      },
    })
    expect(value.runs[0]?.copyOmissions).toEqual([
      { relativePath: "cache.bin", omissionReason: "ignored_file_too_large" },
    ])
    expect(value.runs[0]?.services?.[0]?.proxyRoutes).toEqual([
      { hostname: "active.localhost", url: "http://active.localhost", active: true },
      { hostname: "inactive.localhost", active: false },
    ])
    expect(value.runs[0]?.services).toHaveLength(1)
    expect(value.runs[0]?.services?.[0]?.kind).toBe("owned_process")
    expect(value.turn?.transition?.copyOmissions).toEqual([
      { relativePath: "cache.bin", omissionReason: "ignored_file_too_large" },
    ])
    expect(value.turn?.transition?.stoppedCommands[0]?.listeners).toEqual([
      { alias: "PASEO_PORT" },
      { alias: "PASEO_PORT2" },
      { alias: "PASEO_PORT3" },
    ])
    expect(value.turn?.transition?.summary.listenersReleased).toBe(3)
    expect(JSON.stringify(value)).not.toContain("sourceIdentity")
    expect(JSON.stringify(value)).toContain("inactive.localhost")
  })

  test("normalizes Mongo's null stopped-resolution side", () => {
    const input = snapshot(true)
    input.turn!.state = "discarded"
    input.turn!.resolution = {
      kind: "stopped",
      resolution: "discard",
      appliedSide: null,
    } as unknown as NonNullable<BattleSnapshot["turn"]>["resolution"]

    expect(project(input).turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
  })

  test("reveals only the human identity after a decision", () => {
    const input = snapshot(true)
    const value = project({ ...input, history: input.turn ? [input.turn] : [] })
    const json = JSON.stringify(value)
    expect(input.runs[0]?.assignment.model).toBeUndefined()
    expect(value.runs[0]?.identity).toEqual({ name: "GLM 5.2" })
    expect(value.turn?.identities).toEqual({ a: { name: "GLM 5.2" }, b: { name: "Qwen 3.8 Max" } })
    expect(value.history[0]?.identities).toEqual({
      a: { name: "GLM 5.2" },
      b: { name: "Qwen 3.8 Max" },
    })
    expect(value.turn?.canonicalUserMessageID).toBe("message-a")
    expect(value.turn?.selectedEarly).toBe(false)
    expect(value.history[0]?.canonicalUserMessageID).toBe("message-a")
    expect(value.history[0]?.canonicalLastMessageID).toBe("message-z")
    expect(value.history[0]?.selectedEarly).toBe(false)
    expect(json).not.toContain("anthropic/")
    expect(json).not.toContain("private-assignment")
  })

  test("keeps an unfinished early-selected run duration null", () => {
    const input = snapshot(true)
    const early = {
      ...input,
      turn: {
        ...input.turn!,
        resolution: { kind: "early" as const, vote: "a" as const, appliedSide: "a" as const },
        selectedEarly: true,
      },
      runs: [
        ...input.runs,
        {
          ...input.runs[0]!,
          _id: "run-b",
          side: "b" as const,
          runState: "stopped" as const,
          completedAt: undefined,
          durationMs: null,
        },
      ],
    } satisfies BattleSnapshot

    const value = project(early)

    expect(value.turn?.selectedEarly).toBe(true)
    expect(value.runs.find((run) => run.side === "b")?.durationMs).toBeNull()
  })

  test("omits early-selection state for stopped and aborted turns", () => {
    const input = snapshot(false)
    const results = [
      project({
        ...input,
        turn: {
          ...input.turn!,
          state: "awaiting_stop_resolution",
          resolution: { kind: "stopped", resolution: "discard" },
        },
      } satisfies BattleSnapshot),
      project({
        ...input,
        turn: {
          ...input.turn!,
          state: "discarded",
          resolution: { kind: "aborted", reason: "Arena startup failed" },
        },
      } satisfies BattleSnapshot),
    ]

    results.forEach((value) => {
      expect(value.turn).not.toHaveProperty("selectedEarly")
      expect(value.turn).not.toHaveProperty("endedEarly")
    })
  })

  test("offers a retry and a discard for a result that stopped before writing", () => {
    const input = snapshot(true)
    input.turn!.state = "application_failed"
    input.turn!.appliedSide = "a"
    input.turn!.gitApplication = { state: "manual", reason: "The trunk switched branches" }
    input.runs[0]!.finalCommit = "result"
    expect(project(input).turn?.canRetryResolution).toBe(true)
    expect(project(input).turn?.canDiscardWinner).toBe(true)

    // Without a finalized result there is nothing to retry, and discarding is the way out.
    input.turn!.gitApplication = { state: "blocked", reason: "setup failed" }
    input.runs[0]!.finalCommit = undefined
    expect(project(input).turn?.canRetryResolution).toBe(false)
    expect(project(input).turn?.canDiscardWinner).toBe(true)

    // Markers already in the checkout are the winner's; discarding it is no longer offered.
    input.turn!.gitApplication = { state: "conflicted", conflicts: ["a.txt"] }
    expect(project(input).turn?.canDiscardWinner).toBe(false)
  })

  test("offers the retry that finishes a promotion parked on conflicts", () => {
    // The vote already asked for the winner; the markers only interrupted it. This flag is what
    // the parked callout hangs on, so a conflicted promotion that could not be retried would
    // leave the user looking at files with no way to finish.
    const input = snapshot(true)
    input.turn!.state = "application_failed"
    input.turn!.appliedSide = "a"
    input.turn!.gitApplication = { state: "conflicted", conflicts: ["src/app.ts"] }
    input.runs[0]!.finalCommit = "result"

    expect(project(input).turn?.canRetryResolution).toBe(true)
  })

  test("produces a JSON-encodable projection without explicit undefined fields", () => {
    const input = snapshot(false)
    delete input.chat.activeTurnID
    input.chat.status = "ready"
    const value = project(input)
    expect(containsUndefined(value)).toBe(false)
    expect(() => JSON.stringify(value)).not.toThrow()
    expect(JSON.parse(JSON.stringify(value))).toMatchObject({
      chat: { status: "ready" },
      turn: { id: "turn" },
    })
  })

  test("normalizes malformed nested values without discarding healthy siblings", () => {
    const cycle: Record<string, unknown> = { retained: "cycle-value" }
    cycle.self = cycle
    const array: unknown[] = [undefined, Number.NaN, Number.POSITIVE_INFINITY, 42n, () => undefined, Symbol("x")]
    array.push(array)
    const throwing = { retained: "getter-value" }
    Object.defineProperty(throwing, "broken", {
      enumerable: true,
      get() {
        throw new Error("broken getter")
      },
    })

    const value = jsonValue({
      nested: {
        retained: true,
        missing: undefined,
        nonFinite: Number.NEGATIVE_INFINITY,
        bigint: 9_007_199_254_740_993n,
        callback: () => undefined,
        marker: Symbol("marker"),
      },
      array,
      cycle,
      throwing,
      date: new Date("2026-08-05T12:00:00.000Z"),
      invalidDate: new Date(Number.NaN),
    })

    expect(value).toEqual({
      nested: {
        retained: true,
        nonFinite: null,
        bigint: "9007199254740993",
      },
      array: [null, null, null, "42", null, null, null],
      cycle: { retained: "cycle-value" },
      throwing: { retained: "getter-value" },
      date: "2026-08-05T12:00:00.000Z",
      invalidDate: null,
    })
    expect(containsUndefined(value)).toBe(false)
    expect(() => JSON.stringify(value)).not.toThrow()
  })
})

test("keeps a trimmed run's count of left-out messages through the public snapshot schema", () => {
  // `hydrateRuns` merges the thread, with `activityOmitted`, into each run before this parse.
  const projected = project(snapshot(false))
  const parsed = parseSnapshot(
    jsonValue({
      ...projected,
      runs: projected.runs.map((run) => ({ ...run, messages: [], parts: {}, activityOmitted: 7 })),
    }),
  )
  expect(projected.runs.length).toBeGreaterThan(0)
  expect(parsed.runs.map((run) => run.activityOmitted)).toEqual(projected.runs.map(() => 7))
})

test("exposes only canonical stopped-command windows, without contestant session details", () => {
  const stored = snapshot(false)
  stored.chat.shellStops = [
    { id: "sh_chat", sessionID: "canonical", startedAt: 20, stoppedAt: 40 },
    { id: "sh_side", sessionID: "side-a", startedAt: 21, stoppedAt: 40 },
  ]
  expect(project(stored).chat.shellStops).toEqual([{ startedAt: 20, stoppedAt: 40 }])
})

test("says when a turn started from uncommitted work, through the public snapshot schema", () => {
  const input = snapshot(false)
  const baseSnapshot = { canonicalHead: "base", tree: "tree", indexTree: "index", permanentRef: "refs/battles/x" }
  const published = (turn: BattleSnapshot["turn"]) =>
    parseSnapshot(jsonValue(project({ ...input, turn }))).turn?.startedWithUncommittedWork
  // The base is then a snapshot commit of that work on top of the checkout's HEAD.
  expect(published({ ...input.turn!, frozenBaseSHA: "snapshot", baseSnapshot })).toBe(true)
  expect(published({ ...input.turn!, baseSnapshot })).toBeUndefined()
  expect(published(input.turn)).toBeUndefined()
})
