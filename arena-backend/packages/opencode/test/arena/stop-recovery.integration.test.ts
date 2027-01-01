import { $ } from "bun"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { requestTooLargeMessage } from "@agent-duel/arena-service/request-error"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { Skill } from "@opencode/core/skill"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { refRoot } from "@/arena/git"
import { connectLocalStore } from "@/arena/local-store"
import type { Store } from "@/arena/mongo"
import type { RunDocument, TurnDocument } from "@/arena/records"
import type { SnapshotInputs } from "@/arena/research-snapshot/inputs"
import { registry, setSnapshotInputsForTest, setStoreForTest } from "@/arena/runtime"
import { ArenaService } from "@/arena/service"
import { defaultServiceAdapter, serviceOwnerID } from "@/arena/services"
import {
  MoveSessionService,
  Permission,
  Question,
  Session,
  SessionPrompt,
  SessionStatus,
} from "@/arena/session-runtime"
import type { SessionV1 } from "@/arena/session-shape"
import { Config } from "@/config/config"
import { Git } from "@/git"
import { Image } from "@/image/image"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceStore } from "@/project/instance-store"
import { MessageID, SessionID } from "@/session/schema"
import { waitForToolExecution } from "@/session/tool-execution-gate"
import { Worktree } from "@/worktree"
import { hostRepoPath } from "@/worktree/layout"
import { installOpenRouterStub, waitForTurn } from "./harness"

afterEach(() => {
  delete process.env.OPENCODE_ARENA
  delete process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS
  delete process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS
  delete process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS
  delete process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS
  setStoreForTest(undefined)
  setSnapshotInputsForTest(undefined)
  registry.assignments.clear()
})

let nextSessionSeq = 0
const nextSessionID = () => SessionID.make(`ses_stop_recovery_${++nextSessionSeq}`)

interface SessionRecord {
  info: SessionV1.SessionInfo
  messages: SessionV1.WithParts[]
}

function makeSessionInfo(id: SessionID, directory: string, title = "Fixture"): SessionV1.SessionInfo {
  const now = Date.now()
  return {
    id,
    slug: id,
    projectID: "fixture",
    directory,
    title,
    version: "2.3.2",
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
    time: { created: now, updated: now },
  }
}

function completedMessages(
  sessionID: SessionID,
  directory: string,
  promptText: string,
  error?: AssistantError,
): SessionV1.WithParts[] {
  const now = Date.now()
  const model = { providerID: Provider.ID.make("arena"), modelID: Model.ID.make("contestant") }
  const userID = MessageID.ascending()
  const assistantID = MessageID.ascending()
  return [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        agent: "build",
        model,
        time: { created: now - 50 },
      },
      parts: [
        {
          id: `prt_${userID}`,
          sessionID,
          messageID: userID,
          type: "text",
          text: promptText,
        },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        parentID: userID,
        role: "assistant",
        agent: "build",
        mode: "build",
        path: { cwd: directory, root: directory },
        ...model,
        cost: 0,
        tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
        ...(error && { error }),
        time: { created: now - 40, completed: now - 10 },
      },
      parts: [
        {
          id: `prt_${assistantID}`,
          sessionID,
          messageID: assistantID,
          type: "text",
          text: "Done.",
        },
      ],
    },
  ]
}

function inProgressMessages(sessionID: SessionID, directory: string, promptText: string): SessionV1.WithParts[] {
  const now = Date.now()
  const model = { providerID: Provider.ID.make("arena"), modelID: Model.ID.make("contestant") }
  const userID = MessageID.ascending()
  const assistantID = MessageID.ascending()
  return [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        agent: "build",
        model,
        time: { created: now - 50 },
      },
      parts: [
        {
          id: `prt_${userID}`,
          sessionID,
          messageID: userID,
          type: "text",
          text: promptText,
        },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        parentID: userID,
        role: "assistant",
        agent: "build",
        mode: "build",
        path: { cwd: directory, root: directory },
        ...model,
        cost: 0,
        tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now - 40 },
      },
      parts: [
        {
          id: `prt_${assistantID}`,
          sessionID,
          messageID: assistantID,
          type: "text",
          text: "Still working...",
        },
      ],
    },
  ]
}

type AssistantError = NonNullable<Extract<SessionV1.WithParts["info"], { role: "assistant" }>["error"]>

type SecondSideBehavior = "cancelable" | "stuck" | "slow-settlement" | "completes"

function createFixtureLayer(root: string, canonicalID: SessionID, secondSideBehavior: SecondSideBehavior) {
  let hangNextGit = false
  let failedGit: { readonly matches: (args: readonly string[]) => boolean; readonly stderr: string } | undefined
  let firstAnswerError: AssistantError | undefined
  let interruptedGit: readonly string[] | undefined
  let failNextWorktreeRemove = false
  const failingWorktreeRemovals = new Set<string>()
  let hungFolder: string | undefined
  let heldGit: ((cwd: string, args: readonly string[]) => boolean) | undefined
  let wedgeCancellation = false
  let holdWorking = false
  const workingGate = Deferred.makeUnsafe<void>()
  const gitGate = Deferred.makeUnsafe<void>()
  const gitHeld = Deferred.makeUnsafe<void>()
  const cancellationGate = Deferred.makeUnsafe<void>()
  const wedgedCancellationDone = Deferred.makeUnsafe<void>()
  const removalGate = Deferred.makeUnsafe<void>()
  let holdRemovals = false
  const gitLayer = Layer.effect(
    Git.Service,
    Effect.map(Git.Service, (git) => ({
      ...git,
      run: (args, options) => {
        if (hangNextGit) {
          hangNextGit = false
          return Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interruptedGit = args
              }),
            ),
          )
        }
        if (options.cwd !== root && failedGit?.matches(args)) {
          const stderr = Buffer.from(failedGit.stderr)
          return Effect.succeed({ exitCode: 1, stdout: Buffer.alloc(0), stderr, text: () => "", truncated: false })
        }
        if (heldGit?.(options.cwd, args)) {
          return Deferred.succeed(gitHeld, undefined).pipe(
            Effect.andThen(Deferred.await(gitGate)),
            Effect.andThen(git.run(args, options)),
          )
        }
        return git.run(args, options)
      },
    })),
  ).pipe(Layer.provide(LayerNode.compile(Git.node)))
  const sessions = new Map<string, SessionRecord>()
  sessions.set(canonicalID, { info: makeSessionInfo(canonicalID, root, "Canonical"), messages: [] })

  const activeSignals = new Map<string, Deferred.Deferred<void>>()
  const settlePrompt = Deferred.makeUnsafe<void>()
  const cancelEntered = Deferred.makeUnsafe<void>()
  const acknowledgeCancel = Deferred.makeUnsafe<void>()
  let promptOrdinal = 0
  let firstTool: ((sessionID: SessionID) => Promise<void>) | undefined
  let currentDirectory = root
  // Every folder whose services were opened, in order.
  const opened: string[] = []

  const layer = ArenaService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Config.Service, {
          get: () => Effect.succeed({}),
        }),
        Layer.mock(InstanceStore.Service, {
          provide: ({ directory }, effect) =>
            Effect.suspend(() => {
              opened.push(directory)
              const previous = currentDirectory
              currentDirectory = directory
              return effect.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    currentDirectory = previous
                  }),
                ),
              )
            }),
          load: ({ directory }) =>
            directory === hungFolder ? Effect.never : Effect.succeed({ directory } as InstanceContext),
          disposeDirectory: () => Effect.void,
        }),
        gitLayer,
        Layer.mock(Session, {
          get: (id) =>
            Effect.sync(() => {
              const found = sessions.get(id)
              if (!found) throw new Error(`Session not found: ${id}`)
              return found.info
            }),
          create: (input) =>
            Effect.sync(() => {
              const id = nextSessionID()
              const info = makeSessionInfo(id, currentDirectory, input?.title ?? "Contestant")
              sessions.set(id, { info, messages: [] })
              return info
            }),
          children: () => Effect.succeed([]),
          foldersIn: () => Effect.succeed([]),
          messages: ({ sessionID }) => Effect.succeed(sessions.get(sessionID)?.messages ?? []),
          projectMessages: ({ sessionID }) => Effect.succeed(sessions.get(sessionID)?.messages ?? []),
          canonicalMessages: () => Effect.succeed([]),
          pending: () => Effect.succeed([]),
          deliverPending: () => Effect.succeed(0),
          fork: ({ sessionID }) =>
            Effect.sync(() => {
              const source = sessions.get(sessionID)
              const id = nextSessionID()
              const info = makeSessionInfo(id, source?.info.directory ?? currentDirectory, "Forked")
              sessions.set(id, { info, messages: source ? [...source.messages] : [] })
              return info
            }),
          updateMessage: (message) =>
            Effect.sync(() => {
              const rec = sessions.get(message.sessionID)
              if (rec) {
                rec.messages = rec.messages.map((item) =>
                  item.info.id === message.id ? { ...item, info: message } : item,
                )
              }
              return message
            }),
          updatePart: (part) =>
            Effect.sync(() => {
              const rec = sessions.get(part.sessionID)
              if (rec) {
                rec.messages = rec.messages.map((item) =>
                  item.info.id === part.messageID
                    ? { ...item, parts: item.parts.map((p) => (p.id === part.id ? part : p)) }
                    : item,
                )
              }
              return part
            }),
          updateParts: (parts) =>
            Effect.sync(() => {
              for (const part of parts) {
                const rec = sessions.get(part.sessionID)
                if (!rec) continue
                rec.messages = rec.messages.map((item) =>
                  item.info.id === part.messageID
                    ? { ...item, parts: item.parts.map((p) => (p.id === part.id ? part : p)) }
                    : item,
                )
              }
            }),
          setAgentModel: () => Effect.void,
          messageSeqs: () => Effect.succeed(new Map()),
          setPermission: ({ sessionID, permission }) =>
            Effect.sync(() => {
              const rec = sessions.get(sessionID)
              if (rec) rec.info = { ...rec.info, permission }
            }),
          remove: (sessionID) =>
            Effect.sync(() => {
              sessions.delete(sessionID)
            }),
        }),
        Layer.mock(SessionPrompt, {
          prepare: () => Effect.void,
          // Asked once a side's prompt has ended and before it settles, so holding it parks a
          // finished side between its answer and its save.
          working: () => (holdWorking ? Deferred.await(workingGate).pipe(Effect.as(false)) : Effect.succeed(false)),
          pendingShells: () => Effect.succeed([]),
          holdChildResults: () => Effect.void,
          join: ({ sessionID }) => Effect.succeed(sessions.get(sessionID)?.messages.at(-1)),
          loop: ({ sessionID }) => Effect.succeed(sessions.get(sessionID)?.messages.at(-1)),
          prompt: (input) =>
            Effect.gen(function* () {
              const ordinal = ++promptOrdinal
              const rec = sessions.get(input.sessionID)
              const dir = rec?.info.directory ?? currentDirectory
              const tool = firstTool
              if (tool) yield* Effect.promise(() => tool(SessionID.make(input.sessionID)))
              if (ordinal === 1 || secondSideBehavior === "completes") {
                // Side 1 finishes cleanly right away (tool execution is gated until environment verification finishes).
                const msgs = completedMessages(input.sessionID, dir, "prompt", firstAnswerError)
                if (rec) rec.messages = msgs
                return msgs.at(-1)
              }
              // Side 2 stays in progress until cancelled (or hangs forever if testing stuck stopping).
              const msgs = inProgressMessages(input.sessionID, dir, "prompt")
              if (rec) rec.messages = msgs
              if (secondSideBehavior === "stuck") {
                return yield* Effect.never
              }
              const gate = yield* Deferred.make<void>()
              activeSignals.set(input.sessionID, gate)
              yield* Deferred.await(gate)
              if (secondSideBehavior === "slow-settlement") yield* Deferred.await(settlePrompt)
              const aborted: SessionV1.WithParts[] = msgs.map((item) =>
                item.info.role === "assistant"
                  ? {
                      ...item,
                      info: {
                        ...item.info,
                        error: { name: "MessageAbortedError", data: { message: "Aborted" } },
                        time: { ...item.info.time, completed: Date.now() },
                      },
                    }
                  : item,
              )
              if (rec) rec.messages = aborted
              return aborted.at(-1)
            }),
          cancel: (sessionID) =>
            Effect.gen(function* () {
              if (wedgeCancellation) {
                wedgeCancellation = false
                yield* Deferred.await(cancellationGate).pipe(
                  Effect.ensuring(Deferred.succeed(wedgedCancellationDone, undefined)),
                  Effect.uninterruptible,
                )
              }
              if (secondSideBehavior === "stuck") return
              if (secondSideBehavior === "slow-settlement") {
                yield* Deferred.succeed(cancelEntered, undefined)
                yield* Deferred.await(acknowledgeCancel)
              }
              const gate = activeSignals.get(sessionID)
              if (gate) {
                activeSignals.delete(sessionID)
                yield* Deferred.succeed(gate, undefined)
              }
            }),
        }),
        Layer.mock(Image.Service, {}),
        Layer.mock(SessionStatus, {
          get: () => Effect.succeed({ type: "idle" as const }),
        }),
        Layer.mock(Permission, {
          list: () => Effect.succeed([]),
          setAutoAccept: () => Effect.void,
        }),
        Layer.mock(Question, {
          list: () => Effect.succeed([]),
        }),
        Layer.mock(Worktree.Service, {
          reclaimWorktreeInfo: (input) =>
            Effect.promise(async () => {
              const name = input.name ?? `slot-${Date.now()}`
              const worktreeDir = path.join(root, ".agent-duel", "worktrees", name)
              // Where the engine looks for it, so a later turn finds the host of a prepared pair.
              const hostDir = hostRepoPath(worktreeDir)
              await mkdir(path.dirname(worktreeDir), { recursive: true })
              await mkdir(path.dirname(hostDir), { recursive: true })
              await rm(hostDir, { recursive: true, force: true }).catch(() => undefined)
              await $`git init --bare -q ${hostDir}`.quiet()
              // The real host is a copy of the checkout's, so it has the uncommitted work's snapshot too.
              await writeFile(
                path.join(hostDir, "objects", "info", "alternates"),
                `${path.join(root, ".git", "objects").replaceAll("\\", "/")}\n`,
              )
              return {
                name,
                branch: input.branch ?? `arena/${name}`,
                directory: worktreeDir,
                host: hostDir,
              }
            }),
          attachAt: (info, ref) =>
            Effect.promise(async () => {
              const host = info.host ?? root
              await rm(info.directory, { recursive: true, force: true }).catch(() => undefined)
              // No files yet, as in the real one: the sync that follows writes them.
              if (info.host) {
                await $`git --git-dir=${host} fetch -q ${root} ${ref}`.quiet()
                await $`git --git-dir=${host} worktree add --force --detach --no-checkout ${info.directory} FETCH_HEAD`.quiet()
              } else {
                await $`git worktree add --force --detach ${info.directory} ${ref}`.cwd(root).quiet()
              }
            }),
          remove: ({ directory }) =>
            Effect.suspend(() => {
              if (failNextWorktreeRemove) {
                failNextWorktreeRemove = false
                return Effect.fail(new Error("Simulated worktree removal failure"))
              }
              if (failingWorktreeRemovals.has(directory)) {
                return Effect.fail(new Error("Simulated persistent worktree removal failure"))
              }
              return (holdRemovals ? Deferred.await(removalGate) : Effect.void).pipe(
                Effect.andThen(
                  Effect.promise(async () => {
                    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
                  }),
                ),
              )
            }),
          retire: (directory) =>
            Effect.promise(async () => {
              await rm(directory, { recursive: true, force: true }).catch(() => undefined)
            }),
          sweepTrash: () => Effect.void,
          drainTrash: () => Effect.void,
        }),
        // Setup capture reads each side's instructions and skills through this map; there are none.
        Layer.mock(LocationServiceMap.Service, {
          get: () =>
            Layer.mergeAll(
              Layer.mock(Plugin.Service, { awaitActivation: Effect.void }),
              Layer.mock(InstructionDiscovery.Service, { list: () => Effect.succeed([]) }),
              Layer.mock(Skill.Service, { list: () => Effect.succeed([]) }),
            ) as never,
        }),
        Layer.mock(MoveSessionService, {
          moveSession: ({ sessionID, directory }) =>
            Effect.sync(() => {
              const rec = sessions.get(sessionID)
              if (rec) rec.info = { ...rec.info, directory }
            }),
        }),
      ),
    ),
  )

  return {
    layer,
    sessions,
    opened,
    cancelEntered: Deferred.await(cancelEntered),
    acknowledgeCancel: Deferred.succeed(acknowledgeCancel, undefined),
    settlePrompt: Deferred.succeed(settlePrompt, undefined),
    hangFirstRecoveryGit: () => {
      hangNextGit = true
    },
    interruptedGit: () => interruptedGit,
    failNextWorktreeRemove: () => {
      failNextWorktreeRemove = true
    },
    failWorktreeRemovesFor: (directory: string) => {
      failingWorktreeRemovals.add(directory)
    },
    allowWorktreeRemovesFor: (directory: string) => {
      failingWorktreeRemovals.delete(directory)
    },
    /** The first side's model ends its answer with this error. */
    failFirstAnswer: (error: AssistantError) => {
      firstAnswerError = error
    },
    /** Matching Git outside the canonical checkout exits with code 1 after printing only this. */
    failGit: (matches: (args: readonly string[]) => boolean, stderr: string) => {
      failedGit = { matches, stderr }
    },
    /** Git in matching folders waits for `releaseGit`, then runs: slow, not broken. */
    holdGit: (matches: (cwd: string, args: readonly string[]) => boolean) => {
      heldGit = matches
    },
    gitHeld: Deferred.await(gitHeld),
    /** The next cancellation outlives its interrupt until `releaseCancellation`. */
    wedgeNextCancellation: () => {
      wedgeCancellation = true
    },
    releaseCancellation: Deferred.succeed(cancellationGate, undefined),
    wedgedCancellationDone: Deferred.await(wedgedCancellationDone),
    releaseGit: Effect.suspend(() => {
      heldGit = undefined
      return Deferred.succeed(gitGate, undefined)
    }),
    /** A side whose prompt ended waits here, before it settles, until `releaseSettling`. */
    holdSettling: () => {
      holdWorking = true
    },
    releaseSettling: Effect.suspend(() => {
      holdWorking = false
      return Deferred.succeed(workingGate, undefined)
    }),
    holdWorktreeRemovals: () => {
      holdRemovals = true
    },
    releaseWorktreeRemovals: Effect.suspend(() => {
      holdRemovals = false
      return Deferred.succeed(removalGate, undefined)
    }),
    /** What every contestant does before it answers. */
    runFirst: (tool: (sessionID: SessionID) => Promise<void>) => {
      firstTool = tool
    },
    /** Opening this folder never answers, as when the Git read of its layout hangs. */
    hangFolder: (directory: string | undefined) => {
      hungFolder = directory
    },
  }
}

async function createRepo() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-stop-recovery-")))
  const repo = path.join(dir, "repo")
  const dataDir = path.join(dir, "arena-store")
  await mkdir(repo, { recursive: true })
  await $`git init -q`.cwd(repo).quiet()
  await $`git config user.email test@example.com`.cwd(repo).quiet()
  await $`git config user.name Test`.cwd(repo).quiet()
  await writeFile(path.join(repo, ".gitignore"), ".agent-duel/\n")
  await writeFile(path.join(repo, "README.md"), "initial\n")
  await $`git add .gitignore README.md`.cwd(repo).quiet()
  await $`git commit -q -m "initial"`.cwd(repo).quiet()
  return {
    dir,
    repo,
    dataDir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

/** What deleting a side's folder on Windows leaves while a program works in it: the folder itself, empty. */
async function emptySide(worktree: string) {
  for (const name of await readdir(worktree)) await rm(path.join(worktree, name), { recursive: true, force: true })
  await rm(hostRepoPath(worktree), { recursive: true, force: true })
}

async function waitForRun(store: Store, turnID: string, predicate: (run: RunDocument) => boolean, label: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const runs = await store.runsForTurn(turnID)
    const found = runs.find(predicate)
    if (found) return found
    await Bun.sleep(15)
  }
  throw new Error(`Timed out waiting for run: ${label}`)
}

describe("Arena stop recovery, watchdog, and finalization timings", () => {
  test("archives an empty draft without admitting a turn", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const arena = yield* ArenaService.Service
          const empty = yield* arena.session(canonicalID)
          expect(empty.chat.status).toBe("ready")
          const archived = yield* arena.archiveSession(canonicalID, { onlyIfEmpty: true })
          expect(archived?.chat.status).toBe("archived")
          expect(archived?.history).toEqual([])

          // A first send that failed before its chat existed leaves a session with no chat. That
          // is an empty draft too, unless the session already holds something the user sent.
          const unresolved = nextSessionID()
          fixture.sessions.set(unresolved, { info: makeSessionInfo(unresolved, repo, "Draft"), messages: [] })
          expect(yield* arena.archiveSession(unresolved, { onlyIfEmpty: true })).toBeNull()
          fixture.sessions.set(unresolved, {
            info: makeSessionInfo(unresolved, repo, "Draft"),
            messages: completedMessages(unresolved, repo, "Already sent."),
          })
          const refused = yield* Effect.flip(arena.archiveSession(unresolved, { onlyIfEmpty: true }))
          expect(refused.message).toBe("Arena draft already has a turn")
        }).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      await store.close()
      await cleanup()
    }
  }, 30_000)

  // Opening a side's folder starts the services configured for it, the user's MCP servers among them.
  // A window watching the battle must not do that while the worktree is still being made: on Windows
  // the server held the folder and staging could not replace it, so the battle never started.
  test("reading a battle during setup does not open a side's folder before it is ready", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            fixture.holdGit((_cwd, args) => args[0] === "worktree" && args[1] === "add")
            const started = yield* arena.startTurn(resolved.chat.id, "Read me while I am set up.")
            const turnID = started.turn!.id
            const pending = yield* Effect.promise(async () => {
              const deadline = Date.now() + 15_000
              while (Date.now() < deadline) {
                const runs = await store.runsForTurn(turnID)
                if (runs.length === 2) return runs
                await Bun.sleep(15)
              }
              throw new Error("Timed out waiting for both runs")
            })
            expect(pending.every((run) => run.readyAt === undefined)).toBe(true)
            const worktrees = new Set(pending.map((run) => run.worktree))

            const snapshot = yield* arena.snapshot(resolved.chat.id)
            yield* arena.activity([canonicalID])
            expect(snapshot.runs).toHaveLength(2)
            expect(fixture.opened.filter((directory) => worktrees.has(directory))).toEqual([])

            yield* fixture.releaseGit
            const ready = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.readyAt !== undefined, "a side to become ready"),
            )
            // Once a side is ready, reading the battle opens its folder as before.
            yield* arena.snapshot(resolved.chat.id)
            expect(fixture.opened).toContain(ready.worktree)
            // The fixture's second side runs until it is stopped.
            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("neither side writes to a shared service before its starting data is copied", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "completes")
    // Stands in for the project's database, which both contestants reach.
    const writes: number[] = []
    fixture.runFirst(async (sessionID) => {
      await waitForToolExecution(sessionID, { toolID: "bash", args: { command: "node write-to-database.js" } })
      writes.push(performance.now())
    })
    const copies: { turnID: string; ready: number; before: number; during: number; end: number }[] = []
    let cold = true
    setSnapshotInputsForTest({
      bind() {},
      recordMessage() {},
      async flushSide() {},
      async freeze({ turnID }: { turnID: string }) {
        const before = writes.length
        const ready = async () => (await store.runsForTurn(turnID)).filter((run) => run.readyAt).length
        const deadline = Date.now() + 5_000
        while (cold && (await ready()) < 2 && Date.now() < deadline) await Bun.sleep(10)
        // B is ready now, and the slow copy leaves it far more time than its first command needs.
        await Bun.sleep(1_500)
        copies.push({ turnID, ready: await ready(), before, during: writes.length, end: performance.now() })
        return "frozen"
      },
    } as unknown as SnapshotInputs)

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            // A cold start: each side has its own gate, and B's would open as soon as B is staged.
            const first = (yield* arena.startTurn(resolved.chat.id, "Write to the database.")).turn!.id
            yield* Effect.promise(() => waitForTurn(store, first, "awaiting_vote"))
            expect(copies).toEqual([{ turnID: first, ready: 2, before: 0, during: 0, end: expect.any(Number) }])
            expect(writes).toHaveLength(2)
            expect(Math.min(...writes)).toBeGreaterThan(copies[0]!.end)

            // A prepared pair has no gate, so its prompts are what wait.
            yield* arena.vote(first, "a")
            yield* Effect.promise(() => waitForTurn(store, first, "complete", (turn) => turn.warmPreparation?.state === "ready"))
            cold = false
            const second = (yield* arena.startTurn(resolved.chat.id, "Write to the database again.")).turn!.id
            yield* Effect.promise(() => waitForTurn(store, second, "awaiting_vote"))
            expect((yield* Effect.promise(() => store.turn(second)))?.setupTimings?.warmPath).toBe("reused")
            expect(copies[1]).toMatchObject({ turnID: second, before: 2, during: 2 })
            expect(writes).toHaveLength(4)
            expect(Math.min(...writes.slice(2))).toBeGreaterThan(copies[1]!.end)
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 45_000)

  test("preserves a completed side on live Stop and records finalization timings", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Side 1 completes before stop.")
            const turnID = started.turn!.id
            // A snapshot taken before admission was empty. The cleanup must recheck at the engine.
            const cleanupAttempt = yield* arena.archiveSession(canonicalID, { onlyIfEmpty: true }).pipe(Effect.flip)
            expect(cleanupAttempt.message).toBe("Arena draft already has a turn")
            expect((yield* Effect.promise(() => store.chat(resolved.chat.id)))?.activeTurnID).toBe(turnID)

            const finished = yield* Effect.promise(() =>
              waitForRun(
                store,
                turnID,
                (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                "first side to finalize cleanly",
              ),
            )
            expect(finished.finalizationTimings).toMatchObject({
              pauseMs: expect.any(Number),
              gitFinalizeMs: expect.any(Number),
              resumeMs: expect.any(Number),
              importRefsMs: expect.any(Number),
              archiveMs: expect.any(Number),
              totalMs: expect.any(Number),
            })

            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            expect((yield* arena.stop(turnID)).turn?.state).toBe("awaiting_stop_resolution")

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const preserved = runs.find((run) => run._id === finished._id)
            const stopped = runs.find((run) => run._id !== finished._id)
            expect(preserved?.runState).toBe("complete")
            expect(preserved?.selectable).toBe(true)
            expect(preserved?.error).toBeUndefined()
            expect(preserved?.durationMs).toBeGreaterThanOrEqual(0)
            expect(stopped?.runState).toBe("stopped")
            expect(stopped?.finalizedAt).toBeDefined()
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each([
    ["the voter's token", "opaque-token", "opaque-token"],
    ["null when the client sent none", undefined, null],
  ] as const)("hands the reveal %s when a side is kept after Stop", async (_name, token, expected) => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Keep side 1 after a stop.")
            const turnID = started.turn!.id
            const finished = yield* Effect.promise(() =>
              waitForRun(
                store,
                turnID,
                (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                "first side to finalize cleanly",
              ),
            )
            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            expect(router.resolvedTokens).toEqual([])

            const resolution = finished.side === "a" ? "apply_a" : "apply_b"
            yield* arena.resolveStop(turnID, resolution, 0, { token })
            expect(router.resolvedTokens).toEqual([expected])
            const turn = yield* Effect.promise(() => store.turn(turnID))
            expect(turn?.resolution).toMatchObject({ kind: "stopped", resolution })
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each(["running", "stopping"] as const)("a slow save leaves other chats open on restart: %s", async (state) => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture1 = createFixtureLayer(repo, canonicalID, "stuck")

    let turnID = ""
    let finishedRunID = ""
    let originalDuration: number | null | undefined
    let originalCommit: string | undefined

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Restart while stopping.")
            turnID = started.turn!.id

            const finished = yield* Effect.promise(() =>
              waitForRun(
                store,
                turnID,
                (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                "first side finished before simulated crash in stopping",
              ),
            )
            finishedRunID = finished._id
            originalDuration = finished.durationMs
            originalCommit = finished.finalCommit

            if (state === "stopping") yield* Effect.promise(() => store.transitionTurn(turnID, "stopping"))
          }),
        ).pipe(Effect.provide(fixture1.layer)),
      )

      // Reopen store and start a brand-new ArenaService (engine restart recovery).
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "1000"
      fixture2.hangFirstRecoveryGit()
      const unrelatedID = nextSessionID()
      fixture2.sessions.set(unrelatedID, { info: makeSessionInfo(unrelatedID, repo, "Unrelated chat"), messages: [] })
      // Seed the restarted session store with the two runs' root sessions so recovery can archive Side 2.
      for (const run of await store.runsForTurn(turnID)) {
        const sid = SessionID.make(run.rootSessionID)
        fixture2.sessions.set(sid, {
          info: makeSessionInfo(sid, run.worktree, `Side ${run.side}`),
          messages: inProgressMessages(sid, run.worktree, "Restart while stopping."),
        })
        if (run._id !== finishedRunID) {
          fixture2.holdGit((cwd, args) => cwd === run.worktree && args[0] === "status" && args.includes("--no-renames"))
        }
      }

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const recovering = yield* arena.session(canonicalID).pipe(Effect.timeout("5 seconds"))
            expect(fixture2.interruptedGit()).toEqual(["rev-parse", "--path-format=absolute", "--git-common-dir"])
            expect(recovering.turn?.state).toBe("interrupted_recovery")
            yield* fixture2.gitHeld.pipe(Effect.timeout("5 seconds"))
            expect((yield* arena.session(unrelatedID).pipe(Effect.timeout("5 seconds"))).chat.status).toBe("ready")
            yield* fixture2.releaseGit
            const decision = state === "stopping" ? "awaiting_stop_resolution" : "awaiting_vote"
            yield* Effect.promise(() => waitForTurn(store, turnID, decision))
            const recovered = yield* arena.session(canonicalID)
            expect(recovered.turn?.state).toBe(decision)

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const preserved = runs.find((run) => run._id === finishedRunID)
            const stoppedSide = runs.find((run) => run._id !== finishedRunID)
            expect(preserved?.runState).toBe("complete")
            expect(preserved?.durationMs).toBe(originalDuration)
            expect(preserved?.finalCommit).toBe(originalCommit)
            expect(preserved?.selectable).toBe(true)
            expect(preserved?.error).toBeUndefined()
            expect(stoppedSide?.runState).toBe(state === "stopping" ? "stopped" : "interrupted")
            expect(stoppedSide?.finalizedAt).toBeDefined()
            expect(stoppedSide?.applicability).toBe("applicable")
            expect(recovered.runs.find((run) => run.id === stoppedSide?._id)?.error).toBe(
              state === "stopping" ? undefined : "Interrupted when Agent Duel closed",
            )
          }),
        ).pipe(Effect.provide(fixture2.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each(["recover", "slow save", "keep saved side", "discard"] as const)(
    "watchdog recovery: %s",
    async (scenario) => {
      const { repo, dataDir, cleanup } = await createRepo()
      const store = await connectLocalStore({ directory: dataDir })
      const router = installOpenRouterStub()
      process.env.OPENCODE_ARENA = "1"
      process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "150"
      if (scenario === "slow save") process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "1000"
      setStoreForTest(store)

      const canonicalID = nextSessionID()
      const fixture = createFixtureLayer(repo, canonicalID, "stuck")

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              const resolved = yield* arena.session(canonicalID)
              const started = yield* arena.startTurn(resolved.chat.id, "Watchdog recovers stuck stopping side.")
              const turnID = started.turn!.id

              const finished = yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                  "first side finalized before stop",
                ),
              )

              if (scenario !== "recover") {
                const stuck = yield* Effect.promise(() =>
                  waitForRun(store, turnID, (run) => run._id !== finished._id, "stuck side"),
                )
                fixture.holdGit(
                  (cwd, args) => cwd === stuck.worktree && args[0] === "status" && args.includes("--no-renames"),
                )
              }
              const [stopping, repeated] = yield* Effect.all([arena.stop(turnID), arena.stop(turnID)], {
                concurrency: 2,
              })
              expect(stopping.turn?.state).toBe("stopping")
              expect(repeated.turn?.stoppingAt).toBe(stopping.turn?.stoppingAt)
              expect(stopping.turn?.canDiscardBattle).toBe(true)
              expect(stopping.turn?.stoppingAt).toBeDefined()

              if (scenario !== "recover") {
                const recovering = yield* Effect.promise(() => waitForTurn(store, turnID, "interrupted_recovery"))
                expect(recovering.transitionTimestamps.stopping).toEqual(new Date(stopping.turn!.stoppingAt!))
                yield* fixture.gitHeld.pipe(Effect.timeout("5 seconds"))
                const stillStopping = yield* arena.stop(turnID)
                expect(stillStopping.turn).toMatchObject({
                  state: "interrupted_recovery",
                  canDiscardBattle: true,
                  stoppingAt: stopping.turn?.stoppingAt,
                  activeOperations: expect.arrayContaining(["snapshotting_changes"]),
                })
                if (scenario === "discard") {
                  // Discard interrupts the save while Git is still waiting.
                  const discarded = yield* arena.resolveStop(turnID, "discard", 0).pipe(Effect.timeout("5 seconds"))
                  expect(discarded.chat.status).toBe("ready")
                  expect((yield* Effect.promise(() => store.turn(turnID)))?.state).toBe("discarded")
                  return
                }
                yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
                const choosing = yield* arena.session(canonicalID)
                const saved = choosing.runs.find((run) => run.id === finished._id)
                const saving = choosing.runs.find((run) => run.id !== finished._id)
                expect(saved?.applicable).toBe(true)
                expect(saving?.applicable).toBe(false)
                expect(saving?.finalCommit).toBeUndefined()
                if (scenario === "keep saved side") {
                  const choice = finished.side === "a" ? "apply_a" : "apply_b"
                  const stillSaving = finished.side === "a" ? "apply_b" : "apply_a"
                  const refused = yield* Effect.exit(arena.resolveStop(turnID, stillSaving, 0))
                  expect(Exit.isFailure(refused)).toBe(true)
                  yield* arena.resolveStop(turnID, choice, 0).pipe(Effect.timeout("5 seconds"))
                  yield* Effect.promise(() => waitForTurn(store, turnID, "complete"))
                  expect((yield* Effect.promise(() => store.turn(turnID)))?.appliedSide).toBe(finished.side)
                  return
                }
                yield* Effect.sleep("1500 millis")
                yield* fixture.releaseGit
              }

              // Without restarting, the watchdog fires, interrupts the hung fiber, runs
              // interrupted_recovery, and lands in awaiting_stop_resolution while preserving Side 1.
              const settled = yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
              expect(settled.transitionTimestamps.interrupted_recovery).toBeDefined()
              yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (run) => run._id !== finished._id && !!run.finalizedAt,
                  "recovered save finished",
                ),
              )

              const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
              const preserved = runs.find((run) => run._id === finished._id)
              const recoveredSide = runs.find((run) => run._id !== finished._id)
              expect(preserved?.runState).toBe("complete")
              expect(preserved?.selectable).toBe(true)
              expect(preserved?.error).toBeUndefined()
              expect(recoveredSide?.runState).toBe("stopped")
              expect(recoveredSide?.finalizedAt).toBeDefined()
              expect(recoveredSide?.applicability).toBe("applicable")
              expect(recoveredSide?.error).toBeUndefined()
            }),
          ).pipe(Effect.provide(fixture.layer)),
        )
      } finally {
        router.restore()
        await store.close()
        await cleanup()
      }
    },
    30_000,
  )

  test("times cancellation until the prompt settles, even after Core acknowledges both cancel calls", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "slow-settlement")
    const waitingForPrompt = Deferred.makeUnsafe<void>()
    const trace: { field: string; ms: number }[] = []
    const logger = Logger.make(({ message }) => {
      const [event, fields] = Array.isArray(message) ? message : []
      if (fields?.operation !== "stopping_agents") return
      if (event === "Arena side cancellation step ended") trace.push({ field: fields.timing, ms: fields.durationMs })
      if (event === "Arena side cancellation step started" && fields.timing === "cancelWaitMs") {
        Deferred.doneUnsafe(waitingForPrompt, Exit.void)
      }
    })

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const arena = yield* ArenaService.Service
          const { chat } = yield* arena.session(canonicalID)
          const started = yield* arena.startTurn(chat.id, "Cancel while a prompt is unwinding.")
          const id = started.turn!.id
          const finished = yield* Effect.promise(() =>
            waitForRun(store, id, (run) => !!run.finalizedAt, "first result"),
          )
          yield* arena.stop(id)
          yield* fixture.cancelEntered.pipe(Effect.timeout("5 seconds"))
          const beforeAck = (yield* arena.stop(id)).turn
          expect(beforeAck?.activeOperations).toEqual(["stopping_agents"])
          const firstStart = beforeAck?.operationProgress?.find((row) => row.operation === "stopping_agents")?.startedAt
          yield* fixture.acknowledgeCancel
          yield* Deferred.await(waitingForPrompt).pipe(Effect.timeout("5 seconds"))
          expect(trace.map((step) => step.field)).toEqual(["cancelMs", "cancelMs"])
          const waiting = yield* arena.stop(id)
          expect(waiting.turn).toMatchObject({
            state: "stopping",
            activeOperations: ["stopping_agents"],
            operationProgress: expect.arrayContaining([
              { operation: "stopping_agents", state: "running", startedAt: firstStart },
            ]),
          })
          const release = Date.now()
          yield* fixture.settlePrompt
          const decided = yield* Effect.promise(() => waitForTurn(store, id, "awaiting_stop_resolution"))
          const cancel = decided.operationProgress?.find((entry) => entry.operation === "stopping_agents")
          expect(cancel?.state === "completed" && cancel.finishedAt).toBeGreaterThanOrEqual(release)
          const runs = yield* Effect.promise(() => store.runsForTurn(id))
          expect(trace.map((step) => step.field)).toEqual(["cancelMs", "cancelMs", "cancelWaitMs"])
          expect(runs.find((run) => run._id !== finished._id)?.finalizationTimings).toMatchObject({
            cancelMs: trace[0]!.ms + trace[1]!.ms,
            cancelWaitMs: trace[2]!.ms,
            gitFinalizeMs: expect.any(Number),
          })
          expect(runs.find((run) => run._id === finished._id)?.finalizationTimings?.cancelMs).toBeUndefined()
        }).pipe(Effect.provide(fixture.layer), Effect.provideService(Logger.CurrentLoggers, new Set([logger]))),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  // A side's command that a cancel cannot end (an ssh on Windows that outlived its kill) used to hold
  // Stop until the two-minute watchdog. Meanwhile the app offered only Discard, and a voter who
  // took it lost the side that had already finished.
  test("Stop cuts off a side that does not stop and still offers the finished side", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
    process.env.OPENCODE_ARENA_STOP_SIDE_GRACE_MS = "200"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "stuck")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Stop a side that will not stop.")
            const turnID = started.turn!.id

            const finished = yield* Effect.promise(() =>
              waitForRun(
                store,
                turnID,
                (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                "first side finalized before stop",
              ),
            )

            const stopping = yield* arena.stop(turnID)
            expect(stopping.turn?.state).toBe("stopping")

            // Well before the watchdog, the stuck side is cut off and the battle asks for a result.
            const settled = yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution")).pipe(
              Effect.timeout("10 seconds"),
            )
            expect(settled.state).toBe("awaiting_stop_resolution")

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const kept = runs.find((run) => run._id === finished._id)
            const cutOff = runs.find((run) => run._id !== finished._id)
            expect(kept?.runState).toBe("complete")
            expect(kept?.selectable).toBe(true)
            expect(cutOff?.runState).toBe("stopped")
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      delete process.env.OPENCODE_ARENA_STOP_SIDE_GRACE_MS
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each(["rejected", "unconfirmed", "lost acknowledgment", "failed write", "accepted"] as const)(
    "recovers a stuck Stop after a failed Discard request (%s)",
    async (outcome) => {
      const { repo, dataDir, cleanup } = await createRepo()
      const store = await connectLocalStore({ directory: dataDir })
      let offline = false
      const router = installOpenRouterStub({
        beforeAssignment(action) {
          if (!offline) return
          if (action === "resolve" && outcome !== "accepted") throw new Error("Discard never reached the server")
          if (action === "invalidate" && outcome !== "rejected") throw new Error("Verification unavailable")
        },
        async afterResolve() {
          if (offline) throw new Error("Lost the Discard response")
        },
      })
      process.env.OPENCODE_ARENA = "1"
      process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
      setStoreForTest(store)
      const canonicalID = nextSessionID()
      const fixture = createFixtureLayer(repo, canonicalID, "slow-settlement")

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              const resolved = yield* arena.session(canonicalID)
              const started = yield* arena.startTurn(resolved.chat.id, "Stop with one finished side.")
              const turnID = started.turn!.id
              const finished = yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                  "finished side",
                ),
              )
              yield* arena.stop(turnID)
              yield* fixture.cancelEntered.pipe(Effect.timeout("5 seconds"))
              offline = true
              const discard = arena.resolveStop(turnID, "discard", 0)
              if (outcome === "rejected") {
                // The server ruled out Discard on the first check. There is no Retry button.
                yield* Effect.flip(discard)
              } else {
                const pending = yield* discard
                expect(pending.turn?.state).toBe("stopping")
                expect(pending.turn?.canRetryResolution).toBe(true)
              }
              yield* fixture.acknowledgeCancel
              yield* fixture.settlePrompt
              offline = false
              if (outcome !== "rejected") {
                if (outcome === "lost acknowledgment" || outcome === "failed write") {
                  const clear = store.clearUnconfirmedChoice.bind(store)
                  store.clearUnconfirmedChoice = async (id, epoch) => {
                    store.clearUnconfirmedChoice = clear
                    if (outcome === "lost acknowledgment") await clear(id, epoch)
                    throw new Error("Local write interrupted")
                  }
                }
                if (outcome === "failed write") {
                  yield* Effect.flip(arena.retryResolution(turnID))
                  const pending = yield* arena.session(canonicalID)
                  expect(pending.turn?.canRetryResolution).toBe(true)
                  expect(pending.turn?.canDiscardBattle).toBe(false)
                }
                const retried = yield* arena.retryResolution(turnID)
                if (outcome === "accepted") {
                  expect(retried.chat.status).toBe("ready")
                  const discarded = yield* Effect.promise(() => store.turn(turnID))
                  expect(discarded?.state).toBe("discarded")
                  return
                }
              }

              const stopped = yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution")).pipe(
                Effect.timeout("10 seconds"),
              )
              expect(stopped.pendingChoice).toBeUndefined()
              expect(stopped.decisionEpoch).toBe(1)
              const choice = finished.side === "a" ? "apply_a" : "apply_b"
              yield* arena.resolveStop(turnID, choice, 0)
              const saved = yield* Effect.promise(() => store.turn(turnID))
              expect(saved?.appliedSide).toBe(finished.side)
            }),
          ).pipe(Effect.provide(fixture.layer)),
        )
      } finally {
        router.restore()
        await store.close()
        await cleanup()
      }
    },
    30_000,
  )

  test("allows discarding a battle directly from a stuck stopping state", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
    setStoreForTest(store)

    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "stuck")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Discard while stuck stopping.")
            const turnID = started.turn!.id

            yield* Effect.promise(() =>
              waitForRun(
                store,
                turnID,
                (run) => run.runState === "complete" && run.finalizedAt !== undefined,
                "first side finalized before stop",
              ),
            )

            const stopping = yield* arena.stop(turnID)
            expect(stopping.turn?.state).toBe("stopping")
            expect(stopping.turn?.canDiscardBattle).toBe(true)
            expect(stopping.turn?.stoppingAt).toBeDefined()

            const discarded = yield* arena.resolveStop(turnID, "discard", 0)
            expect(discarded.chat.status).toBe("ready")

            const storedTurn = yield* Effect.promise(() => store.turn(turnID))
            expect(storedTurn?.state).toBe("discarded")
            expect(storedTurn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
            const storedChat = yield* Effect.promise(() => store.chat(resolved.chat.id))
            expect(storedChat?.status).toBe("ready")
            expect(storedChat?.activeTurnID).toBeUndefined()

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            expect(runs.every((run) => run.runState !== "pending")).toBe(true)
            expect(runs.every((run) => run.worktreeRemovedAt !== undefined)).toBe(true)
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("restart recovery skips a hung canonical inspection, and a request then waits for Git", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture1 = createFixtureLayer(repo, canonicalID, "cancelable")
    let chatID = ""

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            expect(resolved.chat.status).toBe("ready")
            chatID = resolved.chat.id
          }),
        ).pipe(Effect.provide(fixture1.layer)),
      )

      // Reopen with Git slow in the canonical checkout.
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "300"
      fixture2.holdGit((cwd) => cwd === repo)

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            // Recovery gates every call. It gives up on the inspection and leaves the chat ready.
            const started = Date.now()
            yield* Effect.exit(arena.stop("no-such-turn"))
            expect(Date.now() - started).toBeLessThan(10_000)
            expect((yield* Effect.promise(() => store.chat(chatID)))?.status).toBe("ready")

            // Opening the chat is not recovery: it waits for Git well past the limit, as main does,
            // and reads the checkout once Git answers.
            const opening = yield* arena.session(canonicalID).pipe(Effect.forkScoped)
            yield* Effect.sleep("1200 millis")
            expect(opening.pollUnsafe()).toBeUndefined()
            yield* fixture2.releaseGit
            const opened = yield* Fiber.join(opening)
            expect(opened.chat.status).toBe("ready")
          }),
        ).pipe(Effect.provide(fixture2.layer)),
      )
    } finally {
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("a running battle waits for slow Git instead of failing the side", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    // The Stop limit, far shorter than the Git below takes. It must not apply here.
    process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "300"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            // The first step of saving a side's changes, which no preparation step runs.
            fixture.holdGit((cwd, args) => cwd !== repo && args[0] === "status" && args.includes("--no-renames"))
            const started = yield* arena.startTurn(resolved.chat.id, "Slow Git is not a failed side.")
            const turnID = started.turn!.id

            // The side's answer is in and its changes are being saved, which is where Git is slow.
            yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete", "first side answered"),
            )
            yield* Effect.sleep("1200 millis")
            const waiting = yield* Effect.promise(() => store.runsForTurn(turnID))
            expect(waiting.some((run) => run.runState === "error" || run.error !== undefined)).toBe(false)
            expect(waiting.some((run) => run.finalizedAt !== undefined)).toBe(false)

            yield* fixture.releaseGit
            const saved = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side saved"),
            )
            expect(saved.selectable).toBe(true)
            expect(saved.error).toBeUndefined()
            expect(saved.finalCommit).toBeDefined()
            expect(saved.finalizationTimings?.failedStep).toBeUndefined()

            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each(
    ["Git", "the result's record", "the transcripts"].flatMap((source) => [
      [source, true] as const,
      [source, false] as const,
    ]),
  )(
    "a failed save says so, and keeps the model's own error: %s, model failed=%s",
    async (source, modelFailed) => {
      const { repo, dataDir, cleanup } = await createRepo()
      const store = await connectLocalStore({ directory: dataDir })
      const router = installOpenRouterStub()
      process.env.OPENCODE_ARENA = "1"
      setStoreForTest(store)
      const canonicalID = nextSessionID()
      const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              const resolved = yield* arena.session(canonicalID)
              if (modelFailed) {
                fixture.failFirstAnswer({
                  name: "APIError",
                  data: { message: requestTooLargeMessage, statusCode: 413, isRetryable: false },
                })
              }
              const warning = "warning: in the working copy of 'build.txt', LF will be replaced by CRLF"
              const saveError =
                source === "Git"
                  ? `${warning}\ngit add failed with exit code 1 (stage_snapshot)`
                  : "The store is locked"
              if (source === "Git") {
                // Setup takes a snapshot too, so Git fails only after the first step of a save.
                let saving = false
                fixture.failGit((args) => {
                  saving ||= args[0] === "status" && args.includes("--no-renames")
                  return saving && args[0] === "add" && args[1] === "-A"
                }, warning)
              } else {
                const updateRun = store.updateRun.bind(store)
                store.updateRun = async (id, patch) => {
                  if (patch.finalCommit && source === "the result's record") throw new Error(saveError)
                  const updated = await updateRun(id, patch)
                  // The transcripts are archived right after the result is recorded.
                  if (patch.finalCommit) spyOn(store, "saveSessionArchive").mockRejectedValueOnce(new Error(saveError))
                  return updated
                }
              }
              const started = yield* arena.startTurn(resolved.chat.id, "The save fails.")
              const turnID = started.turn!.id

              const failed = yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run.runState === "error" && !!run.finalizedAt, "first side failed"),
              )
              expect(failed.failure).toBe(modelFailed ? "model" : undefined)
              expect(failed.error).toStartWith("Arena result finalization failed\n")
              expect(failed.error).toContain(saveError)
              if (modelFailed) expect(failed.errorBeforeSave).toContain(requestTooLargeMessage)
              else expect(failed.errorBeforeSave).toBeUndefined()
              // The blind view names the model's refusal, as it does when the save works, and a lost save.
              // It does not blame a model that finished.
              const saved = source === "the transcripts"
              expect(!!failed.finalCommit).toBe(saved)
              const view = yield* arena.session(canonicalID)
              const lost = "This side’s changes could not be saved."
              const both = saved ? requestTooLargeMessage : `${requestTooLargeMessage} ${lost}`
              const saveOnly = saved ? "Something went wrong while saving this side’s result." : lost
              expect(view.runs.find((run) => run.id === failed._id)?.error).toBe(modelFailed ? both : saveOnly)

              yield* arena.stop(turnID)
              yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            }),
          ).pipe(Effect.provide(fixture.layer)),
        )
      } finally {
        router.restore()
        await store.close()
        await cleanup()
      }
    },
    30_000,
  )

  test("a fiber the watchdog gave up on cannot write over recovery", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "150"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Stuck side outlives its interrupt.")
            const turnID = started.turn!.id
            const finished = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            const stuck = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run._id !== finished._id, "second side"),
            )

            fixture.wedgeNextCancellation()
            yield* arena.stop(turnID)

            // Recovery goes ahead without that fiber and settles the side itself.
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            const recovered = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run._id === stuck._id && !!run.finalizedAt, "recovered side saved"),
            )
            expect(recovered?.runState).toBe("stopped")
            expect(recovered?.finalizedAt).toBeDefined()
            expect(recovered?.finalCommit).toBeDefined()
            expect(recovered?.error).toBeUndefined()

            // The wedged step finishes and the old fiber unwinds. It writes nothing.
            yield* fixture.releaseCancellation
            yield* fixture.wedgedCancellationDone
            yield* Effect.sleep("500 millis")
            expect(yield* Effect.promise(() => store.run(stuck._id))).toEqual(recovered)
            expect((yield* Effect.promise(() => store.turn(turnID)))?.state).toBe("awaiting_stop_resolution")
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("a Discard that cannot start in time is refused and never runs later", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture1 = createFixtureLayer(repo, canonicalID, "cancelable")
    let turnID = ""

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Discard during recovery.")
            turnID = started.turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
          }),
        ).pipe(Effect.provide(fixture1.layer)),
      )

      // Restart with Git slow in the checkout, so recovery outlasts the Discard's wait.
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
      for (const run of await store.runsForTurn(turnID)) {
        const sid = SessionID.make(run.rootSessionID)
        fixture2.sessions.set(sid, {
          info: makeSessionInfo(sid, run.worktree, `Side ${run.side}`),
          messages: completedMessages(sid, run.worktree, "Discard during recovery."),
        })
      }
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "20000"
      process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS = "300"
      fixture2.holdGit((cwd) => cwd === repo)

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const refused = yield* Effect.flip(arena.resolveStop(turnID, "discard", 0))
            expect(refused.message).toBe("Discard did not start in time, so the battle was not discarded. Try again.")

            // Recovery finishes. The Discard the engine refused does not run behind it.
            yield* fixture2.releaseGit
            yield* Effect.exit(arena.stop("no-such-turn"))
            yield* Effect.sleep("500 millis")
            const kept = yield* Effect.promise(() => store.turn(turnID))
            expect(kept?.state).toBe("awaiting_stop_resolution")
            expect(kept?.resolution).toBeUndefined()

            // Pressed again, it discards. Its cleanup outlasts the wait this time: the discard is
            // recorded, so the request answers with it rather than reporting a failure.
            fixture2.holdWorktreeRemovals()
            const answered = yield* arena.resolveStop(turnID, "discard", 0)
            expect(answered.turn?.id ?? turnID).toBe(turnID)
            const recorded = yield* Effect.promise(() => store.turn(turnID))
            expect(recorded?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
            expect(recorded?.state).toBe("discarding")

            yield* fixture2.releaseWorktreeRemovals
            yield* Effect.promise(() => waitForTurn(store, turnID, "discarded"))
            expect((yield* Effect.promise(() => store.chat(kept!.chatID)))?.status).toBe("ready")
          }),
        ).pipe(Effect.provide(fixture2.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("restart recovery gives up on a folder that will not open", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture1 = createFixtureLayer(repo, canonicalID, "stuck")
    let turnID = ""
    let finishedRunID = ""

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Folder will not open.")
            turnID = started.turn!.id
            const finished = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            finishedRunID = finished._id
            yield* Effect.promise(() => store.transitionTurn(turnID, "stopping"))
          }),
        ).pipe(Effect.provide(fixture1.layer)),
      )

      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "500"
      for (const run of await store.runsForTurn(turnID)) {
        const sid = SessionID.make(run.rootSessionID)
        fixture2.sessions.set(sid, {
          info: makeSessionInfo(sid, run.worktree, `Side ${run.side}`),
          messages: inProgressMessages(sid, run.worktree, "Folder will not open."),
        })
        if (run._id !== finishedRunID) fixture2.hangFolder(run.worktree)
      }

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            yield* arena.session(canonicalID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            const recovered = yield* arena.session(canonicalID)
            expect(recovered.turn?.state).toBe("awaiting_stop_resolution")
            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const preserved = runs.find((run) => run._id === finishedRunID)
            const unopened = runs.find((run) => run._id !== finishedRunID)
            expect(preserved?.runState).toBe("complete")
            expect(preserved?.selectable).toBe(true)
            expect(unopened?.runState).toBe("stopped")
            expect(unopened?.selectable).toBe(false)
            expect(unopened?.error).toContain("Git timed out while opening the folder")
          }),
        ).pipe(Effect.provide(fixture2.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("retries a worktree cleanup a failed removal left behind", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture1 = createFixtureLayer(repo, canonicalID, "cancelable")

    let turnID = ""
    let strandedRunID = ""
    let strandedWorktree = ""

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Cleanup fails once.")
            turnID = started.turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))

            // One worktree removal fails (as a Git timeout would). Discard still completes, but the
            // run is marked so a later pass removes the worktree it left on disk.
            fixture1.failNextWorktreeRemove()
            const discarded = yield* arena.resolveStop(turnID, "discard", 0)
            expect(discarded.chat.status).toBe("ready")

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const stranded = runs.find((run) => run.retention === "cleanup_failed" && !run.worktreeRemovedAt)
            expect(stranded).toBeDefined()
            strandedRunID = stranded!._id
            strandedWorktree = stranded!.worktree
            expect((yield* Effect.promise(() => store.turn(turnID)))?.cleanup?.state).toBe("failed")
            expect(existsSync(strandedWorktree)).toBe(true)
          }),
        ).pipe(Effect.provide(fixture1.layer)),
      )

      // Restart: recovery retries the failed cleanup in the background and removes the worktree.
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
      for (const run of await store.runsForTurn(turnID)) {
        const sid = SessionID.make(run.rootSessionID)
        fixture2.sessions.set(sid, {
          info: makeSessionInfo(sid, run.worktree, `Side ${run.side}`),
          messages: completedMessages(sid, run.worktree, "Cleanup fails once."),
        })
      }

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            yield* arena.session(canonicalID)
            const removed = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run._id === strandedRunID && !!run.worktreeRemovedAt, "retry removal"),
            )
            expect(removed.retention).toBe("none")
            expect((yield* Effect.promise(() => store.turn(turnID)))?.cleanup?.state).toBe("complete")
            expect(existsSync(strandedWorktree)).toBe(false)
          }),
        ).pipe(Effect.provide(fixture2.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test.each(["release", "discard"] as const)(
    "Stop waits for a finished side's slow save, past the Git limit and the watchdog: %s",
    async (ending) => {
      const { repo, dataDir, cleanup } = await createRepo()
      const store = await connectLocalStore({ directory: dataDir })
      const router = installOpenRouterStub()
      process.env.OPENCODE_ARENA = "1"
      // Both far shorter than the save below. Neither may cut a side that finished on its own.
      process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "500"
      // Long enough for the stopped side's real save, each step of which takes up to about 1s under test load.
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "3000"
      setStoreForTest(store)
      const canonicalID = nextSessionID()
      const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              const resolved = yield* arena.session(canonicalID)
              fixture.holdSettling()
              const started = yield* arena.startTurn(resolved.chat.id, "Stop while first side is saving.")
              const turnID = started.turn!.id
              // Hold only the finished side's save, leaving the other side free to save when Stop
              // cancels it.
              const firstRun = yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run.completedAt !== undefined, "first side answered"),
              )
              fixture.holdGit(
                (cwd, args) => cwd === firstRun.worktree && args[0] === "status" && args.includes("--no-renames"),
              )
              yield* fixture.releaseSettling
              // Its save has begun, in a battle that is still running.
              yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (run) => run._id === firstRun._id && run.runState === "complete",
                  "first side saving",
                ),
              )

              // Side A is inside its save when Stop lands. Wait past the Git limit and the watchdog.
              const stopping = yield* arena.stop(turnID)
              expect(stopping.turn?.canDiscardBattle).toBe(true)
              yield* Effect.sleep("4000 millis")
              const waiting = yield* Effect.promise(() => store.turn(turnID))
              expect(waiting?.state).toBe("awaiting_stop_resolution")
              expect(waiting?.transitionTimestamps.interrupted_recovery).toBeUndefined()
              const saving = yield* Effect.promise(() => store.run(firstRun._id))
              expect(saving?.finalizedAt).toBeUndefined()
              expect(saving?.error).toBeUndefined()
              const other = yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run._id !== firstRun._id && !!run.finalizedAt, "side b stopped"),
              )
              expect(other.runState).toBe("stopped")
              expect(other.error).toBeUndefined()

              if (ending === "discard") {
                // A save that never ends still leaves the battle to Discard, which interrupts it.
                const discarded = yield* arena.resolveStop(turnID, "discard", 0).pipe(Effect.timeout("5 seconds"))
                expect(discarded.chat.status).toBe("ready")
                expect((yield* Effect.promise(() => store.turn(turnID)))?.state).toBe("discarded")
                return
              }

              yield* fixture.releaseGit
              const kept = yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run._id === firstRun._id && !!run.finalizedAt, "finished side saved"),
              )
              expect(kept?.runState).toBe("complete")
              expect(kept?.selectable).toBe(true)
              expect(kept?.error).toBeUndefined()
              expect(kept?.finalCommit).toBeDefined()
              expect(kept?.finalizationTimings?.failedStep).toBeUndefined()
            }),
          ).pipe(Effect.provide(fixture.layer)),
        )
      } finally {
        router.restore()
        await store.close()
        await cleanup()
      }
    },
    30_000,
  )

  test.each(["release", "discard"] as const)(
    "a restart during a Stop saves a finished side after recovery, without the Git limit: %s",
    async (ending) => {
      const { repo, dataDir, cleanup } = await createRepo()
      let store = await connectLocalStore({ directory: dataDir })
      const router = installOpenRouterStub()
      process.env.OPENCODE_ARENA = "1"
      process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
      process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "60000"
      setStoreForTest(store)

      const canonicalID = nextSessionID()
      const fixture1 = createFixtureLayer(repo, canonicalID, "cancelable")
      let turnID = ""
      let finishedID = ""
      let finishedWorktree = ""

      try {
        // The engine stops while a stopped battle's finished side is still saving.
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              const resolved = yield* arena.session(canonicalID)
              fixture1.holdSettling()
              const started = yield* arena.startTurn(resolved.chat.id, "Restart while the finished side saves.")
              turnID = started.turn!.id
              const answered = yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run.completedAt !== undefined, "first side answered"),
              )
              fixture1.holdGit(
                (cwd, args) => cwd === answered.worktree && args[0] === "status" && args.includes("--no-renames"),
              )
              yield* fixture1.releaseSettling
              yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (run) => run._id === answered._id && run.runState === "complete",
                  "first side saving",
                ),
              )
              yield* arena.stop(turnID)
              yield* Effect.promise(() =>
                waitForRun(store, turnID, (run) => run._id !== answered._id && !!run.finalizedAt, "other side stopped"),
              )
              const saving = yield* Effect.promise(() => store.run(answered._id))
              expect(saving?.runState).toBe("complete")
              expect(saving?.finalCommit).toBeUndefined()
              expect(saving?.finalizedAt).toBeUndefined()
              finishedID = answered._id
              finishedWorktree = answered.worktree
            }),
          ).pipe(Effect.provide(fixture1.layer)),
        )

        await store.close()
        store = await connectLocalStore({ directory: dataDir })
        setStoreForTest(store)
        const fixture2 = createFixtureLayer(repo, canonicalID, "cancelable")
        // Far shorter than the save below. Restart recovery must not apply it to the finished side.
        process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "500"
        for (const run of await store.runsForTurn(turnID)) {
          const sid = SessionID.make(run.rootSessionID)
          fixture2.sessions.set(sid, {
            info: makeSessionInfo(sid, run.worktree, `Side ${run.side}`),
            messages:
              run._id === finishedID
                ? completedMessages(sid, run.worktree, "Restart while the finished side saves.")
                : inProgressMessages(sid, run.worktree, "Restart while the finished side saves."),
          })
        }
        fixture2.holdGit(
          (cwd, args) => cwd === finishedWorktree && args[0] === "status" && args.includes("--no-renames"),
        )

        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              // Recovery answers without waiting for that save. The battle reads as still stopping.
              const recovering = yield* arena.session(canonicalID).pipe(Effect.timeout("5 seconds"))
              expect(recovering.turn).toMatchObject({ state: "interrupted_recovery", canDiscardBattle: true })
              yield* Effect.sleep("1500 millis")
              const saving = yield* Effect.promise(() => store.run(finishedID))
              expect(saving?.finalizedAt).toBeUndefined()
              expect(saving?.error).toBeUndefined()

              if (ending === "discard") {
                const discarded = yield* arena.resolveStop(turnID, "discard", 0).pipe(Effect.timeout("5 seconds"))
                expect(discarded.chat.status).toBe("ready")
                expect((yield* Effect.promise(() => store.turn(turnID)))?.state).toBe("discarded")
                return
              }

              yield* fixture2.releaseGit
              yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
              const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
              const kept = runs.find((run) => run._id === finishedID)
              const other = runs.find((run) => run._id !== finishedID)
              expect(kept?.runState).toBe("complete")
              expect(kept?.selectable).toBe(true)
              expect(kept?.finalCommit).toBeDefined()
              expect(kept?.error).toBeUndefined()
              expect(other?.runState).toBe("stopped")
            }),
          ).pipe(Effect.provide(fixture2.layer)),
        )
      } finally {
        router.restore()
        await store.close()
        await cleanup()
      }
    },
    30_000,
  )

  test("a side that finished before Stop and settles after it saves without the Git limit", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
    process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "3000"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            fixture.holdSettling()
            const started = yield* arena.startTurn(resolved.chat.id, "Stop before the finished side settles.")
            const turnID = started.turn!.id
            // The side has answered, but has not yet looked at the turn's state or started saving.
            const finished = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.completedAt !== undefined, "first side answered"),
            )
            expect(finished.finalizedAt).toBeUndefined()
            fixture.holdGit(
              (cwd, args) => cwd === finished.worktree && args[0] === "status" && args.includes("--no-renames"),
            )

            // It settles into a battle that is already stopping. The engine compares the answer's
            // time with the Stop's in milliseconds, and the same millisecond reads as cut off.
            yield* Effect.sleep("20 millis")
            yield* arena.stop(turnID)
            yield* fixture.releaseSettling
            yield* Effect.sleep("4000 millis")
            const saving = yield* Effect.promise(() => store.run(finished._id))
            expect(saving?.runState).toBe("complete")
            expect(saving?.finalizedAt).toBeUndefined()
            expect(saving?.error).toBeUndefined()

            yield* fixture.releaseGit
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))
            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const kept = runs.find((run) => run._id === finished._id)
            const other = runs.find((run) => run._id !== finished._id)
            expect(kept?.selectable).toBe(true)
            expect(kept?.error).toBeUndefined()
            expect(other?.runState).toBe("stopped")
            expect(other?.finalizedAt).toBeDefined()
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("a side cut off by Stop can finish saving after the Git deadline", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS = "60000"
    process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "1000"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Stop cuts the working side.")
            const turnID = started.turn!.id
            const finished = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            const working = yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run._id !== finished._id, "working side"),
            )
            fixture.holdGit(
              (cwd, args) => cwd === working.worktree && args[0] === "status" && args.includes("--no-renames"),
            )

            const stopping = yield* arena.stop(turnID)
            expect(stopping.turn?.canDiscardBattle).toBe(true)
            yield* fixture.gitHeld.pipe(Effect.timeout("5 seconds"))
            yield* Effect.sleep("1500 millis")
            const saving = yield* Effect.promise(() => store.run(working._id))
            expect(saving?.runState).toBe("stopped")
            expect(saving?.finalizedAt).toBeUndefined()
            expect(saving?.error).toBeUndefined()

            yield* fixture.releaseGit
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))

            const runs = yield* Effect.promise(() => store.runsForTurn(turnID))
            const cut = runs.find((run) => run._id === working._id)
            const kept = runs.find((run) => run._id === finished._id)
            expect(cut?.runState).toBe("stopped")
            expect(cut?.selectable).toBe(false)
            expect(cut?.applicability).toBe("applicable")
            expect(cut?.error).toBeUndefined()
            expect(kept?.selectable).toBe(true)
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("retries a worktree removal that timed out in Git once Git works again, without restarting", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS = "250"
    process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const started = yield* arena.startTurn(resolved.chat.id, "Retry hung worktree removal.")
            const turnID = started.turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            yield* arena.stop(turnID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))

            // Worktree removal hangs as if Git wedged, so Discard hits its Git limit and leaves
            // the folders on disk marked `cleanup_failed`.
            fixture.holdWorktreeRemovals()
            const discarded = yield* arena.resolveStop(turnID, "discard", 0)
            expect(discarded.chat.status).toBe("ready")

            const strandedRuns = (yield* Effect.promise(() => store.runsForTurn(turnID))).filter(
              (run) => run.retention === "cleanup_failed" && !run.worktreeRemovedAt,
            )
            expect(strandedRuns.length).toBeGreaterThan(0)
            for (const run of strandedRuns) expect(existsSync(run.worktree)).toBe(true)
            expect((yield* Effect.promise(() => store.turn(turnID)))?.cleanup?.state).toBe("failed")

            // Let a background retry hit the same hang and time out cleanly, then unblock Git.
            yield* Effect.sleep("450 millis")
            for (const run of strandedRuns) expect(existsSync(run.worktree)).toBe(true)
            yield* fixture.releaseWorktreeRemovals

            // Without restarting or starting another battle, the background retry removes every
            // stranded worktree and marks cleanup complete.
            for (const run of strandedRuns) {
              const removed = yield* Effect.promise(() =>
                waitForRun(
                  store,
                  turnID,
                  (candidate) => candidate._id === run._id && !!candidate.worktreeRemovedAt,
                  "background retry",
                ),
              )
              expect(removed.retention).toBe("none")
              expect(existsSync(run.worktree)).toBe(false)
            }
            expect((yield* Effect.promise(() => store.turn(turnID)))?.cleanup?.state).toBe("complete")
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("lets a retry run even when cleaning up a prior turn's stranded worktree still fails", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const first = yield* arena.startTurn(resolved.chat.id, "First attempt whose cleanup fails.")
            const firstTurnID = first.turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, firstTurnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            yield* arena.stop(firstTurnID)
            yield* Effect.promise(() => waitForTurn(store, firstTurnID, "awaiting_stop_resolution"))

            const firstRuns = yield* Effect.promise(() => store.runsForTurn(firstTurnID))
            const strandedTarget = firstRuns[0]!
            fixture.failWorktreeRemovesFor(strandedTarget.worktree)

            const discarded = yield* arena.resolveStop(firstTurnID, "discard", 0)
            expect(discarded.chat.status).toBe("ready")
            const stranded = yield* Effect.promise(() => store.run(strandedTarget._id))
            expect(stranded?.retention).toBe("cleanup_failed")
            expect(stranded?.worktreeRemovedAt).toBeUndefined()

            // Start a retry while the prior turn's worktree removal still fails: the new battle
            // must not abort during cleanup of the prior turn.
            const retry = yield* arena.startTurn(resolved.chat.id, "Retry while prior cleanup fails.")
            const retryTurnID = retry.turn!.id
            yield* Effect.promise(() => waitForTurn(store, retryTurnID, "running"))
            const retryRuns = yield* Effect.promise(() => store.runsForTurn(retryTurnID))
            expect(retryRuns).toHaveLength(2)
            for (const run of retryRuns) expect(existsSync(run.worktree)).toBe(true)
            yield* Effect.promise(() => waitForRun(store, retryTurnID, (run) => !!run.loadedSetup, "setup capture"))

            // Once removal recovers, background retry cleans up the stranded worktree without
            // interrupting the active retry battle.
            fixture.allowWorktreeRemovesFor(strandedTarget.worktree)
            const cleaned = yield* Effect.promise(() =>
              waitForRun(
                store,
                firstTurnID,
                (run) => run._id === strandedTarget._id && !!run.worktreeRemovedAt,
                "stranded cleanup after retry",
              ),
            )
            expect(cleaned.retention).toBe("none")
            expect(existsSync(strandedTarget.worktree)).toBe(false)
            // The turn's cleanup state is written after the run's removal mark.
            yield* Effect.promise(() =>
              waitForTurn(store, firstTurnID, "discarded", (turn) => turn.cleanup?.state === "complete"),
            )

            yield* arena.stop(retryTurnID)
            yield* Effect.promise(() => waitForTurn(store, retryTurnID, "awaiting_stop_resolution"))
            const resolvedRetry = yield* arena.resolveStop(retryTurnID, "discard", 0)
            expect(resolvedRetry.chat.status).toBe("ready")
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)

  test("fails a send while a prior turn's service will not stop, and recovers once it stops", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "cancelable")
    const adapter = { ...defaultServiceAdapter }
    // A fake process group that no signal ends, so its listener could still answer a new battle.
    const stubbornGroup = 2_000_000_000
    let stubborn: string | undefined

    try {
      Object.assign(defaultServiceAdapter, {
        listProcesses: async () => [
          ...((await adapter.listProcesses?.()) ?? []),
          ...(stubborn
            ? [
                {
                  pid: stubbornGroup,
                  processGroupID: stubbornGroup,
                  cwd: stubborn,
                  command: "node",
                  args: ["server.js"],
                  ownerID: serviceOwnerID(stubborn),
                  processStartIdentity: "stubborn",
                },
              ]
            : []),
        ],
        processGroupAlive: (group: number) =>
          group === stubbornGroup ? !!stubborn : (adapter.processGroupAlive?.(group) ?? false),
        stopProcessGroup: (group: number, signal: "SIGTERM" | "SIGKILL") =>
          group === stubbornGroup ? undefined : adapter.stopProcessGroup?.(group, signal),
      } satisfies Partial<typeof defaultServiceAdapter>)

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const first = yield* arena.startTurn(resolved.chat.id, "First attempt whose cleanup fails.")
            const firstTurnID = first.turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, firstTurnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
            yield* arena.stop(firstTurnID)
            yield* Effect.promise(() => waitForTurn(store, firstTurnID, "awaiting_stop_resolution"))
            const strandedTarget = (yield* Effect.promise(() => store.runsForTurn(firstTurnID)))[0]!
            fixture.failWorktreeRemovesFor(strandedTarget.worktree)
            yield* arena.resolveStop(firstTurnID, "discard", 0)
            expect((yield* Effect.promise(() => store.run(strandedTarget._id)))?.retention).toBe("cleanup_failed")

            stubborn = strandedTarget.worktree
            const blocked = yield* arena.startTurn(resolved.chat.id, "Send while the old service runs.")
            const blockedTurn = yield* Effect.promise(() => waitForTurn(store, blocked.turn!.id, "discarded"))
            expect(blockedTurn.failureReason).toContain("could not stop 1 previously losing service")

            stubborn = undefined
            fixture.allowWorktreeRemovesFor(strandedTarget.worktree)
            const retry = yield* arena.startTurn(resolved.chat.id, "Send once the old service stopped.")
            yield* Effect.promise(() => waitForTurn(store, retry.turn!.id, "running"))
            yield* Effect.promise(() =>
              waitForRun(
                store,
                firstTurnID,
                (run) => run._id === strandedTarget._id && !!run.worktreeRemovedAt,
                "cleanup",
              ),
            )
            yield* arena.stop(retry.turn!.id)
            yield* Effect.promise(() => waitForTurn(store, retry.turn!.id, "awaiting_stop_resolution"))
            yield* arena.resolveStop(retry.turn!.id, "discard", 0)
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      Object.assign(defaultServiceAdapter, adapter)
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 30_000)
})

/** Every file of the project and what Git says about each, as the developer would find them. */
async function projectState(repo: string) {
  const entries = await readdir(repo, { recursive: true, withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(repo, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .filter((file) => !/^\.(git|agent-duel)\//.test(file))
    .toSorted()
  return {
    files: await Promise.all(files.map(async (file) => [file, await readFile(path.join(repo, file), "utf8")])),
    status: await $`git status --porcelain=v1 -uall`.cwd(repo).text(),
  }
}

describe("Arena restart while a battle is being set up", () => {
  type Stage = "no side saved" | "both sides unfinished" | "one side unfinished" | "copying the environment"

  /** Starts a battle in a project with uncommitted work, and ends its engine while setup is at `stage`. */
  async function interruptedSetup(stage: Stage) {
    const { repo, dataDir, cleanup } = await createRepo()
    await mkdir(path.join(repo, "src"))
    await writeFile(path.join(repo, "src", "app.ts"), "export const app = 1\n")
    await writeFile(path.join(repo, ".gitignore"), ".agent-duel/\ncache/\n")
    await $`git add -A && git commit -q -m "project"`.cwd(repo).quiet()
    await mkdir(path.join(repo, "cache"))
    await writeFile(path.join(repo, "cache", "data.bin"), "ignored\n")
    await appendFile(path.join(repo, "README.md"), "an uncommitted line\n")
    await writeFile(path.join(repo, "notes.txt"), "never added to Git\n")
    const before = await projectState(repo)

    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const first = createFixtureLayer(repo, canonicalID, "stuck")
    if (stage === "no side saved") store.saveRun = () => new Promise(() => {})
    const held = new Set<string>()
    const ready = new Set<string>()
    const seen: string[] = []
    first.holdGit((cwd, args) => {
      if (!cwd.includes(`${path.sep}worktrees${path.sep}`)) return false
      if (stage === "copying the environment") {
        // Both sides have their files by now; the check after the copy is what waits.
        if (ready.size < 2 || !args.includes("write-tree")) return false
        held.add(cwd)
        return true
      }
      if (!args.includes("reset") || !args.includes("--hard")) return false
      if (!seen.includes(cwd)) seen.push(cwd)
      if (stage === "one side unfinished" && seen[0] === cwd) return false
      held.add(cwd)
      return true
    })
    const updateRun = store.updateRun.bind(store)
    store.updateRun = async (id, patch) => {
      const updated = await updateRun(id, patch)
      if (patch.readyAt) ready.add(id)
      return updated
    }

    const { chatID, turnID } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const arena = yield* ArenaService.Service
          const resolved = yield* arena.session(canonicalID)
          const started = yield* arena.startTurn(resolved.chat.id, "Change the app.")
          const id = started.turn!.id
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 20_000
            const reached = async () => {
              const runs = await store.runsForTurn(id)
              if (stage === "no side saved") return (await store.turn(id))?.state === "creating"
              if (stage === "one side unfinished") return held.size === 1 && runs.some((run) => run.readyAt)
              return held.size === 2 && runs.length === 2
            }
            while (!(await reached())) {
              if (Date.now() > deadline) throw new Error(`Setup did not reach: ${stage}`)
              await Bun.sleep(15)
            }
            // A killed engine removes nothing, so the worktrees stay as they are.
            for (const run of await store.runsForTurn(id)) first.failWorktreeRemovesFor(run.worktree)
          })
          return { chatID: resolved.chat.id, turnID: id }
        }),
      ).pipe(Effect.provide(first.layer)),
    )
    await store.close()
    store = await connectLocalStore({ directory: dataDir })

    return {
      repo,
      before,
      store,
      chatID,
      turnID,
      /** Runs `use` in a new engine on the same project and store. */
      async reopen<A>(use: (arena: ArenaService.Interface) => Effect.Effect<A, unknown>) {
        setStoreForTest(store)
        const second = createFixtureLayer(repo, canonicalID, "completes")
        for (const run of await store.runsForTurn(turnID)) {
          const id = SessionID.make(run.rootSessionID)
          second.sessions.set(id, { info: makeSessionInfo(id, run.worktree, `Side ${run.side}`), messages: [] })
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const arena = yield* ArenaService.Service
              yield* arena.session(canonicalID)
              return yield* use(arena)
            }),
          ).pipe(Effect.provide(second.layer)),
        )
      },
      async [Symbol.asyncDispose]() {
        router.restore()
        await store.close()
        await cleanup()
      },
    }
  }

  /** The turn once nothing in the engine is working on it any more. */
  const settledTurn = (store: Store, turnID: string) =>
    Effect.promise(async () => {
      const parked: TurnDocument["state"][] = [
        "awaiting_vote",
        "awaiting_stop_resolution",
        "application_failed",
        "canonicalization_failed",
        "complete",
        "discarded",
      ]
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const turn = await store.turn(turnID)
        const choosing = turn?.state.startsWith("awaiting_") && (turn.resolution || turn.pendingChoice?.verify)
        if (turn && parked.includes(turn.state) && !choosing) return turn
        await Bun.sleep(15)
      }
      throw new Error(`The turn did not settle: ${(await store.turn(turnID))?.state}`)
    })

  /** Presses everything that could apply a side, as a voter on this or an older window would. */
  const tryToChoose = (arena: ArenaService.Interface, store: Store, turnID: string) =>
    Effect.gen(function* () {
      const turn = yield* settledTurn(store, turnID)
      yield* Effect.exit(arena.resolveStop(turnID, "apply_a", turn.decisionRevision ?? 0))
      return yield* settledTurn(store, turnID)
    })

  const neverStarted = { kind: "aborted", reason: "Arena battle failed before resolution", revealed: false }

  test.each(["no side saved", "both sides unfinished", "one side unfinished"] as const)(
    "ends the battle, keeps its prompt and leaves the project alone: %s",
    async (stage) => {
      await using interrupted = await interruptedSetup(stage)
      const { repo, before, store, chatID, turnID } = interrupted
      expect((await store.turn(turnID))?.state).toBe("creating")
      await interrupted.reopen((arena) =>
        Effect.gen(function* () {
          const ended = yield* tryToChoose(arena, store, turnID)
          expect(yield* Effect.promise(() => projectState(repo))).toEqual(before)
          expect(ended.state).toBe("discarded")
          expect(ended.resolution).toEqual(neverStarted)
          expect(ended.userPrompt).toBe("Change the app.")
          const snapshot = yield* arena.snapshot(chatID)
          expect(snapshot.chat.status).toBe("ready")

          // What Retry does: the same prompt, as a new battle.
          const again = yield* arena.startTurn(chatID, ended.userPrompt)
          yield* Effect.promise(() => waitForTurn(store, again.turn!.id, "awaiting_vote"))
          expect(yield* Effect.promise(() => projectState(repo))).toEqual(before)
        }),
      )
    },
    60_000,
  )

  test("a side whose files were all there can still be chosen, and choosing it removes nothing", async () => {
    await using interrupted = await interruptedSetup("copying the environment")
    const { repo, before, store, turnID } = interrupted
    expect((await store.turn(turnID))?.state).toBe("running")
    await interrupted.reopen((arena) =>
      Effect.gen(function* () {
        expect((yield* settledTurn(store, turnID)).state).toBe("awaiting_stop_resolution")
        const chosen = yield* tryToChoose(arena, store, turnID)
        expect(chosen.appliedSide).toBe("a")
        expect((yield* Effect.promise(() => projectState(repo))).files).toEqual(before.files)
      }),
    )
  }, 60_000)

  // What versions before this left behind: each half-built folder saved as that side's result, with
  // the project's files missing from it.
  test.each([
    ["awaiting_stop_resolution", "undecided"],
    ["awaiting_vote", "undecided"],
    ["applying", "a side chosen"],
    // This version stopped again after it ended the battle and before it cleaned up.
    ["awaiting_stop_resolution", "already ended"],
  ] as const)(
    "a battle an older version left in %s, %s, applies neither half-built side",
    async (state, decision) => {
      await using interrupted = await interruptedSetup("both sides unfinished")
      const { repo, before, store, chatID, turnID } = interrupted
      const turn = (await store.turn(turnID))!
      const emptyTree = (await $`git mktree < ${new Response("")}`.cwd(repo).text()).trim()
      const at = new Date()
      for (const run of await store.runsForTurn(turnID)) {
        const commit = (
          await $`git commit-tree ${emptyTree} -p ${turn.frozenBaseSHA} -m ${`side ${run.side}`}`.cwd(repo).text()
        ).trim()
        const permanentRef = `${refRoot(turn)}/${run.side}`
        await $`git update-ref ${permanentRef} ${commit}`.cwd(repo).quiet()
        await store.updateRun(run._id, {
          runState: "interrupted",
          selectable: false,
          applicability: "applicable",
          rawHead: turn.baseSnapshot!.canonicalHead,
          finalCommit: commit,
          finalTree: emptyTree,
          finalIndexTree: emptyTree,
          wrapperCreated: true,
          changesFrom: turn.frozenBaseSHA,
          baseIsAncestor: true,
          refChanges: [],
          permanentRef,
          completedAt: at,
          finalizedAt: at,
        })
      }
      await store.transitionTurn(turnID, "interrupted_recovery")
      await store.transitionTurn(turnID, "awaiting_stop_resolution")
      if (state === "awaiting_vote") await store.transitionTurn(turnID, "awaiting_vote")
      if (state === "applying") {
        await store.recordResolution({
          turnID,
          resolution: { kind: "stopped", resolution: "apply_a", appliedSide: "a" },
          appliedSide: "a",
          models: { a: "Model A", b: "Model B" },
          expectedState: "awaiting_stop_resolution",
          at,
        })
        await store.transitionTurn(turnID, "applying")
      }
      if (decision === "already ended") {
        await store.recordAbort({
          turnID,
          expectedState: "awaiting_stop_resolution",
          reason: neverStarted.reason,
          at,
        })
      }

      await interrupted.reopen((arena) =>
        Effect.gen(function* () {
          const ended = yield* tryToChoose(arena, store, turnID)
          expect(yield* Effect.promise(() => projectState(repo))).toEqual(before)
          if (state === "applying") {
            // The choice is on record, so the battle waits where the app offers to discard the result.
            expect(ended.state).toBe("application_failed")
            expect(ended.gitApplication?.state).toBe("blocked")
            yield* arena.retryResolution(turnID, "discard_winner")
            yield* Effect.promise(() => waitForTurn(store, turnID, "discarded"))
          } else {
            expect(ended.state).toBe("discarded")
            expect(ended.resolution).toEqual(neverStarted)
          }
          expect(yield* Effect.promise(() => projectState(repo))).toEqual(before)
          expect((yield* arena.snapshot(chatID)).chat.status).toBe("ready")
        }),
      )
    },
    60_000,
  )
})

describe("a side whose folder was deleted", () => {
  test("never gets the project's files as its result, and the other side can be kept", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    const store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const fixture = createFixtureLayer(repo, canonicalID, "completes")
    fixture.runFirst(async (sessionID) => {
      await waitForToolExecution(sessionID, { toolID: "bash", args: { command: "echo" } })
      const turn = (await store.turns.findOne({}))!
      const run = (await store.runsForTurn(turn._id)).find((candidate) => candidate.rootSessionID === sessionID)!
      await writeFile(path.join(run.worktree, `agent-${run.side}.txt`), "agent\n")
      if (run.side === "b") return
      await writeFile(path.join(repo, "developer.txt"), "developer\n")
      await emptySide(run.worktree)
    })

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            const turnID = (yield* arena.startTurn(resolved.chat.id, "Delete one side's folder.")).turn!.id
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_stop_resolution"))

            const lost = (yield* Effect.promise(() => store.runsForTurn(turnID))).find((run) => run.side === "a")!
            expect(lost.runState).toBe("error")
            expect(lost.selectable).toBe(false)
            expect(lost.finalCommit).toBeUndefined()
            const refs = yield* Effect.promise(() => $`git for-each-ref "--format=%(refname)"`.cwd(repo).quiet().text())
            expect(refs).toMatch(/^refs\/battles\/.*\/b$/m)
            expect(refs).not.toMatch(/^refs\/battles\/.*\/a(-|$)/m)
            const shown = yield* arena.session(canonicalID)
            expect(shown.turn?.canRetry).toBe(false)
            expect(shown.runs.find((run) => run.side === "a")?.error).toBe("This side’s files were deleted.")

            yield* arena.resolveStop(turnID, "apply_b", 0)
            yield* Effect.promise(() => waitForTurn(store, turnID, "complete"))
            expect((yield* Effect.promise(() => readFile(path.join(repo, "agent-b.txt"), "utf8"))).trim()).toBe("agent")
            expect((yield* Effect.promise(() => readFile(path.join(repo, "developer.txt"), "utf8"))).trim()).toBe(
              "developer",
            )
          }),
        ).pipe(Effect.provide(fixture.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 60_000)

  test("cannot resume after a restart, and the finished side can be chosen", async () => {
    const { repo, dataDir, cleanup } = await createRepo()
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const canonicalID = nextSessionID()
    const before = createFixtureLayer(repo, canonicalID, "stuck")
    let turnID = ""

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            const resolved = yield* arena.session(canonicalID)
            turnID = (yield* arena.startTurn(resolved.chat.id, "Restart, then delete a folder.")).turn!.id
            yield* Effect.promise(() =>
              waitForRun(store, turnID, (run) => run.runState === "complete" && !!run.finalizedAt, "first side"),
            )
          }),
        ).pipe(Effect.provide(before.layer)),
      )
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const after = createFixtureLayer(repo, canonicalID, "completes")
      const runs = await store.runsForTurn(turnID)
      for (const run of runs) {
        const id = SessionID.make(run.rootSessionID)
        after.sessions.set(id, {
          info: makeSessionInfo(id, run.worktree, `Side ${run.side}`),
          messages: inProgressMessages(id, run.worktree, "Restart, then delete a folder."),
        })
      }
      const finished = runs.find((run) => run.runState === "complete")!
      const working = runs.find((run) => run._id !== finished._id)!

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const arena = yield* ArenaService.Service
            yield* arena.session(canonicalID)
            yield* Effect.promise(() => waitForTurn(store, turnID, "awaiting_vote"))
            expect((yield* arena.session(canonicalID)).turn?.canRetry).toBe(true)
            yield* Effect.promise(() => emptySide(working.worktree))
            const refused = yield* Effect.exit(arena.retryBattle(turnID))
            expect(Exit.isFailure(refused) && String(refused.cause)).toContain("files were deleted")

            const shown = yield* arena.session(canonicalID)
            expect(shown.turn?.canRetry).toBe(false)
            expect(shown.runs.find((run) => run.id === working._id)?.error).toBe("This side’s files were deleted.")
            const revision = (yield* Effect.promise(() => store.turn(turnID)))?.decisionRevision ?? 0
            yield* arena.vote(turnID, finished.side, undefined, undefined, undefined, { revision })
            const voted = yield* Effect.promise(() => waitForTurn(store, turnID, "complete"))
            expect(voted.appliedSide).toBe(finished.side)
          }),
        ).pipe(Effect.provide(after.layer)),
      )
    } finally {
      router.restore()
      await store.close()
      await cleanup()
    }
  }, 60_000)
})
