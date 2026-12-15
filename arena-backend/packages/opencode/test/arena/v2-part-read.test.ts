import { describe, expect, test } from "bun:test"
import { desc, eq } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { Session as CoreSession } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Provider } from "@opencode/core/provider"
import { Agent } from "@opencode/core/agent"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Model } from "@opencode/schema/model"
import * as Prompt from "@opencode/schema/prompt"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import {
  MessageID,
  Session as ArenaSession,
  SessionPrompt as ArenaPrompt,
  locationServiceMapNode,
  promptNode,
  sessionNode,
} from "../../src/arena/session-runtime"
import { partID } from "../../src/arena/session-runtime/projection"
import { globalProjectNode } from "../../../core/test/lib/project"
import { promptLocationNode } from "../../../core/test/fixture/prompt-location"
import { offlineModels } from "../../../core/test/fixture/models"

/** What Core decoded for the session under test: how many whole-session reads, and every row. */
const reads = { sessions: 0, rows: [] as SessionMessage.Info[] }
const resetReads = () => {
  reads.sessions = 0
  reads.rows = []
}

const countedReads = CoreSession.node.replace(
  CoreSession.node.mapLayer((base) =>
    Layer.effect(
      CoreSession.Service,
      Effect.map(CoreSession.Service, (sessions) =>
        CoreSession.Service.of({
          ...sessions,
          messages: (input) =>
            sessions.messages(input).pipe(
              Effect.tap((rows) =>
                Effect.sync(() => {
                  reads.sessions++
                  reads.rows.push(...rows)
                }),
              ),
            ),
          message: (input) =>
            sessions.message(input).pipe(
              Effect.tap((row) =>
                Effect.sync(() => {
                  if (row) reads.rows.push(row)
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(base)),
  ),
)

const arenaLayer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionStore.node,
    InstructionEntry.node,
    CoreSession.node,
    sessionNode,
    promptNode,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    Project.node.replace(globalProjectNode),
    LocationServiceMap.node.replace(promptLocationNode),
    locationServiceMapNode.replace(promptLocationNode),
    SessionExecution.node.replace(SessionExecution.noopLayer),
    countedReads,
    offlineModels,
  ],
)

const it = {
  effect: <A, E>(name: string, body: () => Effect.Effect<A, E, Layer.Success<typeof arenaLayer>>) =>
    test(name, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const context = yield* Layer.build(arenaLayer)
          return yield* body().pipe(Effect.provide(context))
        }).pipe(Effect.scoped),
      ),
    ),
}

const earlier = DateTime.makeUnsafe(1_700_000_000_000)
const now = DateTime.makeUnsafe(1_800_000_000_000)
const model = { providerID: Provider.ID.make("arena"), id: Model.ID.make("contestant") }
// Inline, as images are while media_blob is off. The chat's photo and the run's differ so a read can
// be told apart by what it decoded.
const chatImage = Buffer.alloc(48 * 1024, 7).toString("base64")
const runImage = Buffer.alloc(32 * 1024, 9).toString("base64")

/** Writes a row after the session's last one, as Core's own writes do. */
function append(sessionID: Session.ID, message: SessionMessage.Info) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const latest = yield* database.db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
    const seq = (latest?.seq ?? -1) + 1
    const { type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
    const created = DateTime.toEpochMillis(message.time.created)
    yield* database.db
      .insert(SessionMessageTable)
      .values({ id: message.id, session_id: sessionID, type, seq, time_created: created, time_updated: created, data })
      .run()
    yield* Bus.reserveSequence(database.db, sessionID, seq)
  })
}

const photo = (data: string) =>
  Prompt.FileAttachment.make({ data, mime: "image/png", source: { type: "inline" }, name: "photo.png" })

const screenshot = (data: string, at: DateTime.Utc): SessionMessage.AssistantContent => ({
  type: "tool",
  id: "call_screenshot",
  name: "screenshot",
  state: {
    status: "completed",
    input: {},
    content: [
      { type: "text", text: "Captured the page" },
      { type: "file", uri: `data:image/png;base64,${data}`, mime: "image/png" },
    ],
  },
  time: { created: at, ran: at, completed: at },
})

/** A chat of 25 earlier turns, with a photo in the first prompt and a screenshot in the first answer. */
function longChat() {
  return Effect.gen(function* () {
    const sessions = yield* CoreSession.Service
    const chat = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make("/arena-part-read-test") }),
    })
    for (let turn = 0; turn < 25; turn++) {
      yield* append(chat.id, {
        id: SessionMessage.ID.make(`msg_earlier_user_${turn}`),
        type: "user",
        text: `Earlier turn ${turn}`,
        ...(turn === 0 ? { files: [photo(chatImage)] } : {}),
        time: { created: earlier },
      })
      yield* append(chat.id, {
        id: SessionMessage.ID.make(`msg_earlier_answer_${turn}`),
        type: "assistant",
        agent: Agent.ID.make("build"),
        model,
        content: turn === 0 ? [screenshot(chatImage, earlier)] : [{ type: "text", text: `Earlier answer ${turn}` }],
        time: { created: earlier, completed: earlier },
        finish: "stop",
      })
    }
    return chat.id
  })
}

const promptID = SessionMessage.ID.make("msg_run_prompt")
const answerID = SessionMessage.ID.make("msg_run_answer")

/** A contestant root forked from the long chat, with the run's prompt and its first answer. */
function contestantRun() {
  return Effect.gen(function* () {
    const arena = yield* ArenaSession
    const chat = yield* longChat()
    const root = (yield* arena.fork({ sessionID: chat })).id
    yield* arena.setAgentModel({
      sessionID: root,
      agent: "build",
      model: { providerID: model.providerID, modelID: model.id, variant: "high" },
    })
    yield* append(root, {
      id: promptID,
      type: "user",
      text: "RUN PROMPT",
      files: [photo(runImage)],
      time: { created: now },
    })
    yield* append(root, {
      id: answerID,
      type: "assistant",
      agent: Agent.ID.make("build"),
      model: { ...model, variant: Model.VariantID.make("high") },
      content: [screenshot(runImage, now), { type: "text", text: "Done" }],
      time: { created: now, completed: now },
      finish: "stop",
    })
    return { chat, root }
  })
}

/** One part the way the window asks for it, and what Core decoded to answer. */
function readPart(sessionID: Session.ID, messageID: string, part: string) {
  return Effect.gen(function* () {
    const arena = yield* ArenaSession
    resetReads()
    const found = yield* arena.getPart({ sessionID, messageID: MessageID.make(messageID), partID: part })
    return { found, sessions: reads.sessions, rows: reads.rows.map((row) => String(row.id)), decoded: reads.rows }
  })
}

describe("a live part read", () => {
  it.effect("decodes only the part's own message and returns the part the transcript holds", () =>
    Effect.gen(function* () {
      const arena = yield* ArenaSession
      const { root } = yield* contestantRun()

      resetReads()
      const transcript = yield* arena.messages({ sessionID: root })
      // The whole fork, both earlier pictures included, is what a read of the session decodes.
      expect(reads.rows).toHaveLength(53)
      expect(JSON.stringify(reads.rows)).toContain(chatImage)
      const inTranscript = (messageID: string, part: string) =>
        transcript.find((entry) => entry.info.id === messageID)?.parts.find((item) => item.id === part)
      // The fork's copy of the chat's first answer, under the ID the fork gave it.
      const forked = transcript.find((entry) => entry.info.role === "assistant")
      const forkedCall = forked?.parts[0]
      expect(forkedCall).toMatchObject({ type: "tool", tool: "screenshot" })

      for (const [messageID, part] of [
        [promptID, partID(promptID, 1)], // the prompt's photo
        [answerID, partID(answerID, 0)], // the screenshot call, opened
        [answerID, partID(answerID, 1)], // its text
        [String(forked?.info.id), String(forkedCall?.id)],
      ]) {
        const read = yield* readPart(root, messageID, part)
        expect(read.found).toBeDefined()
        expect(read.found).toEqual(inTranscript(messageID, part))
        expect(read.sessions).toBe(0)
        expect(read.rows).toEqual([messageID])
      }

      // The run's photo comes back whole, with no earlier picture decoded on the way.
      const prompt = yield* readPart(root, promptID, partID(promptID, 1))
      expect(prompt.found).toMatchObject({ type: "file", url: `data:image/png;base64,${runImage}` })
      expect(JSON.stringify(prompt.decoded)).not.toContain(chatImage)
    }),
  )

  it.effect("finds nothing for a part its message does not hold, still reading one row at most", () =>
    Effect.gen(function* () {
      const prompts = yield* ArenaPrompt
      const { chat, root } = yield* contestantRun()
      // A steer the runner has not delivered lives in the inbox, which this read never covered.
      yield* prompts.steer({ sessionID: root, text: "QUEUED STEER", messageID: MessageID.make("msg_queued_steer") })

      for (const [messageID, part] of [
        [answerID, partID(promptID, 1)],
        [promptID, partID(promptID, 2)],
        ["msg_missing", partID(SessionMessage.ID.make("msg_missing"), 0)],
        ["msg_queued_steer", partID(SessionMessage.ID.make("msg_queued_steer"), 0)],
      ] as const) {
        const read = yield* readPart(root, messageID, part)
        expect(read.found).toBeUndefined()
        expect(read.sessions).toBe(0)
        expect(read.rows.length).toBeLessThanOrEqual(1)
      }

      // The prompt is the root's, not the chat's it was forked from.
      const elsewhere = yield* readPart(chat, promptID, partID(promptID, 1))
      expect(elsewhere.found).toBeUndefined()
      expect(elsewhere.sessions).toBe(0)
    }),
  )
})
