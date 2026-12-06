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
import { ARENA_SENT_AT } from "../../src/arena/session-runtime/projection"
import { ArenaTranscript } from "../../src/arena/transcript"
import { globalProjectNode } from "../../../core/test/lib/project"
import { promptLocationNode } from "../../../core/test/fixture/prompt-location"
import { offlineModels } from "../../../core/test/fixture/models"

/** Every row Core decoded for a session, by message ID, in the order it handed them over. */
const reads = new Map<string, SessionMessage.Info[]>()
const record = (sessionID: string, rows: readonly SessionMessage.Info[]) =>
  Effect.sync(() => reads.set(sessionID, [...(reads.get(sessionID) ?? []), ...rows]))

const countedReads = CoreSession.node.replace(
  CoreSession.node.mapLayer((base) =>
    Layer.effect(
      CoreSession.Service,
      Effect.map(CoreSession.Service, (sessions) =>
        CoreSession.Service.of({
          ...sessions,
          messages: (input) => sessions.messages(input).pipe(Effect.tap((rows) => record(input.sessionID, rows))),
          message: (input) =>
            sessions.message(input).pipe(Effect.tap((row) => record(input.sessionID, row ? [row] : []))),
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
const model = { providerID: Provider.ID.make("arena"), id: Model.ID.make("contestant") }
// A pasted photo and a tool screenshot, inline as they are while media_blob is off.
const image = Buffer.alloc(48 * 1024, 7).toString("base64")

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

/** A chat of 25 earlier turns, with a photo in the first prompt and a screenshot in the first answer. */
function longChat() {
  return Effect.gen(function* () {
    const sessions = yield* CoreSession.Service
    const chat = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make("/arena-root-read-test") }),
    })
    for (let turn = 0; turn < 25; turn++) {
      yield* append(chat.id, {
        id: SessionMessage.ID.make(`msg_earlier_user_${turn}`),
        type: "user",
        text: `Earlier turn ${turn}`,
        ...(turn === 0
          ? {
              files: [
                Prompt.FileAttachment.make({
                  data: image,
                  mime: "image/png",
                  source: { type: "inline" },
                  name: "a.png",
                }),
              ],
            }
          : {}),
        time: { created: earlier },
      })
      yield* append(chat.id, {
        id: SessionMessage.ID.make(`msg_earlier_answer_${turn}`),
        type: "assistant",
        agent: Agent.ID.make("build"),
        model,
        content:
          turn === 0
            ? [
                {
                  type: "tool",
                  id: "call_screenshot",
                  name: "screenshot",
                  state: {
                    status: "completed",
                    input: {},
                    content: [{ type: "file", uri: `data:image/png;base64,${image}`, mime: "image/png" }],
                  },
                  time: { created: earlier, ran: earlier, completed: earlier },
                },
              ]
            : [{ type: "text", text: `Earlier answer ${turn}` }],
        time: { created: earlier, completed: earlier },
        finish: "stop",
      })
    }
    return chat.id
  })
}

/** A contestant root forked from the chat and set to the contestant, as a battle starts one. */
function contestantRoot(chatID: Session.ID) {
  return Effect.gen(function* () {
    const arena = yield* ArenaSession
    const root = yield* arena.fork({ sessionID: chatID })
    yield* arena.setAgentModel({
      sessionID: root.id,
      agent: "build",
      model: { providerID: model.providerID, modelID: model.id, variant: "high" },
    })
    return root.id
  })
}

/** The root's thread as the window and the steer actions read it: delivered messages, then the inbox. */
function thread(sessionID: Session.ID, from?: string) {
  return Effect.gen(function* () {
    const arena = yield* ArenaSession
    reads.clear()
    const messages = yield* arena.messages({ sessionID, ...(from ? { from: MessageID.make(from) } : {}) })
    const rows = reads.get(sessionID) ?? []
    const pending = yield* arena.pending({ sessionID })
    return { transcript: [...messages, ...pending], rows }
  })
}

const promptID = "msg_run_prompt"
const later = (seconds: number) => DateTime.makeUnsafe(Date.now() + seconds * 1000)

describe("a contestant root read from the run's prompt", () => {
  it.effect("reads no row of the forked chat before the prompt and shows the same thread", () =>
    Effect.gen(function* () {
      const prompts = yield* ArenaPrompt
      const arena = yield* ArenaSession
      const root = yield* contestantRoot(yield* longChat())
      yield* prompts.steer({ sessionID: root, text: "RUN PROMPT", messageID: MessageID.make(promptID) })
      yield* arena.deliverPending(root)
      for (const [index, id] of ["msg_step_one", "msg_step_two"].entries())
        yield* append(root, {
          id: SessionMessage.ID.make(id),
          type: "assistant",
          agent: Agent.ID.make("build"),
          model: { ...model, variant: Model.VariantID.make("high") },
          content: [{ type: "text", text: `Step ${index}` }],
          time: { created: later(index + 1), completed: later(index + 1) },
          finish: "tool-calls",
        })
      yield* prompts.steer({
        sessionID: root,
        text: "DELIVERED STEER",
        metadata: { [ARENA_SENT_AT]: Date.now() + 3000 },
      })
      yield* arena.deliverPending(root)
      yield* prompts.steer({ sessionID: root, text: "QUEUED STEER", metadata: { [ARENA_SENT_AT]: Date.now() + 4000 } })

      const whole = yield* thread(root)
      const bounded = yield* thread(root, promptID)

      // The whole fork came back before: both pictures, 25 earlier turns and the contestant switch.
      expect(whole.rows).toHaveLength(55)
      expect(JSON.stringify(whole.rows)).toContain(image)
      const start = whole.rows.findIndex((row) => row.id === promptID)
      expect(start).toBe(51)
      // Now only the prompt and what followed it: no earlier row, and no picture, is decoded.
      const ids = (rows: readonly SessionMessage.Info[]) => rows.map((row) => row.id).toSorted()
      expect(ids(bounded.rows)).toEqual(ids(whole.rows.slice(start)))
      expect(bounded.rows).toHaveLength(4)
      expect(JSON.stringify(bounded.rows)).not.toContain(image)

      // The steer actions read the same entries from the prompt on, answers still pointing at it.
      const from = whole.transcript.findIndex((entry) => entry.info.id === promptID)
      expect(bounded.transcript).toEqual(whole.transcript.slice(from))
      expect(bounded.transcript.map((entry) => entry.parts[0]?.type === "text" && entry.parts[0].text)).toEqual([
        "RUN PROMPT",
        "Step 0",
        "Step 1",
        "DELIVERED STEER",
        "QUEUED STEER",
      ])
      expect(bounded.transcript[1]?.info).toMatchObject({ role: "assistant", parentID: promptID })
      // And the window's thread, blinded and cut at the prompt, is the same.
      const window = (transcript: readonly unknown[]) =>
        ArenaTranscript.fromPrompt(ArenaTranscript.project(transcript), root, promptID)
      expect(window(bounded.transcript)).toEqual(window(whole.transcript))
    }),
  )

  it.effect("shows a prompt still in the inbox, and reads nothing for it", () =>
    Effect.gen(function* () {
      const prompts = yield* ArenaPrompt
      const root = yield* contestantRoot(yield* longChat())
      yield* prompts.steer({ sessionID: root, text: "RUN PROMPT", messageID: MessageID.make(promptID) })

      const whole = yield* thread(root)
      const bounded = yield* thread(root, promptID)

      expect(bounded.rows).toEqual([])
      expect(bounded.transcript.map((entry) => String(entry.info.id))).toEqual([promptID])
      const window = (transcript: readonly unknown[]) =>
        ArenaTranscript.fromPrompt(ArenaTranscript.project(transcript), root, promptID)
      expect(window(bounded.transcript)).toEqual(window(whole.transcript))
      expect(window(bounded.transcript).messages.map((message) => message.id)).toEqual([promptID])
    }),
  )
})
