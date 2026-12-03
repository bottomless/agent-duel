import { realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { Message } from "@opencode/ai"
import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { contestantModel } from "../engine-runtime/models"
import { backend, store } from "../runtime"
import { investigationSystemPrompt, promptVersion } from "./evidence"

export const providerID = Provider.ID.make("arena-summarizer")
export const modelID = Model.ID.make("summary")
export const model = { providerID, modelID }
const requests = new Map<string, AbortController>()
const outputTokens = 16384

export function startRequest(sessionID: string) {
  const controller = new AbortController()
  requests.set(sessionID, controller)
  return () => {
    controller.abort()
    if (requests.get(sessionID) === controller) requests.delete(sessionID)
  }
}

export const nativeTools = new Set(["read", "glob", "grep"])

async function conversation(sessionID: string) {
  const database = await store()
  const saved = await database.summaryConversations.findOne({ sessionID })
  if (!saved) throw new Error("Summary conversation not found")
  return saved
}

export async function summaryFetch(input: string | URL | Request, init?: RequestInit) {
  const request = new Request(input, init)
  const sessionID = request.headers.get("x-arena-summary-session")
  if (!sessionID) throw new Error("Summary session is missing")
  const saved = await conversation(sessionID)
  const target = backend()
  if (!target) throw new Error("Arena utility credentials are unavailable")
  const body = await request.json()
  const response = await target.fetch(`${target.url}/api/arena/comparison`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scopeID: saved.turnID,
      conversation: true,
      messages: body.messages,
      tools: body.tools,
      tool_choice: body.tool_choice,
      stream: body.stream,
      stream_options: body.stream_options,
      parallel_tool_calls: body.parallel_tool_calls,
      max_tokens: Math.min(body.max_tokens ?? outputTokens, outputTokens),
      temperature: 0,
    }),
    signal: request.signal,
  })
  const database = await store()
  await database.summaryCalls.insertOne({
    _id: crypto.randomUUID(),
    conversationID: saved._id,
    chatID: saved.chatID,
    turnID: saved.turnID,
    sessionID,
    model: response.headers.get("x-arena-utility-model"),
    provider: response.headers.get("x-arena-utility-provider"),
    reasoningEffort: response.headers.get("x-arena-utility-reasoning-effort"),
    promptVersion,
    system: investigationSystemPrompt(saved.system),
    status: response.status,
    createdAt: new Date(),
  })
  return response
}

export function createSummarizerPlugin(options: { fetch?: typeof summaryFetch } = {}) {
  return define({
    id: "arena.summarizer",
    effect: (context) =>
      Effect.gen(function* () {
        yield* context.provider.transform((editor) =>
          editor.add({
            info: {
              id: providerID,
              name: "Summarizer",
              activation: "enabled",
              package: "aisdk:@openrouter/ai-sdk-provider",
              headers: {},
              body: {},
            },
            models: [
              {
                ...contestantModel,
                id: modelID,
                modelID,
                providerID,
                name: "Summarizer",
                variants: [],
                limit: { context: 128000, output: outputTokens },
              },
            ],
          }),
        )
        yield* context.aisdk.hook(
          "sdk",
          (event) =>
            Effect.sync(() => {
              const fetchSummary: typeof summaryFetch = (input, init) => {
                const request = new Request(input, init)
                const controller = requests.get(request.headers.get("x-arena-summary-session") ?? "")
                return (options.fetch ?? summaryFetch)(request, {
                  signal: controller ? AbortSignal.any([request.signal, controller.signal]) : request.signal,
                })
              }
              event.options.fetch = fetchSummary
              event.sdk = createOpenRouter({ ...event.options, apiKey: "arena-local-proxy" })
            }),
          { providerID },
        )
        yield* context.session.hook(
          "model.request",
          (event) =>
            Effect.sync(() => {
              event.headers["x-arena-summary-session"] = String(event.sessionID)
              event.chunkTimeout = 150000
            }),
          { providerID },
        )
        yield* context.session.hook(
          "context",
          (event) =>
            Effect.promise(async () => {
              const saved = await conversation(String(event.sessionID))
              event.system = [{ type: "text", text: investigationSystemPrompt(saved.system) }]
              event.messages.unshift(Message.user(saved.request), Message.assistant(saved.summary))
              for (const name of Object.keys(event.tools)) if (!nativeTools.has(name)) delete event.tools[name]
              event.options.temperature = 0
            }),
          { providerID },
        )
        yield* context.tool.hook("execute.before", (event) =>
          Effect.gen(function* () {
            const session = yield* context.session
              .get({ sessionID: event.sessionID })
              .pipe(Effect.mapError(() => new Tool.Error({ message: "Unable to verify tool access" })))
            if (session.model?.providerID !== providerID) return
            yield* Effect.tryPromise({
              try: async () => {
                const saved = await conversation(String(event.sessionID))
                if (!nativeTools.has(event.tool))
                  throw new Error("The summarizer can only read and search battle evidence")
                const input = event.input
                const path =
                  typeof input === "object" && input !== null && "path" in input && typeof input.path === "string"
                    ? input.path
                    : "."
                const root = await realpath(saved.directory)
                const target = await realpath(resolve(saved.directory, path))
                const local = relative(root, target)
                if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local))
                  throw new Error("Only this battle's preserved files and timelines are available")
              },
              catch: (error) =>
                new Tool.Error({ message: error instanceof Error ? error.message : "Unable to inspect that path" }),
            })
          }),
        )
        yield* context.session.hook(
          "title",
          (event) =>
            Effect.sync(() => {
              event.result = "Summary conversation"
            }),
          { providerID },
        )
      }),
  })
}
