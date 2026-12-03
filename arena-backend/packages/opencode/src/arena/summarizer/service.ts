import { DateTime, Effect, Fiber, Schema, Scope, Semaphore } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { z } from "zod"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionID, MessageID } from "../session-runtime"
import type { SessionInterface, PromptInterface } from "../session-runtime"
import type { Store } from "../mongo"
import type { RunDocument } from "../records"
import type { ConversationDocument, Conversation } from "./schema"
import { conversationID, preserveTrees, promptVersion, systemPrompt } from "./evidence"
import { version as engineVersion } from "../../../package.json"
import { model, startRequest } from "./plugin"

function attempt<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))) })
}

interface Dependencies {
  store: Effect.Effect<Store, Error>
  sessions: SessionInterface
  prompts: PromptInterface
  scope: Scope.Scope
  inDirectory: <A, E>(directory: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E | Error>
  timeline: (store: Store, run: RunDocument) => Effect.Effect<string, Error>
}

const initialRequest = z.object({ messages: z.array(z.object({ role: z.string(), content: z.string() })) })
const encodeMessage = Schema.encodeSync(SessionMessage.Info)

export function createSummarizer(deps: Dependencies) {
  const active = new Set<string>()
  const workers = new Map<string, Fiber.Fiber<unknown>>()
  const locks = new Map<string, Semaphore.Semaphore>()
  const cachedMessages = new Map<string, string>()
  const lock = (turnID: string) => {
    let mutex = locks.get(turnID)
    if (!mutex) {
      mutex = Semaphore.makeUnsafe(1)
      locks.set(turnID, mutex)
    }
    return mutex
  }

  const current = Effect.fn("Summarizer.current")(function* (turnID: string) {
    const store = yield* deps.store
    const turn = yield* attempt(() => store.turn(turnID))
    if (!turn) return yield* Effect.fail(new Error("Battle not found"))
    const runs = yield* attempt(() => store.runsForTurn(turnID))
    const a = runs.find((run) => run.side === "a")
    const b = runs.find((run) => run.side === "b")
    if (
      !a ||
      !b ||
      [a, b].some((run) => run.runState === "pending" || (run.runState === "complete" && !run.finalCommit))
    )
      return yield* Effect.fail(
        new Error("Chat will be ready once both agents finish or stop and their results are saved."),
      )
    const commits = {
      base: turn.frozenBaseSHA,
      a: a.finalCommit ?? turn.frozenBaseSHA,
      b: b.finalCommit ?? turn.frozenBaseSHA,
    }
    const record = yield* attempt(() => store.comparisons.findOne({ turnID }))
    const comparison =
      record?.aCommit === commits.a && record.bCommit === commits.b && record.baseCommit === commits.base
        ? record
        : undefined
    const output = comparison?.state === "complete" ? comparison.output : undefined
    const summary =
      output ??
      (comparison && !comparison.skipReason && comparison.aTree === comparison.bTree
        ? "Both agents produced identical file results. Their responses and tool activity may still differ."
        : "No generated difference summary is available for this battle. Inspect the saved results and timelines to answer questions.")
    const id = conversationID(
      {
        turnID,
        createdAt: comparison?.createdAt ?? turn.createdAt,
        baseCommit: commits.base,
        aCommit: commits.a,
        bCommit: commits.b,
        output,
      },
      comparison ? "comparison" : "results",
    )
    return {
      store,
      turn,
      a,
      b,
      commits,
      comparison,
      summary,
      id,
      saved: yield* attempt(() => store.summaryConversations.findOne({ _id: id })),
    }
  })

  const capture = Effect.fn("Summarizer.capture")(function* (store: Store, saved: ConversationDocument) {
    const messages = yield* deps.sessions.canonicalMessages(SessionID.make(saved.sessionID))
    for (const message of messages) {
      const encoded = encodeMessage(message)
      const key = `${saved._id}|${message.id}`
      const serialized = JSON.stringify(encoded)
      if (cachedMessages.get(key) === serialized) continue
      yield* attempt(() =>
        store.summaryMessages.replaceOne(
          { _id: key },
          {
            _id: key,
            conversationID: saved._id,
            chatID: saved.chatID,
            turnID: saved.turnID,
            sessionID: saved.sessionID,
            message: encoded,
            updatedAt: new Date(),
          },
          { upsert: true },
        ),
      )
      cachedMessages.set(key, serialized)
    }
    return messages
  })

  const view = Effect.fn("Summarizer.view")(function* (store: Store, saved: ConversationDocument) {
    const messages = yield* capture(store, saved)
    const visible: Conversation["messages"][number][] = []
    for (const message of messages) {
      if (message.type === "user")
        visible.push({
          id: message.id,
          role: "user",
          createdAt: DateTime.toEpochMillis(message.time.created),
          parts: [{ type: "text", text: message.text ?? "" }],
        })
      if (message.type !== "assistant") continue
      visible.push({
        id: message.id,
        role: "assistant",
        createdAt: DateTime.toEpochMillis(message.time.created),
        parts: message.content.flatMap((part): Conversation["messages"][number]["parts"][number][] => {
          if (part.type === "text") return [{ type: "text", text: part.text }]
          if (part.type !== "tool") return []
          const state = part.state
          const content = state.status === "completed" || state.status === "error" ? state.content : undefined
          return [
            {
              type: "tool",
              id: part.id,
              name: part.name,
              status: state.status,
              input: state.input,
              output: content?.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n") ?? "",
              error: state.status === "error" ? JSON.stringify(state.error) : null,
              createdAt: DateTime.toEpochMillis(part.time.created),
            },
          ]
        }),
      })
    }
    return {
      id: saved._id,
      turnID: saved.turnID,
      state: saved.state,
      error: saved.error,
      messages: visible,
    } satisfies Conversation
  })

  const get = Effect.fn("Summarizer.get")(function* (turnID: string) {
    const { store, saved } = yield* current(turnID)
    if (!saved) return null
    if (saved.state === "running" && !active.has(saved._id)) {
      saved.state = "failed"
      saved.error = "The summary conversation was interrupted. Send another message to continue."
      yield* attempt(() =>
        store.summaryConversations.updateOne(
          { _id: saved._id, state: "running" },
          { $set: { state: saved.state, error: saved.error, updatedAt: new Date() } },
        ),
      )
      const latest = yield* attempt(() => store.summaryConversations.findOne({ _id: saved._id }))
      return yield* view(store, latest ?? saved)
    }
    return yield* view(store, saved)
  })

  const ensure = Effect.fn("Summarizer.ensure")(function* (turnID: string) {
    const { store, saved, id, comparison, summary, turn, a, b, commits } = yield* current(turnID)
    if (saved) return { store, saved }
    const chat = yield* attempt(() => store.chat(turn.chatID))
    if (!chat) return yield* Effect.fail(new Error("Chat not found"))
    const directory = join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "arena", "summaries", id)
    yield* attempt(() => mkdir(directory, { recursive: true }))
    yield* attempt(() => preserveTrees({ repository: chat.repository.root, directory, commits }))
    const timelineA = yield* deps.timeline(store, a)
    const timelineB = yield* deps.timeline(store, b)
    yield* attempt(() =>
      Promise.all([
        writeFile(join(directory, "timeline-a.json"), timelineA),
        writeFile(join(directory, "timeline-b.json"), timelineB),
      ]),
    )
    const artifact = comparison?.requestArtifactID
      ? yield* attempt(() => store.artifact(comparison.requestArtifactID!))
      : undefined
    const request = artifact
      ? yield* Effect.try({
          try: () =>
            initialRequest
              .parse(JSON.parse(new TextDecoder().decode(artifact.data)))
              .messages.map((message) => message.content)
              .join("\n\n"),
          catch: () => new Error("The original summary request is unavailable"),
        })
      : `Summarize Agent A and Agent B's results for this request:\n\n${turn.userPrompt}`
    if ((yield* current(turnID)).id !== id)
      return yield* Effect.fail(new Error("The battle changed. Open the updated summary and try again."))
    const session = yield* deps.inDirectory(
      directory,
      deps.sessions.create({
        title: "Summary conversation",
        model,
        agent: "build",
        location: { directory },
        metadata: { arenaRole: "summarizer", turnID, chatID: chat._id, conversationID: id },
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "glob", resource: "*", effect: "allow" },
          { action: "grep", resource: "*", effect: "allow" },
        ],
      }),
    )
    const document: ConversationDocument = {
      _id: id,
      chatID: chat._id,
      turnID,
      sessionID: session.id,
      ...(comparison ? { comparisonID: comparison._id, comparisonCreatedAt: comparison.createdAt } : {}),
      runIDs: { a: a._id, b: b._id },
      commits,
      promptVersion,
      engineVersion,
      access: "read_only",
      directory,
      system: [
        systemPrompt(directory),
        ...[a, b].map(
          (run) =>
            `Agent ${run.side.toUpperCase()} status at capture: ${run.runState}.${run.finalCommit ? "" : " No final file snapshot was saved; this side's directory contains the starting tree, not its unfinished edits."}`,
        ),
      ].join("\n\n"),
      request,
      summary,
      state: "idle",
      error: null,
      submissions: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    yield* attempt(() => store.summaryConversations.insertOne(document))
    return { store, saved: document }
  })

  const send = (turnID: string, prompt: string, submissionID: string) =>
    lock(turnID).withPermits(1)(
      Effect.gen(function* () {
        if (!prompt.trim() || prompt.length > 32000)
          return yield* Effect.fail(new Error("Enter a message of at most 32,000 characters"))
        if (!submissionID.trim() || submissionID.length > 128)
          return yield* Effect.fail(new Error("Invalid message submission ID"))
        const { store, saved } = yield* ensure(turnID)
        if (saved.submissions.includes(submissionID)) return yield* view(store, saved)
        if (active.has(saved._id)) return yield* Effect.fail(new Error("The summarizer is still responding"))
        const sessionID = SessionID.make(saved.sessionID)
        yield* deps.inDirectory(
          saved.directory,
          deps.prompts.prompt({
            sessionID,
            model,
            agent: "build",
            text: prompt.trim(),
            messageID: MessageID.ascending(),
            noReply: true,
            metadata: { summaryConversationID: saved._id, submissionID },
          }),
        )
        saved.state = "running"
        saved.error = null
        saved.submissions.push(submissionID)
        active.add(saved._id)
        yield* attempt(() =>
          store.summaryConversations.updateOne(
            { _id: saved._id },
            { $set: { state: "running", error: null, submissions: saved.submissions, updatedAt: new Date() } },
          ),
        ).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              active.delete(saved._id)
              workers.delete(saved._id)
            }),
          ),
        )
        const finishRequest = startRequest(saved.sessionID)
        const run = deps.inDirectory(saved.directory, deps.prompts.loop({ sessionID })).pipe(
          Effect.flatMap((result) =>
            result?.info.role === "assistant" && result.info.error
              ? Effect.fail(new Error(result.info.error.name))
              : Effect.void,
          ),
          Effect.matchEffect({
            onSuccess: () =>
              attempt(() =>
                store.summaryConversations.updateOne(
                  { _id: saved._id },
                  { $set: { state: "idle", error: null, updatedAt: new Date() } },
                ),
              ),
            onFailure: () =>
              attempt(() =>
                store.summaryConversations.updateOne(
                  { _id: saved._id },
                  {
                    $set: {
                      state: "failed",
                      error: "The summarizer could not finish. Send another message to continue.",
                      updatedAt: new Date(),
                    },
                  },
                ),
              ),
          }),
          Effect.ensuring(Effect.sync(finishRequest)),
          Effect.ensuring(
            capture(store, saved).pipe(
              Effect.ignore,
              Effect.andThen(
                Effect.sync(() => {
                  active.delete(saved._id)
                  workers.delete(saved._id)
                }),
              ),
            ),
          ),
          Effect.catchCause((cause) => Effect.logError("Summary conversation failed", cause)),
        )
        const worker = yield* Effect.forkIn(run, deps.scope, { startImmediately: true })
        workers.set(saved._id, worker)
        return yield* view(store, saved)
      }),
    )

  const stop = (turnID: string) =>
    lock(turnID).withPermits(1)(
      Effect.gen(function* () {
        const { store, saved } = yield* current(turnID)
        if (!saved) return null
        yield* deps.inDirectory(saved.directory, deps.prompts.cancel(SessionID.make(saved.sessionID)))
        const worker = workers.get(saved._id)
        if (worker) yield* Fiber.join(worker)
        yield* attempt(() =>
          store.summaryConversations.updateOne(
            { _id: saved._id },
            { $set: { state: "idle", error: null, updatedAt: new Date() } },
          ),
        )
        return yield* get(turnID)
      }),
    )
  return { get, send, stop }
}
