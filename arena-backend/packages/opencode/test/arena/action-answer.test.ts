import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, Layer, Schema, type Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { Session as CoreSession } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ArenaService } from "@/arena/service"
import { connectLocalStore } from "@/arena/local-store"
import type { ChatDocument, RunDocument, TurnDocument } from "@/arena/records"
import { setStoreForTest } from "@/arena/runtime"
import { ArenaTranscriptArtifact } from "@/arena/transcript-artifact"
import {
  Session,
  SessionPrompt,
  SessionStatus,
  Permission,
  Question,
  MoveSessionService,
  sessionNode,
  locationServiceMapNode,
} from "@/arena/session-runtime"
import { Config } from "@/config/config"
import { Git } from "@/git"
import { Image } from "@/image/image"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"
import { globalProjectNode } from "../../../core/test/lib/project"
import { promptLocationNode } from "../../../core/test/fixture/prompt-location"
import { offlineModels } from "../../../core/test/fixture/models"

// An action's answer and the resolve before a send carry the battle's controls. The app keeps the
// threads it shows and resubscribes after every action, and that snapshot brings them, so building
// them here as well decoded both contestants' archives of the whole chat a second time per click.
// Built like `rewind-reconciliation.test.ts`: the legacy fixtures import unavailable Core modules.

const coreLayer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node, SessionProjector.node, CoreSession.node, sessionNode]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    Project.node.replace(globalProjectNode),
    LocationServiceMap.node.replace(promptLocationNode),
    locationServiceMapNode.replace(promptLocationNode),
    SessionExecution.node.replace(SessionExecution.noopLayer),
    offlineModels,
  ],
)
const it = {
  live: <A, E>(name: string, body: () => Effect.Effect<A, E, Layer.Success<typeof coreLayer> | Scope.Scope>) =>
    test(name, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const context = yield* Layer.build(coreLayer)
          return yield* body().pipe(Effect.provide(context))
        }).pipe(Effect.scoped),
      ),
    ),
}
const now = new Date("2026-12-06T00:00:00Z")
const assignment = {
  assignmentID: "assignment",
  model: "Contestant",
  requestedReasoning: {},
  enforcedReasoning: {},
}

const fixture = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "arena-answer-"))),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  )
  const store = yield* Effect.acquireRelease(
    Effect.promise(() => connectLocalStore({ directory })),
    (store) => Effect.promise(() => store.close()),
  )
  const previous = process.env.OPENCODE_ARENA
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      setStoreForTest(undefined)
      if (previous === undefined) delete process.env.OPENCODE_ARENA
      else process.env.OPENCODE_ARENA = previous
    }),
  )
  const native = yield* Session
  const core = yield* CoreSession.Service
  const canonical = yield* core.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) })
  const database = yield* Database.Service
  const chat: ChatDocument = {
    _id: "chat",
    repository: { projectID: "project", root: directory },
    initialCanonicalSHA: "base",
    currentCanonicalSHA: "base",
    canonicalSessionID: canonical.id,
    canonicalTranscriptVersion: 1,
    canonicalTranscriptHash: "hash",
    turnCount: 1,
    status: "ready",
    // No checkout or environments are needed to answer for a decided battle.
    checkoutEvicted: true,
    agentDuelCommit: "commit",
    agentDuelBuildNumber: 0,
    opencodeVersion: "version",
    agentDuelVersion: "0.4.0-beta.28",
    configuration: {
      modelPool: "hash",
      agent: "hash",
      plugins: "hash",
      mcp: "hash",
      skills: "hash",
      tools: "hash",
      system: "hash",
    },
    utilityPromptVersion: "utility",
    createdAt: now,
    updatedAt: now,
  }
  const prompt: SessionMessage.User = {
    id: SessionMessage.ID.make("msg_answer_prompt"),
    type: "user",
    text: "prompt",
    time: { created: DateTime.makeUnsafe(now.getTime()) },
  }
  const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(prompt)
  yield* database.db
    .insert(SessionMessageTable)
    .values({
      id,
      type,
      data,
      session_id: canonical.id,
      seq: 0,
      time_created: now.getTime(),
      time_updated: now.getTime(),
    })
    .run()
  yield* Effect.promise(() => store.createChat(chat))
  const turn: TurnDocument = {
    _id: "turn",
    chatID: chat._id,
    turnIndex: 0,
    userPrompt: prompt.text,
    frozenBaseSHA: "base",
    sourceCanonicalSessionID: canonical.id,
    canonicalTranscriptHash: "hash",
    canonicalUserMessageID: String(prompt.id),
    canonicalGraftedAt: now,
    pair: ["hidden/a", "hidden/b"],
    placement: { a: assignment, b: { ...assignment, assignmentID: "assignment-b" } },
    runIDs: { a: "run-a", b: "run-b" },
    state: "complete",
    resolution: { kind: "vote", vote: "a", appliedSide: "a" },
    vote: "a",
    transitionTimestamps: { complete: now },
    comparisonState: "skipped",
    createdAt: now,
    updatedAt: now,
  }
  yield* Effect.promise(() => store.createTurn(turn))
  for (const side of ["a", "b"] as const) {
    const runID = `run-${side}`
    const rootSessionID = `ses_answer_${side}`
    const run = {
      _id: runID,
      turnID: turn._id,
      side,
      rootSessionID,
      descendantSessionIDs: [],
      sourceCanonicalSessionID: canonical.id,
      forkOperationID: `fork-${side}`,
      moveOperationID: `move-${side}`,
      promptMessageID: `msg_${side}_prompt`,
      proxyAssignmentID: turn.placement[side].assignmentID,
      assignment: turn.placement[side],
      worktree: join(directory, side),
      worktreeName: side,
      worktreeCreatedAt: now,
      readyAt: now,
      startedAt: now,
      completedAt: now,
      archivedAt: now,
      worktreeRemovedAt: now,
      durationMs: 1000,
      runState: "complete",
      retries: [],
      permissionOutcomes: [],
      questionOutcomes: [],
      toolCount: 0,
      testCommands: [],
      archiveComplete: true,
      selectable: true,
      createdAt: now,
      updatedAt: now,
    } satisfies RunDocument
    yield* Effect.promise(() => store.runs.insertOne(run))
    // The archive holds the whole chat the run was forked from, then this turn's prompt and answer.
    const message = (messageID: string, role: string, text: string, created: number) => ({
      info: { id: messageID, sessionID: rootSessionID, role, time: { created } },
      parts: [{ id: `prt_${messageID}`, messageID, sessionID: rootSessionID, type: "text", text }],
    })
    yield* Effect.promise(() =>
      ArenaTranscriptArtifact.write(store, {
        runID,
        turnID: turn._id,
        archived: [
          {
            sessionID: rootSessionID,
            messages: [
              message(`msg_${side}_earlier`, "user", "an earlier turn", 1),
              message(`msg_${side}_prompt`, "user", "prompt", 2),
              message(`msg_${side}_answer`, "assistant", `answer ${side}`, 3),
            ],
          },
        ],
      }),
    )
  }
  // Every archive decode starts with reading the run's transcript artifact.
  const reads = { transcripts: 0 }
  const findOne = store.artifacts.findOne.bind(store.artifacts)
  store.artifacts.findOne = ((...args: Parameters<typeof findOne>) => {
    if (JSON.stringify(args[0]).includes("|transcript")) reads.transcripts++
    return findOne(...args)
  }) as typeof store.artifacts.findOne
  const serviceLayer = ArenaService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Session, { canonicalMessages: native.canonicalMessages, messages: native.messages }),
        Layer.mock(Config.Service, {}),
        // Every engine call that reaches a contestant's folder goes through the instance store.
        Layer.mock(InstanceStore.Service, { provide: (_input, effect) => effect }),
        Layer.mock(Git.Service, {
          run: () =>
            Effect.succeed({
              exitCode: 0,
              text: () => "",
              stdout: Buffer.alloc(0),
              stderr: Buffer.alloc(0),
              truncated: false,
            }),
        }),
        Layer.mock(SessionPrompt, {}),
        Layer.mock(Image.Service, {}),
        Layer.mock(SessionStatus, {}),
        Layer.mock(Permission, {}),
        Layer.mock(Question, { reply: () => Effect.void, reject: () => Effect.void }),
        Layer.mock(Worktree.Service, {}),
        Layer.mock(MoveSessionService, {}),
        Layer.mock(LocationServiceMap.Service, {}),
      ),
    ),
  )
  const arena = yield* Effect.gen(function* () {
    const context = yield* Layer.build(serviceLayer)
    return yield* ArenaService.Service.pipe(Effect.provide(context))
  })
  return { arena, chat, canonical, turn, reads }
})

it.live("reading the chat brings both threads from their archives", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const read = yield* f.arena.snapshot(f.chat._id)
    expect(read.runs.map((run) => run.messages?.length)).toEqual([2, 2])
    expect(f.reads.transcripts).toBe(2)
  }),
)

it.live("an action's answer carries the controls without decoding either archive", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    // A vote on a decided battle answers with the battle as it stands.
    const answer = yield* f.arena.vote(f.turn._id, "b")
    expect(answer.turn?.id).toBe(f.turn._id)
    expect(answer.runs.map((run) => run.id)).toEqual(["run-a", "run-b"])
    expect(answer.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
    const retried = yield* f.arena.retryComparison(f.turn._id)
    expect(retried.runs.every((run) => run.messages === undefined)).toBe(true)
    expect(f.reads.transcripts).toBe(0)
  }),
)

it.live("the resolve before a send carries the controls without decoding either archive", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const resolved = yield* f.arena.session(f.canonical.id)
    expect(resolved.chat.id).toBe(f.chat._id)
    expect(resolved.turn?.id).toBe(f.turn._id)
    expect(resolved.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
    expect(f.reads.transcripts).toBe(0)
  }),
)

it.live("a question's reply or dismissal answers with the controls without decoding either archive", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    // The answer clears the card; the resubscribe after it brings the threads.
    const replied = yield* f.arena.replyQuestion("run-a", "frm_a", [["Proceed"]])
    expect(replied.turn?.id).toBe(f.turn._id)
    expect(replied.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
    expect(replied.runs.map((run) => run.questions)).toEqual([[], []])
    const rejected = yield* f.arena.rejectQuestion("run-b", "frm_b")
    expect(rejected.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
    expect(f.reads.transcripts).toBe(0)
  }),
)

// A steer, a reply and a Retry change a contestant's thread, so their answers carry both threads:
// the app would otherwise show the old thread until the resubscribe's snapshot.
const liveBattle = (options: { failed?: boolean } = {}) =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "arena-live-answer-"))),
      (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
    )
    const store = yield* Effect.acquireRelease(
      Effect.promise(() => connectLocalStore({ directory })),
      (store) => Effect.promise(() => store.close()),
    )
    const previous = process.env.OPENCODE_ARENA
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        setStoreForTest(undefined)
        if (previous === undefined) delete process.env.OPENCODE_ARENA
        else process.env.OPENCODE_ARENA = previous
      }),
    )
    const transcripts = new Map<string, unknown[]>()
    const serviceLayer = ArenaService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Session, {
            messages: ({ sessionID }) => Effect.sync(() => (transcripts.get(sessionID) ?? []) as never),
            pending: () => Effect.succeed([]),
            children: () => Effect.succeed([]),
            get: (sessionID) => Effect.succeed({ id: sessionID, agent: "build", permission: [] } as never),
            canonicalMessages: () => Effect.succeed([]),
            cancelPending: () => Effect.void,
            removeMessage: () => Effect.void,
          }),
          Layer.mock(Config.Service, {}),
          Layer.mock(InstanceStore.Service, { provide: (_input, effect) => effect }),
          Layer.mock(Git.Service, {}),
          Layer.mock(SessionPrompt, {
            cancel: () => Effect.void,
            holdChildResults: () => Effect.void,
            steer: () => Effect.void,
          }),
          Layer.mock(Image.Service, {}),
          Layer.mock(SessionStatus, { get: () => Effect.succeed({ type: "busy" }) }),
          Layer.mock(Permission, { list: () => Effect.succeed([]) }),
          Layer.mock(Question, { list: () => Effect.succeed([]) }),
          Layer.mock(Worktree.Service, {}),
          Layer.mock(MoveSessionService, {}),
          Layer.mock(LocationServiceMap.Service, {}),
        ),
      ),
    )
    const arena = yield* Effect.gen(function* () {
      const context = yield* Layer.build(serviceLayer)
      return yield* ArenaService.Service.pipe(Effect.provide(context))
    })
    // The first call recovers the battles an engine restart cut off; this one starts after it.
    yield* arena.snapshot("none").pipe(Effect.ignore)
    const chat: ChatDocument = {
      _id: "chat",
      repository: { projectID: "project", root: directory },
      initialCanonicalSHA: "base",
      currentCanonicalSHA: "base",
      canonicalSessionID: "ses_live_canonical",
      canonicalTranscriptVersion: 1,
      canonicalTranscriptHash: "hash",
      turnCount: 1,
      status: "battle_active",
      activeTurnID: "turn",
      checkoutEvicted: true,
      agentDuelCommit: "commit",
      agentDuelBuildNumber: 0,
      opencodeVersion: "version",
      agentDuelVersion: "0.4.0-beta.28",
      configuration: {
        modelPool: "hash",
        agent: "hash",
        plugins: "hash",
        mcp: "hash",
        skills: "hash",
        tools: "hash",
        system: "hash",
      },
      utilityPromptVersion: "utility",
      createdAt: now,
      updatedAt: now,
    }
    yield* Effect.promise(() => store.createChat(chat))
    const turn: TurnDocument = {
      _id: "turn",
      chatID: chat._id,
      turnIndex: 0,
      userPrompt: "prompt",
      frozenBaseSHA: "base",
      sourceCanonicalSessionID: chat.canonicalSessionID,
      canonicalTranscriptHash: "hash",
      pair: ["hidden/a", "hidden/b"],
      placement: { a: assignment, b: { ...assignment, assignmentID: "assignment-b" } },
      runIDs: { a: "run-a", b: "run-b" },
      state: "running",
      transitionTimestamps: { running: now },
      // A failed side is finalized until a Retry claims it back.
      finalizedSides: options.failed ? ["a"] : [],
      selectableSides: [],
      comparisonState: "pending",
      createdAt: now,
      updatedAt: now,
    }
    yield* Effect.promise(() => store.createTurn(turn))
    for (const side of ["a", "b"] as const) {
      const rootSessionID = `ses_live_${side}`
      const message = (messageID: string, text: string, created: number) => ({
        info: { id: messageID, sessionID: rootSessionID, role: "user", time: { created } },
        parts: [{ id: `prt_${messageID}`, messageID, sessionID: rootSessionID, type: "text", text }],
      })
      // The prompt, then a steer still waiting for the side's next step.
      transcripts.set(rootSessionID, [
        message(`msg_${side}_prompt`, "prompt", 2),
        message(`msg_${side}_steer`, "steer", 3),
      ])
      const failed = options.failed && side === "a"
      yield* Effect.promise(() => mkdir(join(directory, side, ".git"), { recursive: true }))
      yield* Effect.promise(() =>
        store.runs.insertOne({
          _id: `run-${side}`,
          turnID: turn._id,
          side,
          rootSessionID,
          descendantSessionIDs: [],
          sourceCanonicalSessionID: chat.canonicalSessionID,
          forkOperationID: `fork-${side}`,
          moveOperationID: `move-${side}`,
          promptMessageID: `msg_${side}_prompt`,
          proxyAssignmentID: turn.placement[side].assignmentID,
          assignment: turn.placement[side],
          worktree: join(directory, side),
          worktreeName: side,
          worktreeCreatedAt: now,
          readyAt: now,
          startedAt: now,
          durationMs: null,
          runState: failed ? "error" : "pending",
          ...(failed ? { error: "The provider failed", errorRetryable: true, completedAt: now, finalizedAt: now } : {}),
          retries: [],
          permissionOutcomes: [],
          questionOutcomes: [],
          toolCount: 0,
          testCommands: [],
          selectable: false,
          createdAt: now,
          updatedAt: now,
        } satisfies RunDocument),
      )
    }
    return { arena, turn }
  })

const threads = (answer: { runs: ReadonlyArray<{ messages?: ReadonlyArray<unknown> }> }) =>
  answer.runs.map((run) => run.messages?.map((message) => (message as { id: string }).id))
const both = [
  ["msg_a_prompt", "msg_a_steer"],
  ["msg_b_prompt", "msg_b_steer"],
]

it.live("interrupting a steer answers with both threads", () =>
  Effect.gen(function* () {
    const f = yield* liveBattle()
    expect(threads(yield* f.arena.interruptSteer("run-a", "msg_a_steer"))).toEqual(both)
    // Asked again while the first interruption still targets that steer.
    expect(threads(yield* f.arena.interruptSteer("run-a", "msg_a_steer"))).toEqual(both)
  }),
)

it.live("discarding a steer answers with both threads", () =>
  Effect.gen(function* () {
    const f = yield* liveBattle()
    expect(threads(yield* f.arena.discardSteer("run-b", ["msg_b_steer"]))).toEqual(both)
  }),
)

it.live("a reply answers with both threads", () =>
  Effect.gen(function* () {
    const f = yield* liveBattle()
    expect(threads(yield* f.arena.reply(f.turn._id, "Check once more.", "a"))).toEqual(both)
  }),
)

it.live("a Retry answers with both threads", () =>
  Effect.gen(function* () {
    const f = yield* liveBattle({ failed: true })
    expect(threads(yield* f.arena.retryBattle(f.turn._id))).toEqual(both)
  }),
)
