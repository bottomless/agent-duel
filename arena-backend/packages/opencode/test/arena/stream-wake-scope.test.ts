import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GlobalBus } from "@/bus/global"
import { Recorder } from "@/arena/events"
import { connectLocalStore } from "@/arena/local-store"
import { AssignmentRegistry, proxy } from "@/arena/proxy"
import { create as createTelemetry } from "@/arena/telemetry"
import type { ChatDocument } from "@/arena/records"
import { recoverOnce, setStoreForTest } from "@/arena/runtime"
import { ArenaService } from "@/arena/service"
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
import { InstanceStore } from "@/project/instance-store"
import { MessageID, SessionID } from "@/session/schema"
import { Worktree } from "@/worktree"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"

const original = process.env.OPENCODE_ARENA
afterEach(() => {
  setStoreForTest(undefined)
  if (original === undefined) delete process.env.OPENCODE_ARENA
  else process.env.OPENCODE_ARENA = original
})

const at = new Date("2026-12-01T00:00:00.000Z")
const idleSession = SessionID.make("ses_idle_chat")
const ratedMessage = MessageID.make("msg_idle_prompt")
const busySession = "ses_busy_run"
const model = { providerID: Provider.ID.make("arena"), modelID: Model.ID.make("contestant") }

/** The idle chat's frontier answer, finished and waiting for its rating. */
const transcript: SessionV1.WithParts[] = [
  {
    info: { id: ratedMessage, sessionID: idleSession, role: "user", agent: "build", model, time: { created: 1 } },
    parts: [],
  },
  {
    info: {
      id: MessageID.make("msg_idle_response"),
      sessionID: idleSession,
      parentID: ratedMessage,
      role: "assistant",
      agent: "build",
      mode: "build",
      path: { cwd: "/fixture", root: "/fixture" },
      ...model,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 2, completed: 3 },
      finish: "stop",
    },
    parts: [],
  },
]

function idleChat(root: string): ChatDocument {
  return {
    _id: "chat-idle",
    repository: { projectID: "fixture", root },
    initialCanonicalSHA: "base",
    currentCanonicalSHA: "base",
    canonicalSessionID: idleSession,
    canonicalTranscriptHash: "hash",
    canonicalTranscriptVersion: 1,
    turnCount: 0,
    status: "ready",
    // Nothing here needs the checkout itself.
    checkoutEvicted: true,
    agentDuelCommit: "fixture",
    agentDuelBuildNumber: 0,
    opencodeVersion: "2.0.32",
    agentDuelVersion: "fixture",
    configuration: {
      modelPool: "fixture",
      agent: "fixture",
      plugins: "fixture",
      mcp: "fixture",
      skills: "fixture",
      tools: "fixture",
      system: "fixture",
    },
    utilityPromptVersion: "fixture",
    createdAt: at,
    updatedAt: at,
  }
}

function busyBinding(directory: string) {
  return {
    chatID: "chat-busy",
    turnID: "turn-busy",
    runID: "run-busy",
    rootSessionID: busySession,
    directory,
    assignment: {
      runID: "run-busy",
      rootSessionID: busySession,
      scopeID: "turn-busy",
      assignmentID: "assignment-busy",
      telemetry: true,
      chatID: "chat-busy",
    },
  }
}

/** One tool call of the busy chat's battle, from start to finish, as Core publishes it. */
function toolCall(directory: string, index: number) {
  const part = (status: "running" | "completed") => ({
    directory,
    payload: {
      type: "message.part.updated",
      properties: {
        part: {
          id: `prt_tool_${index}`,
          messageID: `msg_busy_${index}`,
          sessionID: busySession,
          type: "tool",
          tool: "bash",
          callID: `call_${index}`,
          state: {
            status,
            input: { command: "ls" },
            ...(status === "completed" ? { output: "ok", title: "ls", metadata: {} } : {}),
            time: { start: at.getTime() + index, ...(status === "completed" ? { end: at.getTime() + index + 1 } : {}) },
          },
        },
      },
    },
  })
  // A message event between the two drains the running part, so the finished one overwrites it.
  const message = {
    directory,
    payload: {
      type: "message.updated",
      properties: {
        info: { id: `msg_busy_${index}`, sessionID: busySession, role: "assistant", time: { created: 1 } },
      },
    },
  }
  return [part("running"), message, part("completed"), message]
}

test("a battle's recorded writes and permission requests wake only its own chat's streams", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-wake-scope-"))
  const store = await connectLocalStore({ directory })
  const recorder = new Recorder(store)
  const wakes = { idle: 0, busy: 0, everyChat: 0 }
  const liveWakes = { idle: 0, busy: 0, everyChat: 0 }
  const offs = [
    store.onChange(() => wakes.idle++, "chat-idle"),
    store.onChange(() => wakes.busy++, "chat-busy"),
    store.onChange(() => wakes.everyChat++),
    recorder.live.onDirty(() => liveWakes.idle++, "chat-idle"),
    recorder.live.onDirty(() => liveWakes.busy++, "chat-busy"),
    recorder.live.onDirty(() => liveWakes.everyChat++),
  ]
  try {
    // The battle's chat has no open stream, so nothing has read its turn into a cached history.
    await store.db.collection<{ _id: string; turnID: string; toolCount: number }>("runs").insertOne({
      _id: "run-busy",
      turnID: "turn-busy",
      toolCount: 0,
    })
    const binding = busyBinding(directory)
    await recorder.register(binding)
    for (let index = 0; index < 20; index++)
      for (const event of toolCall(directory, index)) GlobalBus.emit("event", event)
    GlobalBus.emit("event", {
      directory,
      payload: { type: "permission.asked", properties: { id: "per_busy", sessionID: busySession } },
    })
    GlobalBus.emit("event", {
      directory,
      payload: { type: "session.status", properties: { sessionID: busySession, status: { type: "busy" } } },
    })
    await recorder.flush(binding.turnID)

    expect((await store.run("run-busy"))?.toolCount).toBe(20)
    expect(wakes.busy).toBeGreaterThanOrEqual(20)
    expect(wakes.everyChat).toBe(wakes.busy)
    expect(liveWakes.busy).toBe(2)
    expect(liveWakes.everyChat).toBe(2)
    expect(wakes.idle).toBe(0)
    expect(liveWakes.idle).toBe(0)
  } finally {
    for (const off of offs) off()
    recorder.unregister("run-busy")
    recorder.close()
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("a battle's model requests wake only its own chat's streams", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-wake-requests-"))
  const store = await connectLocalStore({ directory })
  const wakes = { idle: 0, busy: 0, everyChat: 0 }
  const offs = [
    store.onChange(() => wakes.idle++, "chat-idle"),
    store.onChange(() => wakes.busy++, "chat-busy"),
    store.onChange(() => wakes.everyChat++),
  ]
  try {
    // The battle's chat has no open stream, so nothing has read its turn into a cached history.
    await store.db.collection<{ _id: string; turnID: string; toolCount: number }>("runs").insertOne({
      _id: "run-busy",
      turnID: "turn-busy",
      toolCount: 0,
    })
    const registry = new AssignmentRegistry()
    registry.assign(busySession, busyBinding(directory).assignment)
    const telemetry = createTelemetry(store)
    const send = async (index: number, sessionID: string, parentSessionID?: string) => {
      const response = await proxy(
        new Request("http://arena.invalid/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Session-Id": sessionID,
            ...(parentSessionID ? { "x-parent-session-id": parentSessionID } : {}),
            "x-arena-request-id": `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          },
          body: JSON.stringify({ model: "contestant", messages: [] }),
        }),
        registry,
        {
          upstream: "https://unit.invalid",
          fetch: async () =>
            Response.json({
              id: "upstream",
              choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          telemetry,
        },
      )
      await response.text()
    }
    // The contestant's steps, a subagent's steps, and a resend of the subagent's last request.
    for (let index = 0; index < 10; index++) await send(index, busySession)
    for (let index = 10; index < 20; index++) await send(index, "ses_busy_subagent", busySession)
    await send(19, "ses_busy_subagent", busySession)

    expect((await store.generationsForRuns(["run-busy"])).length).toBe(21)
    expect((await store.run("run-busy"))?.descendantSessionIDs).toEqual(["ses_busy_subagent"])
    expect(wakes.busy).toBeGreaterThan(0)
    expect(wakes.everyChat).toBe(wakes.busy)
    expect(wakes.idle).toBe(0)
  } finally {
    for (const off of offs) off()
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("an open chat with a rating to give reads its transcript once, however often it wakes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-wake-rating-"))
  const root = join(directory, "checkout")
  // A HEAD file is all the stream poll needs to name the branch.
  await mkdir(join(root, ".git"), { recursive: true })
  await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n")
  const store = await connectLocalStore({ directory: join(directory, "state") })
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  await recoverOnce(async () => {})
  const reads = { transcript: 0, git: 0 }
  const layer = ArenaService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Session, {
          messages: (input) =>
            Effect.sync(() => {
              if (input.sessionID === idleSession) reads.transcript++
              return transcript
            }),
          canonicalMessages: () => Effect.succeed([]),
        }),
        Layer.mock(Git.Service, {
          run: () =>
            Effect.sync(() => {
              reads.git++
              return { exitCode: 0, text: () => "", stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false }
            }),
        }),
        Layer.mock(Config.Service, {}),
        Layer.mock(InstanceStore.Service, {}),
        Layer.mock(SessionPrompt, {}),
        Layer.mock(Image.Service, {}),
        Layer.mock(SessionStatus, {}),
        Layer.mock(Permission, {}),
        Layer.mock(Question, {}),
        Layer.mock(Worktree.Service, {}),
        Layer.mock(MoveSessionService, {}),
        Layer.mock(LocationServiceMap.Service, {}),
      ),
    ),
  )
  const recorder = new Recorder(store)
  const snapshot = store.snapshot.bind(store)
  // A control read slow enough that the chat's next change lands during it, so the stream throws
  // the read away and reads again.
  const snapshots = spyOn(store, "snapshot").mockImplementation(async (chatID, afterSequence) => {
    await Bun.sleep(40)
    return snapshot(chatID, afterSequence)
  })
  try {
    await store.createChat(idleChat(root))
    await store.claimSingleAgentRating({
      _id: "rating-idle",
      sessionID: idleSession,
      messageID: ratedMessage,
      modelSize: "frontier",
      assignment: {
        assignmentID: "assignment-idle",
        requestedReasoning: { effort: "high" },
        enforcedReasoning: { effort: "high" },
      },
      completedAt: at,
      createdAt: at,
      updatedAt: at,
    })
    await store.db.collection<{ _id: string; turnID: string; toolCount: number }>("runs").insertOne({
      _id: "run-busy",
      turnID: "turn-busy",
      toolCount: 0,
    })
    await recorder.register(busyBinding(directory))

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const arena = yield* ArenaService.Service
          const frames: unknown[] = []
          yield* (yield* arena.stream(idleSession)).pipe(
            Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
            Effect.forkScoped,
          )
          while (frames.length === 0) yield* Effect.sleep("10 millis")
          // Let the poll's first look at the checkout settle.
          yield* Effect.sleep("300 millis")
          // The subscribe's full read checks the rating against the transcript, which is what
          // recovers it after a crash.
          expect(reads.transcript).toBe(1)
          const before = { ...reads }
          const idleReads = () => snapshots.mock.calls.filter(([chatID]) => chatID === "chat-idle").length

          // Another chat's battle runs: every tool call writes its run.
          const quiet = idleReads()
          for (let index = 0; index < 20; index++)
            for (const event of toolCall(directory, index)) GlobalBus.emit("event", event)
          yield* Effect.promise(() => recorder.flush("turn-busy"))
          yield* Effect.sleep("300 millis")
          expect(idleReads()).toBe(quiet)

          // The chat's own changes, arriving while reads are under way.
          for (let index = 0; index < 20; index++) {
            yield* Effect.promise(() =>
              store.updateChat({ _id: "chat-idle" }, { $set: { updatedAt: new Date(at.getTime() + index + 1) } }),
            )
            yield* Effect.sleep("15 millis")
          }
          yield* Effect.sleep("300 millis")
          expect(idleReads()).toBeGreaterThan(quiet)
          expect(reads.transcript).toBe(before.transcript)
          // The poll reads the checkout's HEAD file; it starts no Git process while the chat idles.
          expect(reads.git).toBe(before.git)
        }),
      ).pipe(Effect.provide(layer)),
    )
    expect(await store.pendingSingleAgentRating(idleSession)).toMatchObject({ _id: "rating-idle" })
  } finally {
    snapshots.mockRestore()
    recorder.unregister("run-busy")
    recorder.close()
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
