import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { Effect, Layer, type Scope } from "effect"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ArenaService } from "@/arena/service"
import { connectLocalStore } from "@/arena/local-store"
import type { ChatDocument, RunDocument, TurnDocument } from "@/arena/records"
import { recoverOnce, setStoreForTest } from "@/arena/runtime"
import {
  MessageID,
  MoveSessionService,
  PartID,
  Permission,
  Question,
  Session,
  SessionID,
  SessionPrompt,
  SessionStatus,
} from "@/arena/session-runtime"
import type { ArenaTranscriptEntry } from "@/arena/session-runtime/schema"
import { Config } from "@/config/config"
import { Git } from "@/git"
import { Image } from "@/image/image"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"

// The service's half of reading a live root from the run's prompt; v2-root-read-from-prompt.test.ts
// covers the session's. The steer actions go through `hydrateRuns` for the snapshot they answer with,
// as a subscribe does, without the service discovery that reads the host's process table.
const now = new Date("2026-12-06T00:00:00Z")
const assignment = { assignmentID: "assignment", model: "Contestant", requestedReasoning: {}, enforcedReasoning: {} }
// Side a has sent its prompt; side b is ready but has not, so its root is still only the forked chat.
const rootA = SessionID.make("ses_root_a")
const rootB = SessionID.make("ses_root_b")
// Message IDs sort in the order they were written, as Core's do.
const promptID = MessageID.make("msg_0100_prompt")
const answerID = MessageID.make("msg_0101_answer")
const steerID = MessageID.make("msg_0102_steer")

function entry(sessionID: SessionID, id: MessageID, role: "user" | "assistant", parentID?: MessageID) {
  const info =
    role === "user"
      ? { id, sessionID, role, time: { created: 1 }, agent: "build", model: { providerID: "arena", modelID: "a" } }
      : {
          id,
          sessionID,
          role,
          time: { created: 1, completed: 2 },
          parentID,
          providerID: "arena",
          modelID: "a",
          mode: "build",
          agent: "build",
          path: { cwd: "/repo", root: "/repo" },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }
  return {
    info,
    parts: [{ id: PartID.make(id as never, 0), sessionID, messageID: id, type: "text", text: String(id) }],
  } as unknown as ArenaTranscriptEntry
}

/** A root forked from a two-turn chat. Side a's adds its prompt and the first answer to it. */
function root(sessionID: SessionID, prompted: boolean) {
  const forked = [0, 1].flatMap((turn) => {
    const user = MessageID.make(`msg_000${turn}_earlier`)
    return [entry(sessionID, user, "user"), entry(sessionID, MessageID.make(`msg_000${turn}_reply`), "assistant", user)]
  })
  return prompted
    ? [...forked, entry(sessionID, promptID, "user"), entry(sessionID, answerID, "assistant", promptID)]
    : forked
}

const chat: ChatDocument = {
  _id: "chat",
  repository: { projectID: "project", root: "/repo" },
  initialCanonicalSHA: "base",
  currentCanonicalSHA: "base",
  canonicalSessionID: "ses_canonical",
  canonicalTranscriptVersion: 1,
  canonicalTranscriptHash: "hash",
  turnCount: 3,
  status: "battle_active",
  activeTurnID: "turn",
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

const turn: TurnDocument = {
  _id: "turn",
  chatID: chat._id,
  turnIndex: 2,
  userPrompt: "prompt",
  frozenBaseSHA: "base",
  sourceCanonicalSessionID: chat.canonicalSessionID,
  canonicalTranscriptHash: "hash",
  pair: ["hidden/a", "hidden/b"],
  placement: { a: assignment, b: { ...assignment, assignmentID: "assignment-b" } },
  runIDs: { a: "run-a", b: "run-b" },
  state: "running",
  transitionTimestamps: { running: now },
  comparisonState: "pending",
  createdAt: now,
  updatedAt: now,
}

function run(side: "a" | "b", rootSessionID: SessionID, prompted: boolean): RunDocument {
  return {
    _id: `run-${side}`,
    turnID: turn._id,
    side,
    rootSessionID,
    descendantSessionIDs: [],
    sourceCanonicalSessionID: chat.canonicalSessionID,
    forkOperationID: `fork-${side}`,
    moveOperationID: `move-${side}`,
    proxyAssignmentID: `assignment-${side}`,
    assignment,
    worktree: `/repo/.agent-duel/turn-${side}`,
    worktreeCreatedAt: now,
    readyAt: now,
    ...(prompted ? { startedAt: now, promptMessageID: promptID } : {}),
    durationMs: null,
    runState: "pending",
    retries: [],
    permissionOutcomes: [],
    questionOutcomes: [],
    toolCount: 0,
    testCommands: [],
    createdAt: now,
    updatedAt: now,
  }
}

const fixture = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "arena-live-root-read-"))),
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
  // Nothing here was interrupted, so recovery has nothing to do.
  yield* Effect.promise(() => recoverOnce(async () => {}))
  yield* Effect.promise(() => store.createChat(chat))
  yield* Effect.promise(() => store.createTurn(turn))
  yield* Effect.promise(() => store.saveRun(run("a", rootA, true)))
  yield* Effect.promise(() => store.saveRun(run("b", rootB, false)))

  const transcripts = new Map([
    [rootA, root(rootA, true)],
    [rootB, root(rootB, false)],
  ])
  const inbox = new Map([[rootA, [entry(rootA, steerID, "user")]]])
  /** Every transcript read the service asked for, with where it started. */
  const reads: { sessionID: string; from?: string }[] = []
  const serviceLayer = ArenaService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Session, {
          messages: (input) =>
            Effect.sync(() => {
              reads.push({ sessionID: input.sessionID, ...(input.from === undefined ? {} : { from: input.from }) })
              const whole = transcripts.get(input.sessionID) ?? []
              if (input.from === undefined) return whole
              const start = whole.findIndex((item) => item.info.id === input.from)
              return start < 0 ? [] : whole.slice(start)
            }),
          pending: (input) => Effect.sync(() => inbox.get(input.sessionID) ?? []),
          cancelPending: (input) =>
            Effect.sync(() => {
              const withdrawn = new Set<string>(input.messageIDs)
              inbox.set(
                input.sessionID,
                (inbox.get(input.sessionID) ?? []).filter((item) => !withdrawn.has(item.info.id)),
              )
            }),
          children: () => Effect.succeed([]),
        }),
        Layer.mock(SessionStatus, { get: () => Effect.succeed({ type: "busy" }) }),
        Layer.mock(Permission, { list: () => Effect.succeed([]) }),
        Layer.mock(Question, { list: () => Effect.succeed([]) }),
        Layer.mock(SessionPrompt, {
          cancel: () => Effect.void,
          holdChildResults: () => Effect.void,
        }),
        Layer.mock(InstanceStore.Service, { provide: (_input, effect) => effect as never }),
        Layer.mock(Config.Service, {}),
        Layer.mock(Git.Service, {}),
        Layer.mock(Image.Service, {}),
        Layer.mock(Worktree.Service, {}),
        Layer.mock(MoveSessionService, {}),
        Layer.mock(LocationServiceMap.Service, {}),
      ),
    ),
  )
  const arena = yield* ArenaService.Service.pipe(Effect.provide(yield* Layer.build(serviceLayer)))
  return { arena, reads }
})

const live = (name: string, body: Effect.Effect<void, unknown, Scope.Scope>) =>
  test(name, () => Effect.runPromise(Effect.scoped(body)))

/** The thread an answer shows for a side, by message ID. */
const thread = (answer: { runs: readonly { id: string; messages?: readonly unknown[] }[] }, runID: string) =>
  answer.runs.find((item) => item.id === runID)?.messages?.map((message) => (message as { id: string }).id)

live(
  "withdrawing a queued steer reads each live root from its prompt, and an unprompted root not at all",
  Effect.gen(function* () {
    const { arena, reads } = yield* fixture
    const answer = yield* arena.discardSteer("run-a", [steerID])

    // One read for the steer check, one for the snapshot the action answers with.
    expect(reads).toEqual([
      { sessionID: rootA, from: promptID },
      { sessionID: rootA, from: promptID },
    ])
    expect(thread(answer, "run-a")).toEqual([promptID, answerID])
    expect(thread(answer, "run-b")).toEqual([])
  }),
)

live(
  "Send now reads each live root from its prompt, and an unprompted root not at all",
  Effect.gen(function* () {
    const { arena, reads } = yield* fixture
    const answer = yield* arena.interruptSteer("run-a", steerID)

    expect(reads).toEqual([
      { sessionID: rootA, from: promptID },
      { sessionID: rootA, from: promptID },
    ])
    expect(thread(answer, "run-a")).toEqual([promptID, answerID, steerID])
    expect(thread(answer, "run-b")).toEqual([])
  }),
)
