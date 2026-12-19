import { hashArenaControlToken, setArenaCredentials } from "@/arena/credentials"
import { $ } from "bun"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash, randomBytes } from "crypto"
import { imageArtifactID } from "@agent-duel/arena-service/research-protocol"
import { createServer } from "net"
import path from "path"
import { Global } from "@opencode/util/global"
import type { SessionV1 } from "../../src/arena/session-shape"
import { rename, rm, stat, writeFile } from "fs/promises"
import fs from "fs/promises"
import * as CopySnapshot from "@/arena/copy-snapshot"
import * as ArenaGit from "@/arena/git"
import * as GitState from "@/worktree/git-state"
import * as AssignmentClient from "@/arena/assignment-client"
import { stoppedResolution } from "@/arena/domain"
import { Store } from "@/arena/mongo"
import { connectLocalStore } from "@/arena/local-store"
import type { Frame } from "@/arena/stream"
import type {
  ArenaEventDocument,
  ArtifactDocument,
  BattleMetricsDocument,
  ChatDocument,
  CheckoutEvictionDocument,
  ComparisonDocument,
  GenerationDocument,
  PortCursorDocument,
  ReviewEventDocument,
  RunDocument,
  SessionArchiveDocument,
  SingleAgentRatingDocument,
  TurnDocument,
} from "@/arena/records"
import { registry, setStoreForTest } from "@/arena/runtime"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { MessageID } from "@/session/schema"
import { Server } from "@/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { json, type PublicSnapshot, TOOL_OUTPUT_BODY } from "./harness"

const arenaControlToken = "test-control-token"

function request(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set("x-paseo-control-token", arenaControlToken)
  return Server.Default().app.request(path, { ...init, headers })
}

type Document = { readonly _id: string }
type Mutable = Record<string, unknown>
type Update = Record<string, Record<string, unknown>>
const TOOL_OUTPUT_DISPLAY_CAP = 128
const CONTESTANT_WORKTREE_INSTRUCTION =
  "Git is prepared at the frozen base in an isolated worktree. Work in $(pwd). Branch changes in this worktree are part of your result. Port aliases belong only to this contestant environment. Earlier turns ran in environments that are now closed. Their ports and preview URLs were updated to this environment's values in earlier answers, reasoning, tool calls, and tool output. Earlier file reads, edits, writes, and grep matches, files on disk, long JSON documents, and user messages keep the original ports. Read a file again before you edit it. Any other port or preview URL may belong to another process: connect only to your own ports and preview URLs, and stop only processes you started in this environment. Do not reuse a log path or process ID from an earlier message. Read the current port aliases and preview URLs from the environment. Run the project the way its developers run it, so the whole project works from the preview URL. For browser-facing services, bind to HOST=127.0.0.1 and use PORT/PASEO_PORT for the primary listener or PASEO_PORT2/PASEO_PORT3 for additional listeners. Start long-running services so they remain alive after the shell tool returns, then verify the assigned port is listening before reporting the matching public URL: ARENA_PREVIEW_URL for PASEO_PORT, ARENA_PREVIEW_URL2 for PASEO_PORT2, or ARENA_PREVIEW_URL3 for PASEO_PORT3."

function record(value: unknown): value is Mutable {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function valueAt(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => (record(current) ? current[key] : undefined), value)
}

function equal(actual: unknown, expected: unknown) {
  if (Array.isArray(actual) && !Array.isArray(expected)) return actual.includes(expected)
  return actual === expected
}

function matches(value: unknown, filter: unknown): boolean {
  if (!record(filter)) return equal(value, filter)
  if (!record(value)) return false
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return Array.isArray(expected) && expected.some((item) => matches(value, item))
    const actual = valueAt(value, key)
    if (!record(expected) || !Object.keys(expected).some((item) => item.startsWith("$"))) {
      return equal(actual, expected)
    }
    return Object.entries(expected).every(([operator, operand]) => {
      if (operator === "$exists") return (actual !== undefined) === operand
      if (operator === "$ne") return !equal(actual, operand)
      if (operator === "$gt") return typeof actual === "number" && typeof operand === "number" && actual > operand
      if (operator === "$type") return typeof actual === operand
      if (operator === "$in") return Array.isArray(operand) && operand.includes(actual)
      if (operator === "$all")
        return Array.isArray(actual) && Array.isArray(operand) && operand.every((item) => actual.includes(item))
      if (operator === "$nin")
        return !Array.isArray(actual) || !Array.isArray(operand) || operand.every((item) => !actual.includes(item))
      return false
    })
  })
}

function setAt(value: Mutable, path: string, next: unknown) {
  const keys = path.split(".")
  const leaf = keys.pop()
  if (!leaf) return
  const target = keys.reduce<Mutable>((current, key) => {
    const nested = record(current[key]) ? current[key] : {}
    current[key] = nested
    return nested
  }, value)
  target[leaf] = next
}

function unsetAt(value: Mutable, path: string) {
  const keys = path.split(".")
  const leaf = keys.pop()
  const target = keys.reduce<unknown>((current, key) => (record(current) ? current[key] : undefined), value)
  if (leaf && record(target)) delete target[leaf]
}

function applyUpdate(value: unknown, update: Update) {
  if (!record(value)) return
  Object.entries(update.$set ?? {}).forEach(([path, next]) => setAt(value, path, next))
  Object.keys(update.$unset ?? {}).forEach((path) => unsetAt(value, path))
  Object.entries(update.$inc ?? {}).forEach(([path, amount]) => {
    setAt(
      value,
      path,
      (typeof valueAt(value, path) === "number" ? (valueAt(value, path) as number) : 0) + Number(amount),
    )
  })
  Object.entries(update.$push ?? {}).forEach(([path, item]) => {
    const values = valueAt(value, path)
    if (Array.isArray(values)) values.push(item)
    else setAt(value, path, [item])
  })
  Object.entries(update.$addToSet ?? {}).forEach(([path, item]) => {
    const values = valueAt(value, path)
    if (Array.isArray(values) && !values.includes(item)) values.push(item)
    else if (!Array.isArray(values)) setAt(value, path, [item])
  })
  Object.entries(update.$pullAll ?? {}).forEach(([path, removed]) => {
    const values = valueAt(value, path)
    if (!Array.isArray(values) || !Array.isArray(removed)) return
    setAt(
      value,
      path,
      values.filter((item) => !removed.includes(item)),
    )
  })
  Object.entries(update.$min ?? {}).forEach(([path, item]) => {
    const current = valueAt(value, path)
    if (current === undefined || (current instanceof Date && item instanceof Date && item < current))
      setAt(value, path, item)
  })
}

function collection<T extends Document>() {
  const values: T[] = []
  const find = (filter: unknown = {}) => {
    let selected = values.filter((item) => matches(item, filter))
    return {
      sort(specification: Record<string, number>) {
        selected = selected.toSorted((a, b) => {
          for (const [field, direction] of Object.entries(specification)) {
            const left = valueAt(a, field)
            const right = valueAt(b, field)
            const comparison = (left ?? "") < (right ?? "") ? -1 : (left ?? "") > (right ?? "") ? 1 : 0
            if (comparison !== 0) return comparison * direction
          }
          return 0
        })
        return this
      },
      limit(size: number) {
        selected = selected.slice(0, size)
        return this
      },
      async toArray() {
        return selected
      },
      async next() {
        return selected[0] ?? null
      },
    }
  }
  return {
    values,
    async insertOne(value: T) {
      values.push(value)
      return { acknowledged: true, insertedId: value._id }
    },
    async replaceOne(filter: unknown, replacement: T, options?: { upsert?: boolean }) {
      const index = values.findIndex((item) => matches(item, filter))
      if (index < 0) {
        if (!options?.upsert) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
        values.push(replacement)
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, insertedId: replacement._id }
      }
      values[index] = replacement
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }
    },
    async findOne(filter: unknown) {
      return values.find((item) => matches(item, filter)) ?? null
    },
    find,
    async findOneAndUpdate(filter: unknown, update: Update) {
      const value = values.find((item) => matches(item, filter))
      if (!value) return null
      applyUpdate(value, update)
      return value
    },
    async updateOne(filter: unknown, update: Update) {
      const value = values.find((item) => matches(item, filter))
      if (!value) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
      applyUpdate(value, update)
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }
    },
    async updateMany(filter: unknown, update: Update) {
      const selected = values.filter((item) => matches(item, filter))
      selected.forEach((value) => applyUpdate(value, update))
      return { acknowledged: true, matchedCount: selected.length, modifiedCount: selected.length }
    },
    async deleteOne(filter: unknown) {
      const index = values.findIndex((item) => matches(item, filter))
      if (index >= 0) values.splice(index, 1)
      return { acknowledged: true, deletedCount: index >= 0 ? 1 : 0 }
    },
    async deleteMany(filter: unknown) {
      const retained = values.filter((item) => !matches(item, filter))
      const deletedCount = values.length - retained.length
      values.splice(0, values.length, ...retained)
      return { acknowledged: true, deletedCount }
    },
    async bulkWrite(operations: ReadonlyArray<{ updateOne: { filter: unknown; update: Update } }>) {
      let modifiedCount = 0
      for (const operation of operations) {
        const value = values.find((item) => matches(item, operation.updateOne.filter))
        if (!value) continue
        applyUpdate(value, operation.updateOne.update)
        modifiedCount++
      }
      return { modifiedCount }
    },
    aggregate(pipeline: ReadonlyArray<{ $match?: unknown }>) {
      const selected = values.filter((item) => matches(item, pipeline[0]?.$match ?? {}))
      return {
        async next() {
          return selected.length
            ? {
                storedSize: selected.reduce((sum, item) => sum + Number(valueAt(item, "storedSize") ?? 0), 0),
              }
            : null
        },
      }
    },
  }
}

function memoryStore() {
  const chats = collection<ChatDocument>()
  const turns = collection<TurnDocument>()
  const runs = collection<RunDocument>()
  const generations = collection<GenerationDocument>()
  const events = collection<ArenaEventDocument>()
  const sessionArchives = collection<SessionArchiveDocument>()
  const singleAgentRatings = collection<SingleAgentRatingDocument>()
  const artifacts = collection<ArtifactDocument>()
  const comparisons = collection<ComparisonDocument>()
  const checkoutEvictions = collection<CheckoutEvictionDocument>()
  const reviewEvents = collection<ReviewEventDocument>()
  const battleMetrics = collection<BattleMetricsDocument>()
  const portCursors = collection<PortCursorDocument>()
  const restart = () =>
    Object.assign(Object.create(Store.prototype), {
      chats,
      turns,
      runs,
      generations,
      events,
      sessionArchives,
      singleAgentRatings,
      artifacts,
      comparisons,
      checkoutEvictions,
      reviewEvents,
      battleMetrics,
      portCursors,
      artifactQueues: new Map<string, Promise<void>>(),
      runArtifactBytes: new Map<string, number>(),
      artifactDeletions: 0,
    }) as Store
  return {
    store: restart(),
    restart,
    chats,
    turns,
    runs,
    generations,
    events,
    sessionArchives,
    singleAgentRatings,
    artifacts,
    comparisons,
    checkoutEvictions,
    reviewEvents,
    battleMetrics,
  }
}

const testProfiles = [
  { slug: "test/model-a", displayName: "Test Model A" },
  { slug: "test/model-b", displayName: "Test Model B" },
  { slug: "test/model-c", displayName: "Test Model C" },
] as const

function chunks(lines: ReadonlyArray<unknown>) {
  return new Response(
    `${lines.map((line) => `data: ${typeof line === "string" ? line : JSON.stringify(line)}`).join("\n\n")}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )
}

function contestantResponse(
  model: string,
  ordinal: number,
  tool?: "bash" | "question" | "read",
  normalFixture: false | "file" | "transcript" = false,
  /** The command to run, or for a read the file to read. */
  commandOverride?: string,
  generationKey: string = String(ordinal),
) {
  const base = { id: `chatcmpl-${generationKey}`, object: "chat.completion.chunk", model }
  if (!tool) {
    return chunks([
      { ...base, choices: [{ index: 0, delta: { role: "assistant" } }] },
      {
        ...base,
        choices: [{ index: 0, delta: { content: `Completed contestant result ${ordinal}.` } }],
      },
      {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      },
      "[DONE]",
    ])
  }
  const call = `call-${generationKey}`
  const name = tool
  const command =
    commandOverride ??
    (normalFixture === "transcript"
      ? ":"
      : normalFixture === "file"
        ? "printf 'normal contestant result\\n' > normal-result.txt; git add normal-result.txt; git commit -m 'test: record normal turn'"
        : ordinal === 1
          ? `printf 'result 1\\n' > arena-result.txt; printf '%s\\n' '${TOOL_OUTPUT_BODY}'`
          : `printf 'result ${ordinal}\\n' > arena-result.txt`)
  const argumentsValue =
    tool === "question"
      ? {
          questions: [
            {
              question: "Continue this contestant run?",
              header: "Continue",
              options: [{ label: "Proceed", description: "Continue the isolated run." }],
            },
          ],
        }
      : tool === "read"
        ? { filePath: commandOverride }
        : { command }
  return chunks([
    { ...base, choices: [{ index: 0, delta: { role: "assistant" } }] },
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: call, type: "function", function: { name, arguments: "" } }],
          },
        },
      ],
    },
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: {
                  arguments: JSON.stringify(argumentsValue),
                },
              },
            ],
          },
        },
      ],
    },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
    },
    "[DONE]",
  ])
}

function installOpenRouterStub(options?: {
  readonly delayedOrdinal?: number
  readonly delayMs?: number
  readonly delayAllMs?: number
  readonly assignmentError?: string
  readonly questionOrdinals?: ReadonlyArray<number>
  readonly emptyOrdinals?: ReadonlyArray<number>
  readonly contestantCommands?: Readonly<Partial<Record<number, string>>>
  /** Files a contestant reads with the read tool, one per request, before it answers. */
  readonly contestantReads?: Readonly<Partial<Record<number, readonly string[]>>>
  /** Contestants whose first request fails with a retryable 503 the engine will not wait out. */
  readonly failFirstOrdinals?: ReadonlyArray<number>
  /** Runs once the control plane holds a newly resolved decision, before the engine reads the answer. */
  readonly afterResolve?: (resolved: {
    readonly scopeID: string
    readonly decision?: string
    readonly token?: string | null
  }) => Promise<void> | void
  /** Answers a difference-summary request in place of the stub's report; undefined keeps the report. */
  readonly utilityResponse?: () => Promise<Response | undefined>
  /** Scripts a contestant reply outright, subagent requests included; undefined falls back to the rules above. */
  readonly respond?: (request: {
    readonly model: string
    readonly messages: ReadonlyArray<{ readonly role?: string; readonly content?: unknown }>
  }) => Response | Promise<Response> | undefined
}) {
  const original = globalThis.fetch
  const calls = new Map<string, number>()
  const ordinal = new Map<string, number>()
  const completedNormalCommands = new Set<string>()
  const contestantRequests: Array<{
    readonly model: string
    readonly messages?: Array<{ readonly content?: Array<{ readonly text?: string }> }>
    readonly provider?: {
      readonly sort?: string
      readonly require_parameters?: boolean
      readonly max_price?: { readonly prompt?: number; readonly completion?: number }
    }
  }> = []
  let utilityCalls = 0
  const utilityPrompts: string[] = []
  type TestAssignment = {
    readonly scopeID: string
    readonly assignmentID: string
    readonly model: (typeof testProfiles)[number]
  }
  const assignmentSets = new Map<string, { readonly decision?: string; readonly assignments: Array<TestAssignment> }>()
  const assignmentsByScope = new Map<string, TestAssignment>()
  const assignmentsByID = new Map<string, TestAssignment>()
  let assignmentSequence = 0
  const execute = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    const authorization = new Headers(init?.headers).get("Authorization")
    if (url.origin !== "https://control.test" || authorization !== "Bearer test-session") {
      throw new Error("Arena request did not use the authenticated control-plane route")
    }
    if (url.pathname === "/api/arena/assignments") {
      const body = JSON.parse(String(init?.body)) as {
        action: "create" | "resolve"
        kind: "battle" | "single"
        scopeID: string
        decision?: string
        token?: string | null
      }
      const key = `${body.kind}:${body.scopeID}`
      let set = assignmentSets.get(key)
      if (body.action === "create") {
        if (options?.assignmentError) return Response.json({ error: options.assignmentError }, { status: 503 })
        if (!set) {
          const count = body.kind === "battle" ? 2 : 1
          const created = Array.from({ length: count }, (_, offset) => {
            const model = testProfiles[(assignmentSequence + offset) % testProfiles.length]!
            const assignment = {
              scopeID: body.scopeID,
              assignmentID: `assignment-${assignmentSequence}-${offset}`,
              model,
            }
            assignmentsByScope.set(`${assignment.scopeID}:${assignment.assignmentID}`, assignment)
            assignmentsByID.set(assignment.assignmentID, assignment)
            return assignment
          })
          assignmentSequence++
          set = { assignments: created }
          assignmentSets.set(key, set)
        }
        return Response.json({
          assignments: set.assignments.map(({ assignmentID }) => ({ assignmentID })),
          decided: set.decision !== undefined,
        })
      }
      if (!set) return Response.json({ error: "not found" }, { status: 404 })
      if (set.decision && set.decision !== body.decision) {
        return Response.json({
          decision: set.decision,
          assignments: set.assignments.map(({ assignmentID, model }) => ({
            assignmentID,
            model: model.displayName,
          })),
        })
      }
      assignmentSets.set(key, { ...set, decision: body.decision })
      await options?.afterResolve?.({ scopeID: body.scopeID, decision: body.decision, token: body.token })
      return Response.json({
        decision: body.decision,
        assignments: set.assignments.map(({ assignmentID, model }) => ({ assignmentID, model: model.displayName })),
      })
    }
    if (url.pathname === "/api/arena/comparison") {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
      utilityCalls++
      utilityPrompts.push(body.messages[0]?.content ?? "")
      const answered = await options?.utilityResponse?.()
      if (answered) return answered
      return Response.json({
        provider: "groq",
        choices: [{ message: { content: "The two retained Git results and transcripts were compared." } }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      })
    }
    if (url.pathname !== "/api/openrouter/api/v1/chat/completions")
      throw new Error(`Unexpected external request: ${url}`)
    const body = JSON.parse(String(init?.body)) as {
      model: string
      messages?: Array<{
        readonly role?: string
        readonly content?: string | Array<{ readonly text?: string }>
      }>
    }
    const headers = new Headers(init?.headers)
    if (headers.has("x-arena-assignment")) throw new Error("Contestant request carried a legacy routing token")
    const assignmentID = headers.get("x-arena-assignment-id")
    const scopeID = headers.get("x-arena-scope-id")
    const assigned = assignmentID && scopeID ? assignmentsByScope.get(`${scopeID}:${assignmentID}`) : undefined
    if (!assigned) throw new Error("Contestant request did not carry a valid opaque assignment")
    body.model = assigned.model.slug
    contestantRequests.push(body)
    const count = (calls.get(body.model) ?? 0) + 1
    calls.set(body.model, count)
    const number = ordinal.get(body.model) ?? ordinal.size + 1
    ordinal.set(body.model, number)
    const scripted = await options?.respond?.({ model: body.model, messages: body.messages ?? [] })
    if (scripted) return scripted
    if (options?.delayAllMs !== undefined) await Bun.sleep(options.delayAllMs)
    else if (options?.delayedOrdinal === number) await Bun.sleep(options.delayMs ?? 0)
    // A retry-after past the engine's two-minute retry window ends its own retries at once.
    if (count === 1 && options?.failFirstOrdinals?.includes(number)) {
      return Response.json({ error: { message: "Unavailable" } }, { status: 503, headers: { "retry-after": "121" } })
    }
    const latestUserMessage = body.messages?.findLast((message) => message.role === "user")
    const requestText = JSON.stringify(latestUserMessage?.content ?? "")
    const normalFixture = requestText.includes("canonical normal turn") || requestText.includes("without a battle")
    const transcriptOnlyFixture = requestText.includes("transcript-only normal turn")
    const normalCommandKey = `${body.model}\n${requestText}`
    const runNormalCommand = (normalFixture || transcriptOnlyFixture) && !completedNormalCommands.has(normalCommandKey)
    if (runNormalCommand) completedNormalCommands.add(normalCommandKey)
    const reads = runNormalCommand ? undefined : options?.contestantReads?.[number]
    const read = reads?.[count - 1]
    const tool = runNormalCommand
      ? "bash"
      : read
        ? "read"
        : reads || count !== 1 || options?.emptyOrdinals?.includes(number)
          ? undefined
          : options?.questionOrdinals?.includes(number)
            ? "question"
            : "bash"
    return contestantResponse(
      "contestant",
      number,
      tool,
      runNormalCommand ? (transcriptOnlyFixture ? "transcript" : "file") : false,
      read ?? options?.contestantCommands?.[number],
      // OpenRouter generates one opaque ID per request even when a tool loop
      // sends multiple requests to the same model.
      `${number}-${count}`,
    )
  }
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-session",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: hashArenaControlToken(arenaControlToken),
  })
  globalThis.fetch = Object.assign(execute, { preconnect: original.preconnect.bind(original) })
  return {
    calls,
    contestantRequests,
    modelForAssignment: (assignmentID: string) => assignmentsByID.get(assignmentID)?.model.slug,
    /** The decision the control plane holds for a battle, if one was resolved. */
    battleDecision: (scopeID: string) => assignmentSets.get(`battle:${scopeID}`)?.decision,
    /** Resolves a battle on the control plane only, as a request whose local write never landed. */
    resolveBattle: (scopeID: string, decision: string) => {
      const set = assignmentSets.get(`battle:${scopeID}`)
      if (!set) throw new Error(`Arena battle has no assignments: ${scopeID}`)
      assignmentSets.set(`battle:${scopeID}`, { ...set, decision })
    },
    utilityCalls: () => utilityCalls,
    /** Utility requests other than the chat's title alone; anything unrecognized counts as a report. */
    reportCalls: () => utilityPrompts.filter((prompt) => !prompt.startsWith("Name the task in the user prompt")).length,
    restore: () => {
      setArenaCredentials(undefined)
      globalThis.fetch = original
    },
  }
}
async function exists(path: string) {
  return stat(path)
    .then(() => true)
    .catch(() => false)
}

async function waitForRemoved(path: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (!(await exists(path))) return
    await Bun.sleep(10)
  }
  throw new Error(`Arena worktree was not removed: ${path}`)
}

async function waitForReadyChat(store: Store, chatID: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const chat = await store.chat(chatID)
    if (chat?.status === "ready") return chat
    await Bun.sleep(10)
  }
  throw new Error(`Arena chat did not return to ready: ${chatID}`)
}

async function waitForTurn(
  store: Store,
  turnID: string,
  state: TurnDocument["state"],
  timeoutOrUntil: number | ((turn: TurnDocument) => boolean) = 20_000,
) {
  // `until` is for a state the turn can re-enter: a review parks in `application_failed`, and its
  // answer can land the turn there again as `conflicted`.
  const until = typeof timeoutOrUntil === "function" ? timeoutOrUntil : undefined
  const deadline = Date.now() + (typeof timeoutOrUntil === "number" ? timeoutOrUntil : 20_000)
  while (Date.now() < deadline) {
    const turn = await store.turn(turnID)
    if (turn?.state === state && (!until || until(turn))) return turn
    if (
      turn &&
      turn.state !== state &&
      ["discarded", "application_failed", "canonicalization_failed"].includes(turn.state)
    ) {
      const runs = await store.runsForTurn(turnID)
      throw new Error(
        `Arena turn reached ${turn.state} while waiting for ${state}: ${turn.failureReason ?? "no failure recorded"}; git=${JSON.stringify(turn.gitApplication)}; ${JSON.stringify(
          runs.map((run) => ({ side: run.side, runState: run.runState, error: run.error })),
        )}`,
      )
    }
    await Bun.sleep(10)
  }
  throw new Error(`Arena turn did not reach ${state}`)
}
/**
 * The warm pair is prepared after the turn completes, so that the chat reaches `ready` — and
 * the user's next prompt can start a turn — without waiting on the project's setup command.
 * `complete` therefore no longer implies a prepared pair; this is what does. Until that warm-up
 * starts, the turn still holds the pair its own send used, so only the next generation counts.
 */
async function waitForWarmPair(store: Store, turnID: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const turn = await store.turn(turnID)
    const warm = turn && turn.warmPreparation?.generation === turn.turnIndex + 1 ? turn.warmPreparation : undefined
    if (warm?.state === "ready") return turn
    if (warm?.state === "failed") throw new Error(`Arena warm preparation failed: ${warm.error ?? "no error recorded"}`)
    await Bun.sleep(10)
  }
  throw new Error("Arena did not prepare a warm pair")
}

async function waitForCanonicalTranscriptChange(store: Store, chatID: string, previousHash: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const chat = await store.chat(chatID)
    if (chat && chat.canonicalTranscriptHash !== previousHash) return chat
    await Bun.sleep(10)
  }
  throw new Error("Arena did not reconcile the single-agent transcript")
}

async function waitForTrunkConflicts(store: Store, chatID: string, expected: ReadonlyArray<string>) {
  const deadline = Date.now() + 20_000
  let observed: ReadonlyArray<string> | undefined
  while (Date.now() < deadline) {
    const chat = await store.chat(chatID)
    observed = chat?.trunkConflicts
    if (chat && (observed ?? []).join("\n") === expected.join("\n")) return chat
    await Bun.sleep(10)
  }
  throw new Error(`Arena trunk conflicts stayed ${JSON.stringify(observed)} instead of ${JSON.stringify(expected)}`)
}

async function waitForOneCompletedRun(store: Store, turnID: string) {
  const deadline = Date.now() + 20_000
  let observed: Awaited<ReturnType<Store["runsForTurn"]>> = []
  while (Date.now() < deadline) {
    observed = await store.runsForTurn(turnID)
    if (observed.filter((run) => run.completedAt).length === 1) return observed
    await Bun.sleep(10)
  }
  const turn = await store.turn(turnID)
  throw new Error(
    `Arena runs did not expose independent completion times: ${JSON.stringify({
      turn: turn && { state: turn.state, failureReason: turn.failureReason },
      runs: observed.map((run) => ({
        side: run.side,
        runState: run.runState,
        error: run.error,
        completedAt: run.completedAt,
      })),
    })}`,
  )
}

async function waitForMixedRunTerminals(store: Store, turnID: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const runs = await store.runsForTurn(turnID)
    if (
      runs.filter((run) => run.runState === "complete" && run.selectable).length === 1 &&
      runs.filter((run) => run.runState === "pending").length === 1
    ) {
      return runs
    }
    await Bun.sleep(10)
  }
  throw new Error("Arena runs did not reach mixed complete and pending terminals")
}

async function waitForQuestions(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  headers: Record<string, string>,
  turnID: string,
  count: number,
) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const snapshot = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
    if (snapshot.runs.reduce((total, run) => total + (run.questions?.length ?? 0), 0) === count) return snapshot
    await Bun.sleep(10)
  }
  throw new Error(`Arena runs did not expose ${count} pending questions`)
}

/**
 * Contestants that run one command and then, for the given ordinals, ask a question; the rest
 * answer after the command. Asking after a tool keeps the question in the contestant's own
 * worktree, as in a battle past its first steps.
 */
function askAfterShell(
  askingOrdinals: ReadonlyArray<number>,
  command: (ordinal: number) => string = () => "printf ready",
) {
  const ordinals = new Map<string, number>()
  return (input: {
    readonly model: string
    readonly messages: ReadonlyArray<{ readonly role?: string; readonly content?: unknown }>
  }) => {
    const ordinal = ordinals.get(input.model) ?? ordinals.size + 1
    ordinals.set(input.model, ordinal)
    const lastUser = input.messages.findLastIndex((message) => message.role === "user")
    const results = input.messages.slice(lastUser + 1).filter((message) => message.role === "tool").length
    const key = `${ordinal}-${results}`
    if (results === 0) return contestantResponse("contestant", ordinal, "bash", false, command(ordinal), key)
    if (results === 1 && askingOrdinals.includes(ordinal)) {
      return contestantResponse("contestant", ordinal, "question", false, undefined, key)
    }
    return contestantResponse("contestant", ordinal, undefined, false, undefined, key)
  }
}

async function waitForSelectableRun(store: Store, turnID: string, side: "a" | "b") {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const run = (await store.runsForTurn(turnID)).find((item) => item.side === side)
    if (run?.selectable) return run
    await Bun.sleep(10)
  }
  throw new Error(`Arena ${side.toUpperCase()} run did not become selectable`)
}

async function waitForComparison(store: Store, turnID: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const comparison = await store.comparisons.findOne({ turnID })
    if (comparison?.state === "complete") return comparison
    if (comparison?.state === "failed") throw new Error(`Arena comparison failed: ${comparison.error}`)
    await Bun.sleep(10)
  }
  throw new Error("Arena comparison did not complete")
}

async function observeArenaStream(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toContain("text/event-stream")
  const reader = response.body!.getReader()
  const frames: Frame[] = []
  let failure: unknown
  const reading = (async () => {
    const decoder = new TextDecoder()
    let pending = ""
    for (;;) {
      const value = await reader.read()
      if (value.done) return
      pending += decoder.decode(value.value, { stream: true }).replace(/\r\n/g, "\n")
      let boundary: number
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const event = pending.slice(0, boundary)
        pending = pending.slice(boundary + 2)
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (data) frames.push(JSON.parse(data) as Frame)
      }
    }
  })().catch((error: unknown) => {
    failure = error
  })
  return {
    frames,
    async until(predicate: (frame: Frame) => boolean) {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (failure) throw failure
        const found = frames.find(predicate)
        if (found) return found
        await Bun.sleep(20)
      }
      throw new Error("Arena SSE did not deliver the expected state")
    },
    async [Symbol.asyncDispose]() {
      await reader.cancel()
      await reading
      reader.releaseLock()
    },
  }
}

// The V2 server uses a separate SQLite store per fixture. The legacy instance and
// database cleanup below belongs to the tests using the 1.x runtime.
let localFixture: { close: () => Promise<void> } | undefined

async function openLocalFixture() {
  const database = await tmpdir()
  const store = await connectLocalStore({ directory: database.path })
  localFixture = {
    async close() {
      await store.close()
      await database[Symbol.asyncDispose]()
    },
  }
  return store
}

async function startLocalSession(directory: string, headers: HeadersInit) {
  const { data } = await json<{ data: { id: string } }>(
    await request("/api/session", {
      method: "POST",
      headers,
      body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
    }),
  )
  return data
}

afterEach(async () => {
  delete process.env.OPENCODE_ARENA
  setArenaCredentials(undefined)
  setStoreForTest(undefined)
  registry.assignments.clear()
  if (localFixture) {
    const fixture = localFixture
    localFixture = undefined
    return fixture.close()
  }
  await disposeAllInstances()
  await resetDatabase()
})

// Starts a battle in a fresh checkout whose worktree host copy fails the way it did on a tester's
// Windows laptop, when a scanner held the fresh copy.
async function startUncopyableBattle(memory: ReturnType<typeof memoryStore>) {
  const directory = await tmpdir({
    git: true,
    config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
  })
  await $`git add opencode.json`.cwd(directory.path).quiet()
  await $`git commit -m "test: configure failed creation fixture"`.cwd(directory.path).quiet()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(memory.store)
  const held = spyOn(GitState, "copyGitState").mockRejectedValue(
    Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }),
  )
  const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
  const source = await json<{ id: string }>(
    await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Failed creation" }) }),
  )
  const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
  const admitted = await json<PublicSnapshot>(
    await request(`/arena/chats/${attached.chat.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "This battle cannot prepare its worktrees." }),
    }),
  )
  const turnID = admitted.turn?.id
  if (!turnID) throw new Error("Arena did not admit the failing battle")
  return { directory, held, headers, sessionID: source.id, turnID }
}

async function waitForTurnState(memory: ReturnType<typeof memoryStore>, turnID: string, state: string) {
  const deadline = Date.now() + 20_000
  let turn = await memory.store.turn(turnID)
  while (turn?.state !== state && Date.now() < deadline) {
    await Bun.sleep(10)
    turn = await memory.store.turn(turnID)
  }
  if (turn?.state !== state) throw new Error(`Arena turn stayed ${turn?.state}, expected ${state}`)
  return turn
}

/** A battle that never started ends discarded, with nobody named and both sides settled. */
async function expectBlindAbort(memory: ReturnType<typeof memoryStore>, turnID: string, reason: string) {
  const ended = await waitForTurnState(memory, turnID, "discarded")
  expect(ended.resolution).toEqual({ kind: "aborted", reason, revealed: false })
  expect(ended.placement.a.model).toBeUndefined()
  expect(ended.placement.b.model).toBeUndefined()
  expect(ended.revealAt).toBeUndefined()
  const runs = await memory.store.runsForTurn(turnID)
  expect(runs).toHaveLength(2)
  for (const run of runs) {
    expect(run.runState).toBe("error")
    expect(run.completedAt).toBeDefined()
  }
  const stored = JSON.stringify({ turn: ended, runs })
  for (const profile of testProfiles) {
    expect(stored).not.toContain(profile.slug)
    expect(stored).not.toContain(profile.displayName)
  }
  expect((await memory.store.chat(ended.chatID))?.status).toBe("ready")
}

describe("Arena service vertical slice", () => {
  for (const action of ["send", "archive"] as const) {
    test(`keeps warm ownership local while another chat starts (${action})`, async () => {
      await using directory = await tmpdir({
        git: true,
        config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
      })
      await using data = await tmpdir()
      await writeFile(`${directory.path}/source.txt`, "base\n")
      await $`git add opencode.json source.txt`.cwd(directory.path).quiet()
      await $`git commit -m "test: cross-chat warm ownership"`.cwd(directory.path).quiet()
      await writeFile(`${directory.path}/source.txt`, "staged\n")
      await $`git add source.txt`.cwd(directory.path).quiet()
      await writeFile(`${directory.path}/source.txt`, "working\n")
      const store = await connectLocalStore({ directory: data.path })
      const command = "cat source.txt; printf 'LOCK_TOOL_OK\\n'"
      const router = installOpenRouterStub({ contestantCommands: { 1: command, 2: command, 3: command } })
      process.env.OPENCODE_ARENA = "1"
      setStoreForTest(store)
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const until = async (label: string, check: () => Promise<boolean>) => {
        const deadline = Date.now() + 60_000
        while (!(await check())) {
          if (Date.now() > deadline) throw new Error(`Warm ownership test did not make progress: ${label}`)
          await Bun.sleep(10)
        }
      }
      // Holds the background chat's next pair in its ignored-content sync, the part of warm
      // preparation that runs outside the repository lock. The foreground chat's first battle is
      // generation 1, so only the pair for the background chat's second turn waits here.
      let warmEntered = false
      let releaseWarm!: () => void
      const warmReleased = new Promise<void>((resolve) => {
        releaseWarm = resolve
      })
      const apply = CopySnapshot.applyIgnoredResync
      let held: ReturnType<typeof spyOn> | undefined
      try {
        const create = async (title: string) => {
          const session = await json<{ id: string }>(
            await request("/session", { method: "POST", headers, body: JSON.stringify({ title }) }),
          )
          const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${session.id}`, { headers }))
          return { sessionID: session.id, chatID: attached.chat.id }
        }
        const background = await create("Warm owner")
        const foreground = await create("Independent foreground")
        const send = (chatID: string) =>
          request(`/arena/chats/${chatID}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Read source.txt with a tool." }),
          })
        const first = await json<PublicSnapshot>(await send(background.chatID))
        await until("initial battle", async () => (await store.turn(first.turn!.id))?.state === "awaiting_vote")
        held = spyOn(CopySnapshot, "applyIgnoredResync").mockImplementation(async (input) => {
          if (input.targetRoot.includes("/generation-2-")) {
            warmEntered = true
            await warmReleased
          }
          return apply(input)
        })
        expect(
          (
            await request(`/arena/turns/${first.turn!.id}/vote`, {
              method: "POST",
              headers,
              body: JSON.stringify({ vote: "a" }),
            })
          ).status,
        ).toBe(200)
        await until("warm setup gate", async () => warmEntered)
        const pending =
          action === "send"
            ? send(background.chatID)
            : request(`/arena/sessions/${background.sessionID}/archive`, { method: "POST", headers })
        let foregroundResponse: Response | undefined
        void send(foreground.chatID)
          .then((response) => {
            foregroundResponse = response
          })
          .catch(() => undefined)
        void pending.catch(() => undefined)
        await until("foreground admission", async () => foregroundResponse !== undefined)
        const next = await json<PublicSnapshot>(foregroundResponse!)
        await until("foreground battle", async () => (await store.turn(next.turn!.id))?.state === "awaiting_vote")
        expect((await store.turn(first.turn!.id))?.warmPreparation?.state).toBe("pending")
        expect((await store.chat(background.chatID))?.activeTurnID).toBeUndefined()
        const runs = await store.runsForTurn(next.turn!.id)
        const parts = await Promise.all(
          runs.map(async (run) => {
            const messages = await json<
              Array<{ parts: Array<{ type: string; state?: { status: string; output?: string } }> }>
            >(await request(`/session/${run.rootSessionID}/message`, { headers }))
            expect(await Bun.file(`${run.worktree}/source.txt`).text()).toBe("working\n")
            expect(await $`git show :source.txt`.cwd(run.worktree).quiet().text()).toBe("staged\n")
            return messages.flatMap((message) => message.parts)
          }),
        )
        expect(
          parts
            .flat()
            .some(
              (part) =>
                part.type === "tool" &&
                part.state?.status === "completed" &&
                part.state.output?.includes("LOCK_TOOL_OK"),
            ),
        ).toBe(true)
        releaseWarm()
        const completed = await pending
        expect(completed.status).toBe(200)
        if (action === "send") {
          const resumed = await json<PublicSnapshot>(completed)
          await until(
            "same-chat continuation",
            async () => (await store.turn(resumed.turn!.id))?.state === "awaiting_vote",
          )
          const resumedRuns = await store.runsForTurn(resumed.turn!.id)
          expect(resumedRuns.every((run) => run.worktree.includes("generation-2-"))).toBe(true)
        } else {
          const archived = await json<PublicSnapshot>(completed)
          expect(archived.chat.status).toBe("archived")
          const warm = (await store.turn(first.turn!.id))?.warmPreparation
          expect(warm?.state).toBe("failed")
          const slots = Object.values(warm!.worktrees)
          expect(slots).toHaveLength(2)
          for (const slot of slots) {
            expect(await exists(slot!.directory)).toBe(false)
            if (slot!.forkedSessionID)
              expect((await request(`/session/${slot!.forkedSessionID}`, { headers })).status).toBe(404)
          }
        }
      } finally {
        releaseWarm()
        held?.mockRestore()
        router.restore()
        setStoreForTest(undefined)
        await disposeAllInstances()
        await store.close()
      }
    }, 180_000)
  }

  test("keeps assignment identities outside desktop records until the vote", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure opaque assignment fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Opaque Arena assignments" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Produce two blinded results." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the opaque assignment battle")
      const unresolved = await waitForTurn(memory.store, turnID, "awaiting_vote")
      const privateBeforeVote = JSON.stringify({ turn: unresolved, runs: await memory.store.runsForTurn(turnID) })
      for (const profile of testProfiles) {
        expect(privateBeforeVote).not.toContain(profile.slug)
        expect(privateBeforeVote).not.toContain(profile.displayName)
      }
      expect(unresolved.placement.a.model).toBeUndefined()
      expect(unresolved.placement.b.model).toBeUndefined()

      const publicBeforeVote = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(publicBeforeVote.turn?.revealed).toBe(false)
      expect(publicBeforeVote.turn?.identities).toBeUndefined()

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      const publicAfterVote = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(publicAfterVote.turn?.revealed).toBe(true)
      expect(testProfiles.map((profile) => profile.displayName)).toContain(publicAfterVote.turn?.identities?.a.name)
      expect(testProfiles.map((profile) => profile.displayName)).toContain(publicAfterVote.turn?.identities?.b.name)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("ends a battle that fails while it is being created without naming either side", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure failed creation fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    // What a tester's Windows laptop answered when a scanner held the fresh host copy.
    const held = spyOn(GitState, "copyGitState").mockRejectedValue(
      Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" }),
    )

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Failed creation" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "This battle cannot prepare its worktrees." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the failing battle")

      const deadline = Date.now() + 20_000
      let failed = await memory.store.turn(turnID)
      while (failed?.state !== "discarded" && Date.now() < deadline) {
        await Bun.sleep(10)
        failed = await memory.store.turn(turnID)
      }
      if (failed?.state !== "discarded") throw new Error(`Arena failed battle stayed ${failed?.state}`)
      expect(held).toHaveBeenCalled()
      expect(failed.transitionTimestamps.creation_failed).toBeDefined()
      expect(failed.resolution).toEqual({
        kind: "aborted",
        reason: "Arena battle failed before resolution",
        revealed: false,
      })
      expect(failed.placement.a.model).toBeUndefined()
      expect(failed.placement.b.model).toBeUndefined()
      expect(failed.revealAt).toBeUndefined()

      const runs = await memory.store.runsForTurn(turnID)
      expect(runs).toHaveLength(2)
      for (const run of runs) {
        expect(run.runState).toBe("error")
        expect(run.completedAt).toBeDefined()
      }
      const stored = JSON.stringify({ turn: failed, runs })
      for (const profile of testProfiles) {
        expect(stored).not.toContain(profile.slug)
        expect(stored).not.toContain(profile.displayName)
      }

      const shown = await json<PublicSnapshot & { history: ReadonlyArray<{ id: string; identities?: unknown }> }>(
        await request(`/arena/turns/${turnID}`, { headers }),
      )
      expect(shown.chat.status).toBe("ready")
      expect(shown.turn?.revealed).toBe(false)
      expect(shown.turn?.identities).toBeUndefined()
      expect(shown.runs.every((run) => run.identity === undefined)).toBe(true)
      expect(shown.history.find((item) => item.id === turnID)?.identities).toBeUndefined()
    } finally {
      held.mockRestore()
      router.restore()
    }
  }, 30_000)

  test("ends a battle that fails to start even when the control plane cannot answer", async () => {
    const memory = memoryStore()
    const router = installOpenRouterStub()
    const unreachable = spyOn(AssignmentClient, "resolveAssignments").mockRejectedValue(
      new Error("Arena control plane is unreachable"),
    )
    const failed = await startUncopyableBattle(memory)
    await using _directory = failed.directory
    try {
      await expectBlindAbort(memory, failed.turnID, "Arena battle failed before resolution")
      expect(unreachable).toHaveBeenCalled()
    } finally {
      unreachable.mockRestore()
      failed.held.mockRestore()
      router.restore()
    }
  }, 30_000)

  test("Try again after a failed start runs in the same chat", async () => {
    const memory = memoryStore()
    const router = installOpenRouterStub()
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure retried creation fixture"`.cwd(directory.path).quiet()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    // The copy is complete but its rename fails, as on the tester's laptop: a `.partial` copy
    // is left in the chat's fresh worktree directory.
    const held = spyOn(GitState, "copyGitState").mockImplementationOnce(async (input) => {
      await fs.mkdir(`${input.target}.partial/refs`, { recursive: true })
      await writeFile(`${input.target}.partial/HEAD`, "ref: refs/heads/main\n")
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    })
    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Retried creation" }) }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const send = async () => {
        const admitted = await json<PublicSnapshot>(
          await request(`/arena/chats/${attached.chat.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Produce two blinded results." }),
          }),
        )
        if (!admitted.turn?.id) throw new Error("Arena did not admit the battle")
        return admitted.turn.id
      }
      const failed = await send()
      await expectBlindAbort(memory, failed, "Arena battle failed before resolution")
      const retried = await send()
      // The leftover copy must not reach the next battle's base as untracked work.
      const settled = await waitForTurn(memory.store, retried, "awaiting_vote")
      expect(settled.frozenBaseSHA).toBe((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim())
      expect((await memory.store.runsForTurn(retried)).map((run) => run.runState)).toEqual(["complete", "complete"])
    } finally {
      held.mockRestore()
      router.restore()
    }
  }, 60_000)

  test("archives a chat whose battle failed to start without naming either side", async () => {
    const memory = memoryStore()
    const router = installOpenRouterStub()
    // The first abort fails, so the turn is still creation_failed when the workspace is archived.
    const unrecorded = spyOn(memory.store, "recordAbort").mockRejectedValueOnce(new Error("store unavailable"))
    const failed = await startUncopyableBattle(memory)
    await using _directory = failed.directory
    try {
      await waitForTurnState(memory, failed.turnID, "creation_failed")
      const deadline = Date.now() + 20_000
      while (unrecorded.mock.calls.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(unrecorded).toHaveBeenCalledTimes(1)

      const archived = await json<PublicSnapshot>(
        await request(`/arena/sessions/${failed.sessionID}/archive`, { method: "POST", headers: failed.headers }),
      )
      expect(archived.chat.status).toBe("archived")
      const ended = await waitForTurnState(memory, failed.turnID, "discarded")
      expect(ended.resolution).toEqual({
        kind: "aborted",
        reason: "Arena workspace was archived before resolution",
        revealed: false,
      })
      expect(ended.placement.a.model).toBeUndefined()
      expect(ended.placement.b.model).toBeUndefined()
      const runs = await memory.store.runsForTurn(failed.turnID)
      expect(runs.map((run) => run.runState)).toEqual(["error", "error"])
    } finally {
      unrecorded.mockRestore()
      failed.held.mockRestore()
      router.restore()
    }
  }, 30_000)

  test("a run that reads large screenshots reaches the vote, and no snapshot carries them", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    const photon = await import("@silvia-odwyer/photon-node")
    // Noise does not compress, like a real screenshot.
    const png = (side: number) => {
      const image = new photon.PhotonImage(new Uint8Array(randomBytes(side * side * 4)), side, side)
      const bytes = Buffer.from(image.get_bytes())
      image.free()
      return bytes
    }
    // Each is just within the read tool's image limits, so it is kept as read. Held inline, the four
    // put each side's transcript over the artifact limit, so neither was kept and the turn had nothing
    // to compare: it stopped instead of asking for a vote.
    const screenshots = Array.from({ length: 4 }, () => png(900))
    const files = screenshots.map((_, index) => `screenshot-${index + 1}.png`)
    for (const [index, file] of files.entries()) await writeFile(`${directory.path}/${file}`, screenshots[index]!)
    await $`git add opencode.json ${files}`.cwd(directory.path).quiet()
    await $`git commit -m "test: add screenshots"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ contestantReads: { 1: files, 2: files } })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    // The window gets none of the screenshots' bytes: sent along, each snapshot below was over 34 MB,
    // and the daemon closes a socket that has more than 64 MiB waiting. The pasted image goes without
    // its data too, and the battle card loads it from the run when it shows it.
    const screenshotData = screenshots.map((bytes) => bytes.subarray(0, 3000).toString("base64"))
    const pasted = png(64).toString("base64")
    const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
    const expectLight = async (snapshot: PublicSnapshot) => {
      const text = JSON.stringify(snapshot)
      expect(text.length).toBeLessThan(1024 * 1024)
      expect(screenshotData.filter((data) => text.includes(data))).toEqual([])
      expect(text).not.toContain(pasted.slice(0, 3000))
      for (const run of snapshot.runs) {
        const prompt = (run.messages ?? []).find((message) => message.role === "user")
        const image = (run.parts?.[String(prompt?.id)] ?? [])
          .map((part) => part as unknown as { id: string; type: string; url: string; previewed?: string[] })
          .find((part) => part.type === "file")
        expect(image).toMatchObject({ url: "", previewed: ["url"] })
        const whole = await json<{ part: { url: string } }>(
          await request(`/arena/runs/${encodeURIComponent(run.id)}/parts/${encodeURIComponent(image!.id)}`, {
            headers,
          }),
        )
        expect(whole.part.url).toStartWith("data:image/")
      }
    }

    try {
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Screenshots" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            prompt: "Make the page match this.",
            attachments: [{ type: "image", mimeType: "image/png", data: pasted }],
          }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the screenshot battle")
      const deadline = Date.now() + 30_000
      let settled = await memory.store.turn(turnID)
      while (
        settled?.state !== "awaiting_vote" &&
        settled?.state !== "awaiting_stop_resolution" &&
        Date.now() < deadline
      ) {
        await Bun.sleep(20)
        settled = await memory.store.turn(turnID)
      }
      expect(settled?.state).toBe("awaiting_vote")

      const imageIDs = screenshots.map((bytes) => createHash("sha256").update(bytes).digest("hex"))
      for (const run of await memory.store.runsForTurn(turnID)) {
        const transcript = await memory.store.artifact(`${run._id}|transcript`)
        expect(transcript?.truncated).toBe(false)
        expect(transcript?.imageIDs).toEqual(expect.arrayContaining(imageIDs))
        expect(transcript!.storedSize).toBeLessThan(1024 * 1024)
        for (const [index, id] of imageIDs.entries()) {
          expect(await memory.store.artifact(imageArtifactID(run._id, id))).toMatchObject({
            kind: "image",
            storedSize: screenshots[index]!.byteLength,
            truncated: false,
          })
        }
      }

      const followedUp = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Check them once more.", target: "both" }),
        }),
      )
      await expectLight(followedUp)
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      const voted = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      // A vote answers with the controls; the resubscribe after it brings the threads.
      expect(voted.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
      expect(JSON.stringify(voted).length).toBeLessThan(1024 * 1024)
      await waitForTurn(memory.store, turnID, "complete")
      await expectLight(await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers })))
    } finally {
      router.restore()
    }
  }, 90_000)

  test("Auto Accept answers a cold side's ask after staging reloads its worktree", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    // The build agent asks before reading `*.env.*`.
    await writeFile(`${directory.path}/.env.local`, "LOCAL_ENV_READ=1\n")
    await $`git add opencode.json .env.local`.cwd(directory.path).quiet()
    await $`git commit -m "test: add a local env file"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ contestantReads: { 1: [".env.local"], 2: [".env.local"] } })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Auto Accept" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      // The chat's first battle has no warm pair, so both sides are cold: each request leaves from
      // the canonical instance and the side's worktree instance is replaced once it is staged.
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Check the local settings.", autoAccept: true }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the Auto Accept battle")
      const deadline = Date.now() + 20_000
      let asked: ReadonlyArray<Readonly<Record<string, unknown>>> = []
      // A turn that failed will not reach the vote, so stop there instead of waiting out the deadline.
      const failed = ["discarded", "application_failed", "canonicalization_failed"]
      let settled = await memory.store.turn(turnID)
      while (settled?.state !== "awaiting_vote" && !failed.includes(settled?.state ?? "") && Date.now() < deadline) {
        const snapshot = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
        asked = snapshot.runs.flatMap((run) => run.permissions ?? [])
        if (asked.length > 0) break
        await Bun.sleep(20)
        settled = await memory.store.turn(turnID)
      }
      expect(asked).toEqual([])
      expect({ state: settled?.state, failureReason: settled?.failureReason }).toEqual({
        state: "awaiting_vote",
        failureReason: undefined,
      })

      for (const run of await memory.store.runsForTurn(turnID)) {
        const messages = await json<
          Array<{ parts: Array<{ type: string; tool?: string; state?: { status: string; output?: string } }> }>
        >(await request(`/session/${run.rootSessionID}/message`, { headers }))
        const reads = messages
          .flatMap((message) => message.parts)
          .filter((part) => part.type === "tool" && part.tool === "read")
        expect(reads.map((part) => part.state?.status)).toEqual(["completed"])
        expect(reads[0]?.state?.output).toContain("LOCAL_ENV_READ=1")
      }
    } finally {
      router.restore()
    }
  }, 60_000)

  test("honors an already committed valid decision instead of applying a later choice", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure authoritative vote fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Authoritative Arena vote" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Produce two results for an authoritative vote." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the authoritative vote battle")
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      const committed = await fetch("https://control.test/api/arena/assignments", {
        method: "POST",
        headers: { Authorization: "Bearer test-session", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolve", kind: "battle", scopeID: turnID, decision: "select:a" }),
      })
      expect(committed.status).toBe(200)

      const acknowledged = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "b" }),
        }),
      )
      expect(acknowledged.turn?.vote).toBe("a")
      expect(acknowledged.turn?.appliedSide).toBe("a")
      await waitForTurn(memory.store, turnID, "complete")
      expect((await memory.store.turn(turnID))?.resolution).toMatchObject({
        kind: "vote",
        vote: "a",
        appliedSide: "a",
      })
    } finally {
      router.restore()
    }
  }, 30_000)

  test.each(["snapshot", "stream"])("blocks and restores a canonical checkout through %s", async (transport) => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure canonical recovery fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const gitDirectory = `${directory.path}/.git`
    const hiddenGitDirectory = `${directory.path}/.git.arena-unavailable`
    let checkoutHidden = false

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Canonical recovery",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(attached.chat.status).toBe("ready")

      const read = async () => {
        if (transport === "snapshot")
          return json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
        await using observed = await observeArenaStream(
          await request(`/arena/sessions/${source.id}/stream`, { headers }),
        )
        const frame = await observed.until((frame) => frame.kind === "snapshot")
        if (frame.kind !== "snapshot") throw new Error("Expected initial snapshot")
        return frame.snapshot
      }

      await rename(gitDirectory, hiddenGitDirectory)
      checkoutHidden = true
      const blocked = await read()
      expect(blocked.chat.status).toBe("blocked")
      expect(blocked.chat.blockedReason).toContain("trunk worktree is unavailable")
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("blocked")

      await $`git init -q`.cwd(directory.path)
      await $`git config user.email replacement@example.test`.cwd(directory.path).quiet()
      await $`git config user.name Replacement`.cwd(directory.path).quiet()
      await writeFile(`${directory.path}/replacement-repository.txt`, "replacement\n")
      await $`git add replacement-repository.txt`.cwd(directory.path).quiet()
      await $`git commit -m "test: unrelated replacement repository"`.cwd(directory.path).quiet()
      const replacement = await read()
      expect(replacement.chat.status).toBe("blocked")
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("blocked")

      await rm(gitDirectory, { recursive: true, force: true })
      await rename(hiddenGitDirectory, gitDirectory)
      checkoutHidden = false
      const restored = await read()
      expect(restored.chat.status).toBe("ready")
      expect(restored.chat.blockedReason).toBeUndefined()
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("ready")
    } finally {
      if (checkoutHidden) {
        await rm(gitDirectory, { recursive: true, force: true })
        await rename(hiddenGitDirectory, gitDirectory)
      }
    }
  })

  test("follows the trunk branch when the developer cuts one between turns", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure trunk rename fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-session",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: hashArenaControlToken(arenaControlToken),
    })

    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const source = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Trunk rename",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        }),
      }),
    )
    const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    expect(attached.chat.status).toBe("ready")
    expect(attached.chat.trunk.branch).toBeTruthy()

    // Cut at HEAD and checked out, which is what the workspace's Create branch action runs. The
    // commit does not move, so only the name the next turn would host contestants on changes.
    await $`git switch -c feature/cut-between-turns`.cwd(directory.path).quiet()

    const after = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    expect(after.chat.status).toBe("ready")
    expect(after.chat.trunk.branch).toBe("feature/cut-between-turns")
    const stored = await memory.store.chat(attached.chat.id)
    expect(stored?.arenaBranch).toBe("feature/cut-between-turns")
    expect(stored?.canonicalCheckout?.branch).toBe("feature/cut-between-turns")
    expect(stored?.repository.branch).toBe("feature/cut-between-turns")
  })

  test("tells a subscribed chat about a branch cut while it listens", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure subscribed trunk fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-session",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: hashArenaControlToken(arenaControlToken),
    })

    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const source = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Subscribed trunk",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        }),
      }),
    )

    // The app subscribes once and then listens, which is the case a re-attach would hide.
    await using observed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
    await observed.until((frame) => frame.kind === "snapshot")

    await $`git switch -c feature/cut-while-listening`.cwd(directory.path).quiet()

    // The chat's own state reaches a subscriber as a control change, not a second bootstrap.
    const carried = await observed.until(
      (frame) =>
        frame.kind === "changes" &&
        frame.changes.some(
          (change) => change.kind === "state" && change.snapshot.chat.trunk.branch === "feature/cut-while-listening",
        ),
    )
    expect(carried.kind).toBe("changes")
  })

  test("inspects a checkout another chat moved once, not on every poll", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure moved checkout fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-session",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: hashArenaControlToken(arenaControlToken),
    })

    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const source = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Moved checkout",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        }),
      }),
    )
    const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    const trunk = attached.chat.trunk.branch
    await using observed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
    await observed.until((frame) => frame.kind === "snapshot")
    const inspections = spyOn(ArenaGit, "inspectCanonical")
    try {
      // What another chat's vote on an existing branch leaves behind: a new branch name and a new
      // head. This chat records neither until its own next turn, so the branch answer keeps
      // disagreeing with the record. A full inspection writes the index tree, and the inspection
      // used to run on every tick and take index.lock under that other chat's next vote.
      await $`git switch -c feature/moved-by-another-chat`.cwd(directory.path).quiet()
      await $`git commit --allow-empty -m "test: another chat's winner"`.cwd(directory.path).quiet()
      const deadline = Date.now() + 10_000
      while (inspections.mock.calls.length === 0 && Date.now() < deadline) await Bun.sleep(50)
      expect(inspections.mock.calls.length).toBe(1)
      await Bun.sleep(3_500)
      expect(inspections.mock.calls.length).toBe(1)

      const stored = await memory.store.chat(attached.chat.id)
      expect(stored?.status).toBe("ready")
      expect(stored?.canonicalCheckout?.branch).toBe(trunk)
    } finally {
      inspections.mockRestore()
    }
  })

  test("keeps a chat usable on a conflicted trunk and refuses only the battle", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure conflicted trunk fixture"`.cwd(directory.path).quiet()
    const trunkBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    await writeFile(`${directory.path}/f`, "base\n")
    await $`git add f`.cwd(directory.path).quiet()
    await $`git commit -m base`.cwd(directory.path).quiet()
    await $`git checkout -b side`.cwd(directory.path).quiet()
    await writeFile(`${directory.path}/f`, "side\n")
    await $`git commit -am side`.cwd(directory.path).quiet()
    await $`git checkout ${trunkBranch}`.cwd(directory.path).quiet()
    await writeFile(`${directory.path}/f`, "trunk\n")
    await $`git commit -am trunk`.cwd(directory.path).quiet()
    const merged = await $`git merge side`.cwd(directory.path).quiet().nothrow()
    expect(merged.exitCode).not.toBe(0)
    expect((await $`git ls-files -u`.cwd(directory.path).quiet().text()).trim().split("\n")).toHaveLength(3)

    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Conflicted trunk",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(attached.chat.status).toBe("ready")
      expect(attached.chat.trunkConflicts).toEqual(["f"])
      expect(attached.chat.blockedReason).toBeUndefined()

      const refused = await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "This battle must wait for a clean trunk." }),
      })
      const body = (await refused.json()) as { readonly data?: { readonly message?: string } }
      expect(refused.status).toBe(400)
      expect(body.data?.message).toContain("Unresolved merge conflicts: f")
      // Only startTurnUnlocked's guard names the single-agent escape. snapshotBase's
      // OperationError stops at the file list, so this pins which check refused the battle.
      expect(body.data?.message).toContain("turn Battle off")
      const held = await memory.store.chat(attached.chat.id)
      expect(held?.status).toBe("ready")
      expect(held?.activeTurnID).toBeUndefined()
      expect(memory.turns.values).toHaveLength(0)

      const previousHash = held?.canonicalTranscriptHash ?? ""
      const singlePass = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          parts: [{ type: "text", text: "Resolve the merge conflict in the trunk." }],
        }),
      })
      expect(singlePass.status).toBe(200)
      expect(await memory.store.latestSingleAgentRating(source.id)).toBeTruthy()
      const afterFirstPass = await waitForCanonicalTranscriptChange(memory.store, attached.chat.id, previousHash)
      // The normal-turn path writes the list too, so a single-agent turn on a conflicted trunk
      // must not erase it.
      expect(afterFirstPass.status).toBe("ready")
      expect(afterFirstPass.trunkConflicts).toEqual(["f"])

      await writeFile(`${directory.path}/f`, "resolved\n")
      await $`git add f`.cwd(directory.path).quiet()
      await $`git commit -m merged`.cwd(directory.path).quiet()

      // A second single-agent turn clears the list through beginNormalTurn and
      // reconcileNormalTurn, before any session GET can clear it through reconciliation.
      const secondPass = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          parts: [{ type: "text", text: "Confirm the trunk is clean now." }],
        }),
      })
      expect(secondPass.status).toBe(200)
      const afterSecondPass = await waitForTrunkConflicts(memory.store, attached.chat.id, [])
      expect(afterSecondPass.trunkConflicts).toBeUndefined()
      expect(afterSecondPass.status).toBe("ready")

      const cleared = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(cleared.chat.status).toBe("ready")
      expect(cleared.chat.trunkConflicts).toBeUndefined()
      expect((await memory.store.chat(attached.chat.id))?.trunkConflicts).toBeUndefined()
    } finally {
      router.restore()
    }
  }, 45_000)

  test("restores a blocked checkout while its stream stays connected", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
    const source = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Live canonical repair" }),
      }),
    )
    await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    const gitDirectory = `${directory.path}/.git`
    const hiddenGitDirectory = `${directory.path}/.git.arena-unavailable`
    await rename(gitDirectory, hiddenGitDirectory)
    let hidden = true
    try {
      await using observed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
      const initial = await observed.until((frame) => frame.kind === "snapshot")
      if (initial.kind !== "snapshot") throw new Error("Expected initial snapshot")
      expect(initial.snapshot.chat.status).toBe("blocked")
      await rename(hiddenGitDirectory, gitDirectory)
      hidden = false
      const restored = await observed.until(
        (frame) =>
          frame.kind === "changes" &&
          frame.changes.some((change) => change.kind === "state" && change.snapshot.chat.status === "ready"),
      )
      expect(restored.kind).toBe("changes")
      expect(observed.frames.filter((frame) => frame.kind === "snapshot")).toHaveLength(1)
      expect((await memory.store.chat(initial.snapshot.chat.id))?.status).toBe("ready")
    } finally {
      if (hidden) await rename(hiddenGitDirectory, gitDirectory)
    }
  })

  test("serializes concurrent turn starts for one chat", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure concurrent start fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Concurrent Arena start" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const responses = await Promise.all(
        ["First request", "Second request"].map((prompt) =>
          request(`/arena/chats/${attached.chat.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt }),
          }),
        ),
      )
      expect(responses.filter((response) => response.ok)).toHaveLength(1)
      expect(responses.filter((response) => !response.ok)).toHaveLength(1)
      const admittedResponse = responses.find((response) => response.ok)
      if (!admittedResponse) throw new Error("Arena did not admit either concurrent start")
      const admitted = await json<PublicSnapshot>(admittedResponse)
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return the admitted concurrent turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      expect(memory.turns.values).toHaveLength(1)
      expect(await memory.store.runsForTurn(turnID)).toHaveLength(2)
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
    } finally {
      router.restore()
    }
  }, 30_000)

  // Startup recovery runs again in this process, so the service's own records of the pair (its
  // watches and synced state) survive; a real restart loses them and re-clones every root.
  test("keeps a warm pair distrusted through startup recovery and refreshes it at the next send", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure warm recovery fixture"`.cwd(directory.path).quiet()
    await writeFile(`${directory.path}/.git/info/exclude`, "\n.arena-warm-cache\n", { flag: "a" })
    await writeFile(`${directory.path}/.arena-warm-cache`, "warm seed\n")
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Warm recovery" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Prepare a warm pair after this result." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return the warm recovery turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      const completed = await waitForWarmPair(memory.store, turnID)
      const warmA = completed?.warmPreparation?.worktrees.a
      const warmB = completed?.warmPreparation?.worktrees.b
      if (!warmA || !warmB) throw new Error("Arena did not prepare both warm recovery worktrees")
      expect(completed?.warmPreparation?.state).toBe("ready")
      expect(await Bun.file(`${warmA.directory}/.arena-warm-cache`).text()).toBe("warm seed\n")
      expect(await Bun.file(`${warmB.directory}/.arena-warm-cache`).text()).toBe("warm seed\n")
      await writeFile(`${warmA.directory}/.arena-warm-cache`, "corrupted after preparation\n")
      await writeFile(`${warmB.directory}/opencode.json`, "{}\n")
      setStoreForTest(memory.store)
      await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))

      // Nothing watched the pair while the daemon was down, so recovery keeps it without trusting
      // it, and the next send brings it back to its base where it stands.
      expect((await memory.store.turn(turnID))?.warmPreparation?.state).toBe("ready")
      expect(await Promise.all([exists(warmA.directory), exists(warmB.directory)])).toEqual([true, true])
      const next = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Start from the refreshed pair." }),
        }),
      )
      const nextTurnID = next.turn?.id
      if (!nextTurnID) throw new Error("Arena did not return the turn after recovery")
      await waitForTurn(memory.store, nextTurnID, "awaiting_vote")
      expect((await memory.store.turn(nextTurnID))?.setupTimings?.warmPath).toBe("refreshed")
      const runs = await memory.store.runsForTurn(nextTurnID)
      expect(runs.map((run) => run.worktree).toSorted()).toEqual([warmA.directory, warmB.directory].toSorted())
      for (const run of runs) {
        expect(await Bun.file(`${run.worktree}/.arena-warm-cache`).text()).toBe("warm seed\n")
        expect(await Bun.file(`${run.worktree}/opencode.json`).text()).toBe(
          await Bun.file(`${directory.path}/opencode.json`).text(),
        )
      }
    } finally {
      router.restore()
    }
  }, 30_000)

  /**
   * A chat left as a battle leaves it: one vote applied, the retained winner and the next turn's warm
   * pair in place. Records which directories' instances the engine disposes from here on.
   */
  async function votedChatWithWarmPair(directory: string, memory: ReturnType<typeof memoryStore>) {
    const headers = { "content-type": "application/json", "x-opencode-directory": directory }
    const source = await json<{ id: string }>(
      await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Idle unload" }) }),
    )
    const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    const disposed = new Set<string>()
    const onEvent = (event: GlobalEvent) => {
      if (event.payload.type === "server.instance.disposed" && event.directory) disposed.add(event.directory)
    }
    GlobalBus.on("event", onEvent)
    const observe = () => request(`/arena/sessions/${source.id}/stream`, { headers }).then(observeArenaStream)
    const send = async (prompt: string) => {
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt }),
        }),
      )
      if (!admitted.turn?.id) throw new Error("Arena did not return the turn")
      return admitted.turn.id
    }
    return {
      disposed,
      observe,
      send,
      stopObserving: () => GlobalBus.off("event", onEvent),
      async voteAndWarm(turnID: string) {
        await waitForTurn(memory.store, turnID, "awaiting_vote")
        await json<PublicSnapshot>(
          await request(`/arena/turns/${turnID}/vote`, {
            method: "POST",
            headers,
            body: JSON.stringify({ vote: "a" }),
          }),
        )
        await waitForTurn(memory.store, turnID, "complete")
        const completed = await waitForWarmPair(memory.store, turnID)
        const warm = [
          completed?.warmPreparation?.worktrees.a?.directory,
          completed?.warmPreparation?.worktrees.b?.directory,
        ]
        const winner = (await memory.store.chat(attached.chat.id))?.retainedWinner?.worktree
        if (!warm[0] || !warm[1] || !winner) throw new Error("Arena did not keep a winner and a warm pair")
        return { warm: [warm[0], warm[1]], winner }
      },
    }
  }

  async function disposedWithin(disposed: ReadonlySet<string>, directories: readonly string[], milliseconds: number) {
    const deadline = Date.now() + milliseconds
    while (directories.some((path) => !disposed.has(path)) && Date.now() < deadline) await Bun.sleep(50)
    return directories.map((path) => disposed.has(path))
  }

  test("unloads an idle chat's contestant worktrees and still sends from its warm pair", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure idle unload fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS = "200"
    setStoreForTest(memory.store)
    const chat = await votedChatWithWarmPair(directory.path, memory)

    try {
      const { warm, winner } = await chat.voteAndWarm(await chat.send("Leave a winner and a warm pair behind."))

      // Nobody watches the chat, so once it has been idle for the threshold its worktrees unload.
      expect(await disposedWithin(chat.disposed, [...warm, winner], 10_000)).toEqual([true, true, true])

      const nextTurnID = await chat.send("Start from the unloaded pair.")
      await waitForTurn(memory.store, nextTurnID, "awaiting_vote")
      // Unloading drops only the instances, so the pair is still trusted and reused as it stands.
      expect((await memory.store.turn(nextTurnID))?.setupTimings?.warmPath).toBe("reused")
      const runs = await memory.store.runsForTurn(nextTurnID)
      const byPath = (left: string, right: string) => left.localeCompare(right)
      expect(runs.map((run) => run.worktree).toSorted(byPath)).toEqual(warm.toSorted(byPath))
    } finally {
      chat.stopObserving()
      delete process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS
      router.restore()
    }
  }, 60_000)

  test("keeps the chat the app streams loaded and unloads it once the stream closes", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure watched unload fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS = "200"
    setStoreForTest(memory.store)
    const chat = await votedChatWithWarmPair(directory.path, memory)

    try {
      const observed = await chat.observe()
      await observed.until((frame) => frame.kind === "snapshot")
      const { warm } = await chat.voteAndWarm(await chat.send("Leave a warm pair behind while watched."))

      expect(await disposedWithin(chat.disposed, warm, 1_500)).toEqual([false, false])

      await observed[Symbol.asyncDispose]()

      expect(await disposedWithin(chat.disposed, warm, 10_000)).toEqual([true, true])
    } finally {
      chat.stopObserving()
      delete process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS
      router.restore()
    }
  }, 60_000)

  test("reuses warm environments unchanged after a transcript-only single-agent turn", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure warm reuse fixture"`.cwd(directory.path).quiet()
    await writeFile(`${directory.path}/.git/info/exclude`, "\n.arena-warm-cache\n", { flag: "a" })
    await writeFile(`${directory.path}/.arena-warm-cache`, "warm seed\n")
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Warm reuse" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const first = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Prepare environments for an unchanged continuation." }),
        }),
      )
      const firstTurnID = first.turn?.id
      if (!firstTurnID) throw new Error("Arena did not return the first warm reuse turn")
      await waitForTurn(memory.store, firstTurnID, "awaiting_vote")
      const acknowledged = await json<PublicSnapshot>(
        await request(`/arena/turns/${firstTurnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      expect(acknowledged.turn?.state).toBe("applying")
      await waitForTurn(memory.store, firstTurnID, "complete")
      const completed = await waitForWarmPair(memory.store, firstTurnID)
      const warmA = completed?.warmPreparation?.worktrees.a
      const warmB = completed?.warmPreparation?.worktrees.b
      if (!warmA || !warmB) throw new Error("Arena did not prepare the warm reuse pair")

      const beforeNormal = await memory.store.chat(attached.chat.id)
      if (!beforeNormal) throw new Error("Arena did not retain the warm reuse chat")
      const beforeNormalHash = beforeNormal.canonicalTranscriptHash
      const normal = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "Handle this transcript-only normal turn without changing files." }],
        }),
      })
      expect(normal.status).toBe(200)
      await waitForCanonicalTranscriptChange(memory.store, attached.chat.id, beforeNormalHash)

      const second = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Reuse the prepared environments exactly." }),
        }),
      )
      const secondTurnID = second.turn?.id
      if (!secondTurnID) throw new Error("Arena did not return the second warm reuse turn")
      await waitForTurn(memory.store, secondTurnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(secondTurnID)
      expect(runs.map((run) => run.worktree).toSorted()).toEqual([warmA.directory, warmB.directory].toSorted())
      // Reused as prepared: neither side was synced again at the send.
      const secondTimings = (await memory.store.turn(secondTurnID))?.setupTimings
      expect(secondTimings?.warmPath).toBe("reused")
      expect([secondTimings?.sides?.a?.syncPath, secondTimings?.sides?.b?.syncPath]).toEqual(["reused", "reused"])

      await json<PublicSnapshot>(
        await request(`/arena/turns/${secondTurnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, secondTurnID, "complete")
    } finally {
      router.restore()
    }
  }, 45_000)

  test("keeps the last finished turn's tool output and clears older output for the next contestants only", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure pruning fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const cleared = "[Old tool result content cleared]"
    // Every turn's prompt names a marker. A fresh prompt runs `echo <marker>-$((40+2))`, whose output
    // differs from the command, so a request carries `<marker>-42` only as a tool result.
    let generation = 0
    const router = installOpenRouterStub({
      respond({ messages }) {
        generation++
        if (messages.at(-1)?.role === "tool")
          return contestantResponse("contestant", 0, undefined, false, undefined, `p${generation}`)
        const marker = JSON.stringify(messages.at(-1)?.content).match(/\b([TS]\d)\b/)?.[1]
        if (!marker) return undefined
        return contestantResponse("contestant", 0, "bash", false, `echo ${marker}-$((40+2))`, `p${generation}`)
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const sentToolResults = (request: (typeof router.contestantRequests)[number]) =>
      JSON.stringify((request.messages as Array<{ role?: string }> | undefined)?.filter((m) => m.role === "tool"))
    const firstPerModel = (requests: typeof router.contestantRequests) => [
      ...new Map(requests.toReversed().map((request) => [request.model, request])).values(),
    ]
    /** What each side's first request of a turn carries from the history it inherited. */
    const inherited = (requests: typeof router.contestantRequests) =>
      firstPerModel(requests).map((request) => {
        const sent = sentToolResults(request)
        return {
          cleared: sent.includes(cleared),
          kept: ["T1", "T2", "S1", "T3"].filter((marker) => sent.includes(`${marker}-42`)),
        }
      })

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Pruning" }) }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const battle = async (marker: string) => {
        const boundary = router.contestantRequests.length
        const admitted = await json<PublicSnapshot>(
          await request(`/arena/chats/${attached.chat.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: `Run turn ${marker}.` }),
          }),
        )
        const turnID = admitted.turn?.id
        if (!turnID) throw new Error(`Arena did not admit turn ${marker}`)
        await waitForTurn(memory.store, turnID, "awaiting_vote")
        const requests = router.contestantRequests.slice(boundary)
        await request(`/arena/turns/${turnID}/vote`, { method: "POST", headers, body: JSON.stringify({ vote: "a" }) })
        await waitForTurn(memory.store, turnID, "complete")
        await waitForWarmPair(memory.store, turnID)
        const sides = (await memory.store.turn(turnID))?.setupTimings?.sides
        return { requests, forkedAtWarmup: [sides?.a?.forkedAtWarmup, sides?.b?.forkedAtWarmup] }
      }

      // Mid-turn: a side's later requests carry its own tool output.
      const first = await battle("T1")
      expect(first.requests.some((request) => sentToolResults(request).includes("T1-42"))).toBe(true)
      expect(first.requests.every((request) => !sentToolResults(request).includes(cleared))).toBe(true)

      // Forked at warm-up, right after the vote. The last finished turn keeps its output.
      const second = await battle("T2")
      expect(second.forkedAtWarmup).toEqual([true, true])
      expect(inherited(second.requests)).toEqual([
        { cleared: false, kept: ["T1"] },
        { cleared: false, kept: ["T1"] },
      ])

      // A single-agent turn continues the canonical session, which keeps every output.
      const beforeNormal = (await memory.store.chat(attached.chat.id))?.canonicalTranscriptHash
      if (!beforeNormal) throw new Error("Arena did not record the canonical transcript")
      const normalBoundary = router.contestantRequests.length
      const normal = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "Run single-agent turn S1 without changing files." }],
        }),
      })
      expect(normal.status).toBe(200)
      await waitForCanonicalTranscriptChange(memory.store, attached.chat.id, beforeNormal)
      const normalRequests = router.contestantRequests.slice(normalBoundary)
      expect(normalRequests.length).toBeGreaterThan(0)
      expect(sentToolResults(normalRequests[0]!)).not.toContain(cleared)
      expect(["T1-42", "T2-42"].every((output) => sentToolResults(normalRequests[0]!).includes(output))).toBe(true)

      // The single-agent turn is now the last finished one. It changed the transcript the warm pair
      // was forked from, so this send forks both sides itself.
      const third = await battle("T3")
      expect(third.forkedAtWarmup).toEqual([false, false])
      expect(inherited(third.requests)).toEqual([
        { cleared: true, kept: ["S1"] },
        { cleared: true, kept: ["S1"] },
      ])

      // A battle after it starts at its grafted prompt, though the single-agent prompt came later.
      // Warm-up forked after the vote, and the send reads the same boundary, so it reuses both forks.
      const fourth = await battle("T4")
      expect(fourth.forkedAtWarmup).toEqual([true, true])
      expect(inherited(fourth.requests)).toEqual([
        { cleared: true, kept: ["T3"] },
        { cleared: true, kept: ["T3"] },
      ])

      // What the chat's history shows comes from the canonical session, still whole.
      const canonical = await json<SessionV1.WithParts[]>(await request(`/session/${source.id}/message`, { headers }))
      const outputs = canonical.flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "tool" && part.state.status === "completed" ? [part.state] : [],
        ),
      )
      for (const marker of ["T1", "T2", "S1", "T3", "T4"]) {
        expect(outputs.some((state) => state.output.includes(`${marker}-42`))).toBe(true)
      }
      expect(outputs.every((state) => !state.time.compacted)).toBe(true)
    } finally {
      router.restore()
    }
  }, 180_000)

  test("waits for the retained winner only while it still serves a port", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure retained release fixture"`.cwd(directory.path).quiet()
    await using arenaDirectory = await tmpdir()
    const store = await connectLocalStore({ directory: arenaDirectory.path })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const battle = async (chatID: string, prompt: string) => {
      const started = await json<PublicSnapshot>(
        await request(`/arena/chats/${chatID}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt }) }),
      )
      const turnID = started.turn?.id
      if (!turnID) throw new Error(`Arena did not start: ${prompt}`)
      await waitForTurn(store, turnID, "awaiting_vote")
      return turnID
    }
    const win = async (turnID: string) => {
      await request(`/arena/turns/${turnID}/vote`, { method: "POST", headers, body: JSON.stringify({ vote: "a" }) })
      await waitForTurn(store, turnID, "complete")
      const retained = (await store.chat((await store.turn(turnID))!.chatID))?.retainedWinner
      if (!retained) throw new Error("Arena did not retain the winner")
      const run = await store.run(retained.runID)
      if (!run?.portAliases) throw new Error("Retained winner has no port bank")
      return run
    }

    try {
      const source = await json<{ id: string }>(
        await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Retained release" }) }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const chatID = attached.chat.id

      // A preview the winner left listening is gone before either contestant is prompted.
      const serving = await win(await battle(chatID, "Leave a preview behind."))
      const listener = createServer()
      await new Promise<void>((resolve) => listener.listen(serving.portAliases!.PASEO_PORT, "127.0.0.1", resolve))
      let waitedTurnID: string
      try {
        waitedTurnID = await battle(chatID, "Continue while the preview listens.")
      } finally {
        await new Promise((resolve) => listener.close(resolve))
      }
      const waited = await store.turn(waitedTurnID)
      const removedWhileServing = (await store.run(serving._id))?.worktreeRemovedAt
      if (!removedWhileServing || !waited?.transitionTimestamps.worktrees_ready) {
        throw new Error("The serving winner was not released during the send")
      }
      expect(removedWhileServing.getTime()).toBeLessThanOrEqual(waited.transitionTimestamps.worktrees_ready.getTime())

      // With nothing listening, the release still completes and still records the transition.
      const idle = await win(waitedTurnID)
      const releasedTurnID = await battle(chatID, "Continue with no preview left.")
      const deadline = Date.now() + 15_000
      while (!(await store.run(idle._id))?.worktreeRemovedAt) {
        if (Date.now() > deadline) throw new Error("The idle winner was never released")
        await Bun.sleep(50)
      }
      expect((await store.chat(chatID))?.retainedWinner?.runID).not.toBe(idle._id)
      expect((await store.turn(releasedTurnID))?.transitionEvent?.previousWinningRunID).toBe(idle._id)
    } finally {
      router.restore()
      await store.close()
    }
  }, 90_000)

  test.each(["manifest", "ready"] as const)(
    "reuses a warm pair when submission overlaps %s publication",
    async (gate) => {
      await using directory = await tmpdir({
        git: true,
        config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
      })
      await $`git add opencode.json`.cwd(directory.path).quiet()
      await $`git commit -m "test: configure warm handoff race fixture"`.cwd(directory.path).quiet()
      await writeFile(`${directory.path}/.git/info/exclude`, "\n.arena-warm-cache\n", { flag: "a" })
      await writeFile(`${directory.path}/.arena-warm-cache`, "warm seed\n")
      const memory = memoryStore()
      const router = installOpenRouterStub()
      process.env.OPENCODE_ARENA = "1"
      process.env.OPENROUTER_API_KEY = "test-openrouter-key"
      setStoreForTest(memory.store)
      setArenaCredentials({
        mode: "hosted",
        researchPartition: "test-research-partition",
        researchAccountID: "test-account",
        token: "test-session",
        controlPlaneUrl: "https://control.test",
        controlTokenHash: hashArenaControlToken(arenaControlToken),
      })
      let observingAdmission = true
      const waitForAdmissionQueue = async (chatID: string) => {
        const deadline = Date.now() + 15_000
        while (observingAdmission && Date.now() < deadline) {
          const log = await fs.readFile(`${Global.Path.log}/opencode.log`, "utf8").catch(() => "")
          if (
            log.split("\n").some((line) => line.includes("Arena turn waiting for preparation") && line.includes(chatID))
          )
            return
          await Bun.sleep(10)
        }
        if (observingAdmission) throw new Error("Admission neither queued nor passed its warm-reuse decision")
      }
      let foregroundManifestObserved!: () => void
      const foregroundManifest = new Promise<void>((resolve) => {
        foregroundManifestObserved = resolve
      })
      let releaseWarmReady!: () => void
      const warmReadyRelease = new Promise<void>((resolve) => {
        releaseWarmReady = resolve
      })

      try {
        const headers = {
          "content-type": "application/json",
          "x-opencode-directory": directory.path,
        }
        const source = await json<{ id: string }>(
          await request("/session", {
            method: "POST",
            headers,
            body: JSON.stringify({ title: "Warm handoff race" }),
          }),
        )
        const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))

        // The memory harness stores live document objects. Clone every chat read so the test has
        // database snapshot semantics instead of observing later in-place mutations.
        const originalUpdateTurn = memory.store.updateTurn.bind(memory.store)
        const originalChat = memory.store.chat.bind(memory.store)
        memory.store.chat = async (chatID) => {
          const current = await originalChat(chatID)
          return current ? structuredClone(current) : current
        }
        let secondRequestStarted = false
        const originalStoreArtifact = memory.store.storeArtifact.bind(memory.store)
        let manifestObserved!: () => void
        const manifestReady = new Promise<void>((resolve) => {
          manifestObserved = resolve
        })
        memory.store.storeArtifact = async (input) => {
          if (gate === "manifest" && input._id.includes("|warm-")) {
            manifestObserved()
            await warmReadyRelease
          }
          if (
            gate === "manifest" &&
            secondRequestStarted &&
            input._id.endsWith("|copy-manifest") &&
            !input._id.includes("|warm-")
          ) {
            // The previous implementation can pass its warm-reuse decision before
            // warming owns the repository lock. Hold it here until the pair is ready.
            foregroundManifestObserved()
            await warmReadyObservedPromise
          }
          return originalStoreArtifact(input)
        }
        memory.store.updateTurn = async (turnID, patch) => {
          if (patch.warmPreparation?.state === "ready" && !warmReadyPatch) {
            warmReadyPatch = structuredClone(patch.warmPreparation)
            const a = warmReadyPatch.worktrees.a
            const b = warmReadyPatch.worktrees.b
            if (!a || !b) throw new Error("Warm pair is incomplete")
            warmReadyObserved()
            if (gate === "ready") await warmReadyRelease
          }
          return originalUpdateTurn(turnID, patch)
        }

        let warmReadyPatch: NonNullable<Parameters<Store["updateTurn"]>[1]["warmPreparation"]> | undefined
        let warmReadyObserved!: () => void
        const warmReadyObservedPromise = new Promise<void>((resolve) => {
          warmReadyObserved = resolve
        })

        const first = await json<PublicSnapshot>(
          await request(`/arena/chats/${attached.chat.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Prepare a pair for the handoff race." }),
          }),
        )
        const firstTurnID = first.turn?.id
        if (!firstTurnID) throw new Error("Arena did not return the first warm handoff turn")
        await waitForTurn(memory.store, firstTurnID, "awaiting_vote", 45_000)
        await json<PublicSnapshot>(
          await request(`/arena/turns/${firstTurnID}/vote`, {
            method: "POST",
            headers,
            body: JSON.stringify({ vote: "a" }),
          }),
        )
        await waitForTurn(memory.store, firstTurnID, "complete")
        await (gate === "manifest" ? manifestReady : warmReadyObservedPromise)
        // Begin the next request while warming is held at this published boundary.
        // Admission must claim the pair after the warmer releases the gate.
        secondRequestStarted = true
        const secondResponse = request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Continue while the warm pair finishes." }),
        })
        if (gate === "manifest") await Promise.race([waitForAdmissionQueue(attached.chat.id), foregroundManifest])
        releaseWarmReady()
        await Promise.race([warmReadyObservedPromise, secondResponse])
        if (!warmReadyPatch) throw new Error("Arena did not expose the warm handoff publication")
        const warm = warmReadyPatch
        const warmA = warm.worktrees.a
        const warmB = warm.worktrees.b
        if (!warmA || !warmB) throw new Error("Arena did not prepare the warm handoff pair")
        const warmManifest = await memory.artifacts.findOne({ _id: warmA.copyManifestID })
        if (!warmManifest) throw new Error("Arena did not persist the warm copy manifest")

        const second = await json<PublicSnapshot>(await secondResponse)
        const secondTurnID = second.turn?.id
        if (!secondTurnID) throw new Error("Arena did not return the raced warm handoff turn")
        await waitForTurn(memory.store, secondTurnID, "awaiting_vote", 45_000)
        const runs = await memory.store.runsForTurn(secondTurnID)
        expect(runs.map((run) => run.worktree).toSorted()).toEqual([warmA.directory, warmB.directory].toSorted())
        // Claimed as published, not synced again at the send.
        expect((await memory.store.turn(secondTurnID))?.setupTimings?.warmPath).toBe("reused")

        const admitted = await memory.store.turn(secondTurnID)
        expect(admitted?.warmPreparation?.generation).toBe(warm.generation)
        const admittedManifest = admitted?.copySnapshot?.manifestID
          ? await memory.artifacts.findOne({ _id: admitted.copySnapshot.manifestID })
          : undefined
        expect(admittedManifest?.createdAt).toEqual(warmManifest.createdAt)
      } finally {
        observingAdmission = false
        releaseWarmReady()
        router.restore()
      }
    },
    90_000,
  )

  test("refreshes warm environments after a file changes deep inside an ignored tree", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure deep ignored edit fixture"`.cwd(directory.path).quiet()
    // An ignored directory, so the manifest records one root whose own inode, size and
    // mtime say nothing about the file nested inside it.
    await writeFile(`${directory.path}/.git/info/exclude`, "\ndeps\n", { flag: "a" })
    await $`mkdir -p ${directory.path}/deps/pkg`.quiet()
    await writeFile(`${directory.path}/deps/pkg/index.js`, "before\n")
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Deep ignored edit" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const first = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Prepare environments to be invalidated." }),
        }),
      )
      const firstTurnID = first.turn?.id
      if (!firstTurnID) throw new Error("Arena did not return the first turn")
      await waitForTurn(memory.store, firstTurnID, "awaiting_vote")
      await request(`/arena/turns/${firstTurnID}/vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vote: "a" }),
      })
      await waitForTurn(memory.store, firstTurnID, "complete")
      const completed = await waitForWarmPair(memory.store, firstTurnID)
      const warmA = completed?.warmPreparation?.worktrees.a
      if (!warmA) throw new Error("Arena did not prepare the warm pair")
      expect(await Bun.file(`${warmA.directory}/deps/pkg/index.js`).text()).toBe("before\n")

      await writeFile(`${directory.path}/deps/pkg/index.js`, "after\n")
      // The filesystem reports asynchronously, and the assertion below is about what the
      // send sees, which is only meaningful once the report has landed.
      await Bun.sleep(1_500)

      const second = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Both contestants must see the edited dependency." }),
        }),
      )
      const secondTurnID = second.turn?.id
      if (!secondTurnID) throw new Error("Arena did not return the second turn")
      await waitForTurn(memory.store, secondTurnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(secondTurnID)
      expect(runs).toHaveLength(2)
      for (const run of runs) {
        expect(await Bun.file(`${run.worktree}/deps/pkg/index.js`).text()).toBe("after\n")
      }
    } finally {
      router.restore()
    }
  }, 60_000)

  test("rejects a battle before mutation when the control plane cannot assign contestants", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena preflight fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({
      assignmentError: "Arena contestant pool is unavailable",
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena access preflight" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const worktreesBefore = await $`git worktree list --porcelain`.cwd(directory.path).quiet().text()

      const response = await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "This battle must not be admitted." }),
      })
      const body = (await response.json()) as { readonly data?: { readonly message?: string } }

      expect(response.status).toBe(400)
      expect(body.data?.message).toContain("contestant pool is unavailable")
      expect(router.contestantRequests).toHaveLength(0)
      expect(memory.turns.values).toHaveLength(0)
      expect(memory.runs.values).toHaveLength(0)
      expect(memory.chats.values[0]).toMatchObject({ status: "ready", turnCount: 0 })
      expect(memory.chats.values[0]).not.toHaveProperty("activeTurnID")
      expect(await $`git worktree list --porcelain`.cwd(directory.path).quiet().text()).toBe(worktreesBefore)
      expect(await $`git for-each-ref refs/battles`.cwd(directory.path).quiet().text()).toBe("")
    } finally {
      router.restore()
    }
  })

  test("rotates single-agent contestants per completed pass and records votes separately", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure single-agent rating fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const resolvedTokens: Array<string | null | undefined> = []
    const router = installOpenRouterStub({
      delayedOrdinal: 2,
      delayMs: 500,
      afterResolve: ({ token }) => {
        resolvedTokens.push(token)
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    try {
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Arena single-agent rating",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const beforePass = await json<PublicSnapshot>(
        await request(`/arena/sessions/${source.id}?userID=user-1`, { headers }),
      )
      expect(beforePass.singleAgent).toBeUndefined()

      const firstMessageID = MessageID.ascending()
      const firstPass = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          model: { providerID: "arena", modelID: "medium" },
          messageID: firstMessageID,
          parts: [{ type: "text", text: "Handle this first pass without a battle." }],
        }),
      })
      expect(firstPass.status).toBe(200)
      const firstMessages = await json<
        Array<{ readonly info?: { readonly id?: string; readonly model?: { readonly variant?: string } } }>
      >(await request(`/session/${source.id}/message`, { headers }))
      expect(firstMessages.find((message) => message.info?.id === firstMessageID)?.info?.model?.variant).toBe("xhigh")

      const hidden = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(hidden.singleAgent).toMatchObject({
        modelSize: "medium",
        ratingRequired: false,
        revealed: true,
        identity: { name: "GPT Luna 5.6 Xhigh" },
      })
      const firstRating = await memory.store.latestSingleAgentRating(source.id)
      if (!firstRating) throw new Error("Arena did not persist the first single-agent pass")
      expect(firstRating).toMatchObject({ messageID: firstMessageID, modelSize: "medium", precedingTurnCount: 0 })
      expect(firstRating.completedAt).toBeInstanceOf(Date)
      expect(firstRating.resultTree).toBe(
        (await $`git rev-parse HEAD^{tree}`.cwd(directory.path).quiet().text()).trim(),
      )
      // A rating is keyed by session, so it takes its owner from the chat.
      expect(firstRating.userId).toBe("user-1")

      const revealed = await json<PublicSnapshot>(
        await request(`/arena/sessions/${source.id}/single-agent-vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ratingID: firstRating._id,
            vote: "up",
            participantID: "cid_single-agent-voter",
            token: "opaque-token",
          }),
        }),
      )
      expect(revealed.singleAgent).toMatchObject({ id: firstRating._id, revealed: true, vote: "up" })
      expect(resolvedTokens).toEqual(["opaque-token"])
      expect(revealed.singleAgent?.identity).toEqual({ name: "GPT Luna 5.6 Xhigh" })

      const secondRequestBoundary = router.contestantRequests.length
      const secondMessageID = MessageID.ascending()
      const secondPass = request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          model: { providerID: "arena", modelID: "contestant" },
          messageID: secondMessageID,
          parts: [{ type: "text", text: "Handle this second pass without a battle." }],
        }),
      })
      while (router.contestantRequests.length === secondRequestBoundary) await Bun.sleep(5)

      const running = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(running.singleAgent).toMatchObject({
        modelSize: "frontier",
        ratingRequired: true,
        completed: false,
        revealed: false,
      })
      const messages = await json<
        Array<{
          readonly info?: {
            readonly id?: string
            readonly role?: string
            readonly model?: { readonly variant?: string }
          }
        }>
      >(await request(`/session/${source.id}/message`, { headers }))
      expect(messages.find((message) => message.info?.id === secondMessageID)?.info?.model?.variant).toBe("high")
      const secondRating = await memory.store.latestSingleAgentRating(source.id)
      if (!secondRating) throw new Error("Arena did not persist the second single-agent pass")
      expect(secondRating.messageID).toBe(secondMessageID)
      expect(secondRating.assignment.assignmentID).not.toBe(firstRating.assignment.assignmentID)
      expect(secondRating.completedAt).toBeUndefined()

      const earlyVote = await request(`/arena/sessions/${source.id}/single-agent-vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ratingID: secondRating._id, vote: "up" }),
      })
      expect(earlyVote.status).toBe(400)

      const blockedMedium = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          model: { providerID: "arena", modelID: "medium" },
          messageID: MessageID.ascending(),
          parts: [{ type: "text", text: "This prompt must wait for the frontier rating." }],
        }),
      })
      expect(blockedMedium.status).toBe(400)

      expect((await secondPass).status).toBe(200)
      const secondHidden = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(secondHidden.singleAgent).toMatchObject({
        id: secondRating._id,
        modelSize: "frontier",
        ratingRequired: true,
        completed: true,
        stopped: false,
        revealed: false,
      })
      expect(secondHidden.singleAgent?.id).not.toBe(firstRating._id)
      expect(memory.singleAgentRatings.values).toHaveLength(2)
      expect(memory.singleAgentRatings.values[0]).toMatchObject({
        vote: "up",
        voteParticipantID: "cid_single-agent-voter",
      })
      expect(memory.singleAgentRatings.values[1]?.vote).toBeUndefined()
      expect(memory.turns.values).toHaveLength(0)

      const staleVote = await request(`/arena/sessions/${source.id}/single-agent-vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ratingID: firstRating._id, vote: "up" }),
      })
      expect(staleVote.status).toBe(200)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("asks the drawn model for no title, because the daemon names Arena chats itself", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure untitled single-agent fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    try {
      const source = await json<{ id: string; title: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ permission: [{ permission: "*", pattern: "*", action: "allow" }] }),
        }),
      )
      const pass = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          parts: [{ type: "text", text: "Handle this first pass without a battle." }],
        }),
      })
      expect(pass.status).toBe(200)
      expect(router.contestantRequests.length).toBeGreaterThan(0)
      expect(JSON.stringify(router.contestantRequests)).not.toContain("Generate a title for this conversation")
      const session = await json<{ title: string }>(await request(`/session/${source.id}`, { headers }))
      expect(session.title).toBe(source.title)
    } finally {
      router.restore()
    }
  })

  test("answers contestant questions with the controls while they settle", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena question fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ questionOrdinals: [1, 2] })
    const previousBuildSHA = process.env.OPENCODE_ARENA_BUILD_SHA
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENCODE_ARENA_BUILD_SHA = "0123456789abcdef0123456789abcdef01234567"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Arena question response hydration",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Ask before continuing." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted question turn")
      const pending = await waitForQuestions(request, headers, turnID, 2)
      await using streamed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
      const initial = await streamed.until((frame) => frame.kind === "snapshot")
      if (initial.kind !== "snapshot") throw new Error("Missing interaction snapshot")
      expect(initial.snapshot.runs.flatMap((run) => run.questions ?? [])).toHaveLength(2)
      const [first, second] = pending.runs.toSorted((left, right) => left.side.localeCompare(right.side))
      const firstRequestID = first?.questions?.[0]?.id
      const secondRequestID = second?.questions?.[0]?.id
      if (!first || !second || typeof firstRequestID !== "string" || typeof secondRequestID !== "string") {
        throw new Error("Arena did not expose both pending question request IDs")
      }

      const replied = await json<PublicSnapshot>(
        await request(
          `/arena/runs/${encodeURIComponent(first.id)}/questions/${encodeURIComponent(firstRequestID)}/reply`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ answers: [["Proceed"]] }),
          },
        ),
      )
      const repliedFirst = replied.runs.find((run) => run.id === first.id)
      const stillPending = replied.runs.find((run) => run.id === second.id)
      expect(repliedFirst?.questions).toEqual([])
      // The answer clears the card; the resubscribe after it brings the threads.
      expect(replied.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
      expect(stillPending?.questions?.map((question) => question.id)).toEqual([secondRequestID])

      const rejected = await json<PublicSnapshot>(
        await request(
          `/arena/runs/${encodeURIComponent(second.id)}/questions/${encodeURIComponent(secondRequestID)}/reject`,
          { method: "POST", headers },
        ),
      )
      const rejectedSecond = rejected.runs.find((run) => run.id === second.id)
      expect(rejectedSecond?.questions).toEqual([])
      expect(rejected.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
      await streamed.until(
        (frame) =>
          frame.kind === "changes" &&
          frame.changes.some(
            (change) => change.kind === "state" && change.snapshot.runs.every((run) => !run.questions?.length),
          ),
      )
      expect(streamed.frames.filter((frame) => frame.kind === "snapshot")).toHaveLength(1)
    } finally {
      if (previousBuildSHA) process.env.OPENCODE_ARENA_BUILD_SHA = previousBuildSHA
      else delete process.env.OPENCODE_ARENA_BUILD_SHA
      router.restore()
    }
  }, 30_000)

  test("Stop ends a battle whose contestants wait on questions and withdraws the questions", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena question stop fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ respond: askAfterShell([1, 2]) })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Arena question stop",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Ask before continuing." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted question turn")
      await waitForQuestions(request, headers, turnID, 2)

      await json<PublicSnapshot>(await request(`/arena/turns/${turnID}/stop`, { method: "POST", headers }))
      await waitForTurn(memory.store, turnID, "awaiting_stop_resolution", 10_000)
      const stopped = await waitForQuestions(request, headers, turnID, 0)
      expect(stopped.runs.map((run) => run.runState)).toEqual(["stopped", "stopped"])
    } finally {
      router.restore()
    }
  }, 30_000)

  test("Stop ends a battle whose contestants wait on permission asks and withdraws the asks", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    // The build agent asks before reading `*.env.*`.
    await writeFile(`${directory.path}/.env.local`, "LOCAL_ENV_READ=1\n")
    await $`git add opencode.json .env.local`.cwd(directory.path).quiet()
    await $`git commit -m "test: add a local env file"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ contestantReads: { 1: [".env.local"], 2: [".env.local"] } })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Arena ask stop" }) }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Check the local settings." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the ask battle")
      const permissionsOf = (snapshot: PublicSnapshot) => snapshot.runs.flatMap((run) => run.permissions ?? [])
      const deadline = Date.now() + 20_000
      let asked = 0
      while (asked < 2 && Date.now() < deadline) {
        asked = permissionsOf(await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))).length
        if (asked < 2) await Bun.sleep(20)
      }
      expect(asked).toBe(2)

      await json<PublicSnapshot>(await request(`/arena/turns/${turnID}/stop`, { method: "POST", headers }))
      await waitForTurn(memory.store, turnID, "awaiting_stop_resolution", 10_000)
      const stopped = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(permissionsOf(stopped)).toEqual([])
      expect(stopped.runs.map((run) => run.runState)).toEqual(["stopped", "stopped"])
    } finally {
      router.restore()
    }
  }, 30_000)

  test("an early pick resolves a battle whose other contestant waits on a question", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena question early pick fixture"`.cwd(directory.path).quiet()
    const store = await openLocalFixture()
    const router = installOpenRouterStub({ respond: askAfterShell([1]) })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Ask before continuing." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted question turn")
      const pending = await waitForQuestions(request, headers, turnID, 1)
      const asking = pending.runs.find((run) => run.questions?.length)
      if (!asking) throw new Error("Arena did not expose the pending question")
      const winner = asking.side === "a" ? "b" : "a"
      await waitForSelectableRun(store, turnID, winner)

      const picked = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: winner, context: { revision: 0, early: true } }),
        }),
      )
      expect(picked.turn?.selectedEarly).toBe(true)
      const completed = await waitForTurn(store, turnID, "complete", 10_000)
      expect(completed.appliedSide).toBe(winner)
      const loser = (await store.runsForTurn(turnID)).find((run) => run.side === asking.side)
      expect(loser?.runState).toBe("stopped")
      expect(router.calls.size).toBe(2)
    } finally {
      router.restore()
    }
  }, 30_000)

  // A Rust crate and the build cargo leaves in an unignored `target/`, tagged as a cache.
  const rustBuild =
    "mkdir -p src target/debug && printf 'fn main() {}\\n' > src/main.rs && " +
    "printf 'Signature: 8a477f597d28d172789f06886806bc55\\n' > target/CACHEDIR.TAG && " +
    "printf 'build' > target/debug/game.exe"

  /** A checkout whose excludes leave `target/` visible, as the machine's global excludes may not. */
  const cacheFixture = async (message: string) => {
    const directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    const excludes = path.join(directory.path, ".git", "test-excludes")
    await writeFile(excludes, "")
    await $`git config core.excludesFile ${excludes}`.cwd(directory.path).quiet()
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m ${message}`.cwd(directory.path).quiet()
    return directory
  }

  test("an early pick saves the loser without the build cache its tool tagged", async () => {
    await using directory = await cacheFixture("test: configure early pick cache fixture")
    const store = await openLocalFixture()
    // The first contestant builds and then waits on a question; the second writes one file and ends.
    const router = installOpenRouterStub({
      respond: askAfterShell([1], (ordinal) => (ordinal === 1 ? rustBuild : "printf 'winner\\n' > winner.txt")),
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Build the game." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted cache turn")
      const pending = await waitForQuestions(request, headers, turnID, 1)
      const asking = pending.runs.find((run) => run.questions?.length)
      if (!asking) throw new Error("Arena did not expose the pending question")
      const winner = asking.side === "a" ? "b" : "a"
      await waitForSelectableRun(store, turnID, winner)

      const pick = (vote: string) =>
        request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote, context: { revision: 0, early: true } }),
        })
      expect((await pick(winner)).status).toBe(200)
      // A second window still showing the running battle picks the other side. The turn already
      // holds its pick, so it answers with that pick and changes nothing: the side whose cache was
      // left out is never the one applied.
      const stale = await json<PublicSnapshot>(await pick(asking.side))
      expect(stale.turn?.selectedEarly).toBe(true)
      const completed = await waitForTurn(store, turnID, "complete", 20_000)
      expect(completed.appliedSide).toBe(winner)

      const loser = (await store.runsForTurn(turnID)).find((run) => run.side === asking.side)
      if (!loser?.finalCommit) throw new Error("Arena did not save the early pick's loser")
      const saved = (await $`git ls-tree -r --name-only ${loser.finalCommit}`.cwd(directory.path).quiet().text())
        .trim()
        .split("\n")
      expect(saved).toContain("src/main.rs")
      expect(saved.filter((file) => file.startsWith("target/"))).toEqual([])
      expect((await fs.readFile(path.join(directory.path, "winner.txt"), "utf8")).trimEnd()).toBe("winner")
    } finally {
      router.restore()
    }
  }, 60_000)

  test("a vote applies the winner's build cache its tool tagged, with its source", async () => {
    await using directory = await cacheFixture("test: configure vote cache fixture")
    const store = await openLocalFixture()
    const router = installOpenRouterStub({ respond: askAfterShell([], () => rustBuild) })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Build the game." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted cache turn")
      await waitForTurn(store, turnID, "awaiting_vote", 20_000)

      const voted = await request(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vote: "a" }),
      })
      expect(voted.status).toBe(200)
      await waitForTurn(store, turnID, "complete", 20_000)

      // Git for Windows may check text out with CRLF.
      expect((await fs.readFile(path.join(directory.path, "src/main.rs"), "utf8")).trimEnd()).toBe("fn main() {}")
      expect(await fs.readFile(path.join(directory.path, "target/debug/game.exe"), "utf8")).toBe("build")
    } finally {
      router.restore()
    }
  }, 60_000)

  test("resumes both contestants after completed results and returns to voting", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure completed reply fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Completed Arena replies",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await (async () => {
        await using initial = await observeArenaStream(
          await request(`/arena/sessions/${source.id}/stream`, { headers }),
        )
        const frame = await initial.until((frame) => frame.kind === "snapshot")
        if (frame.kind !== "snapshot") throw new Error("Missing new chat snapshot")
        expect(frame.snapshot.chat.status).toBe("ready")
        expect(frame.snapshot.runs).toEqual([])
        return frame.snapshot
      })()
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create two results, then wait for feedback." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted reply turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      await waitForComparison(memory.store, turnID)
      await using streamed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
      const firstFrame = await streamed.until((frame) => frame.kind === "snapshot")
      expect(firstFrame.kind).toBe("snapshot")
      if (firstFrame.kind !== "snapshot") throw new Error("Missing initial snapshot")
      expect(firstFrame.snapshot.turn?.state).toBe("awaiting_vote")
      expect(firstFrame.snapshot.runs.every((run) => run.messages?.length)).toBe(true)
      expect(firstFrame.snapshot.events).toEqual([])
      const initialRequestCount = router.contestantRequests.length
      const initialRuns = await memory.store.runsForTurn(turnID)
      const promptBoundaries = new Map(initialRuns.map((run) => [run.side, run.promptMessageID]))
      const initialResults = new Map(
        initialRuns.map((run) => [run.side, { finalCommit: run.finalCommit, permanentRef: run.permanentRef }]),
      )
      const archiveHashes = new Map(
        await Promise.all(
          initialRuns.map(
            async (run) =>
              [
                run.side,
                (await memory.sessionArchives.findOne({ _id: run.transcriptArchiveID }))?.contentHash,
              ] as const,
          ),
        ),
      )
      await Promise.all(
        initialRuns.map((run) => writeFile(`${run.worktree}/continued-result.txt`, `continued ${run.side}\n`, "utf8")),
      )

      const resumed = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Apply this follow-up to both completed results.", target: "both" }),
        }),
      )
      expect(resumed.turn?.state).toBe("running")
      expect((await memory.store.runsForTurn(turnID)).map((run) => run.runState)).toEqual(["pending", "pending"])

      const continuedTurn = await waitForTurn(memory.store, turnID, "awaiting_vote")
      expect(continuedTurn.finalizedSides?.toSorted()).toEqual(["a", "b"])
      await waitForComparison(memory.store, turnID)
      const continuedRuns = await memory.store.runsForTurn(turnID)
      expect(router.contestantRequests).toHaveLength(initialRequestCount + 2)
      expect(continuedRuns.every((run) => run.runState === "complete" && run.selectable)).toBe(true)
      expect(continuedRuns.every((run) => run.promptMessageID === promptBoundaries.get(run.side))).toBe(true)
      for (const run of continuedRuns) {
        const initial = initialResults.get(run.side)
        expect(run.permanentRef).toBe(initial?.permanentRef)
        expect(run.finalCommit).not.toBe(initial?.finalCommit)
        if (!run.permanentRef || !run.finalCommit) throw new Error("Continued run did not retain a final ref")
        expect((await $`git rev-parse ${run.permanentRef}`.cwd(directory.path).quiet().text()).trim()).toBe(
          run.finalCommit,
        )
        const archive = await memory.sessionArchives.findOne({ _id: run.transcriptArchiveID })
        expect(archive?.contentHash).not.toBe(archiveHashes.get(run.side))
      }
      await streamed.until(
        (frame) =>
          frame.kind === "changes" &&
          frame.changes.some((change) => change.kind === "state" && change.snapshot.turn?.state === "awaiting_vote"),
      )
      expect(streamed.frames.filter((frame) => frame.kind === "snapshot")).toHaveLength(1)
      expect(
        streamed.frames.some(
          (frame) =>
            frame.kind === "changes" &&
            frame.changes.some((change) => change.kind === "text" || change.kind === "part"),
        ),
      ).toBe(true)
      expect(memory.comparisons.values).toHaveLength(1)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("archives an unresolved chat and removes both contestant worktrees", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena archive fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Archived Arena chat",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create results that will be discarded by workspace archive." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted archive turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const before = await memory.store.runsForTurn(turnID)
      expect(await Promise.all(before.map((run) => exists(run.worktree)))).toEqual([true, true])

      const archived = await json<PublicSnapshot | null>(
        await request(`/arena/sessions/${source.id}/archive`, { method: "POST", headers }),
      )
      expect(archived?.chat.status).toBe("archived")
      expect(archived?.turn?.state).toBe("discarded")
      expect(archived?.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      // Both sides answered before the archive, so the discard names them as it always has.
      expect(archived?.turn?.revealed).toBe(true)
      expect(archived?.turn?.identities?.a.name).toBeDefined()
      expect(archived?.turn?.identities?.b.name).toBeDefined()
      const after = await memory.store.runsForTurn(turnID)
      expect(after.every((run) => !!run.worktreeRemovedAt && run.retention === "none")).toBe(true)
      expect(await Promise.all(before.map((run) => exists(run.worktree)))).toEqual([false, false])
    } finally {
      router.restore()
    }
  }, 30_000)

  test("unarchives a voted chat so it battles and takes a single-agent turn again", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena unarchive fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", { method: "POST", headers, body: JSON.stringify({ title: "Unarchived chat" }) }),
      )
      const chatID = (await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))).chat.id
      const send = (prompt: string) =>
        request(`/arena/chats/${chatID}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt }) })
      const battle = async (prompt: string) => {
        const turnID = (await json<PublicSnapshot>(await send(prompt))).turn?.id
        if (!turnID) throw new Error("Arena did not return the turn")
        await waitForTurn(memory.store, turnID, "awaiting_vote")
        await json<PublicSnapshot>(
          await request(`/arena/turns/${turnID}/vote`, {
            method: "POST",
            headers,
            body: JSON.stringify({ vote: "a" }),
          }),
        )
        await waitForTurn(memory.store, turnID, "complete")
        await waitForWarmPair(memory.store, turnID)
        return turnID
      }
      const archive = async () =>
        json<PublicSnapshot | null>(await request(`/arena/sessions/${source.id}/archive`, { method: "POST", headers }))
      const unarchive = async () =>
        json<PublicSnapshot | null>(
          await request(`/arena/sessions/${source.id}/unarchive`, { method: "POST", headers }),
        )

      const first = await battle("Leave a winner and a warm pair behind.")
      expect((await archive())?.chat.status).toBe("archived")
      expect((await memory.store.turn(first))?.warmPreparation).toMatchObject({
        state: "failed",
        error: "Arena workspace archived",
      })
      expect((await send("Refused while archived.")).ok).toBe(false)

      expect((await unarchive())?.chat.status).toBe("ready")
      // The app reads a failed record as a failed next battle; the worktrees it names are gone.
      expect((await memory.store.turn(first))?.warmPreparation).toBeUndefined()
      expect((await unarchive())?.chat.status).toBe("ready")

      const beforeNormal = await memory.store.chat(chatID)
      if (!beforeNormal) throw new Error("Arena did not retain the unarchived chat")
      const beforeNormalHash = beforeNormal.canonicalTranscriptHash
      const normal = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "Take a single-agent turn in the unarchived chat." }],
        }),
      })
      expect(normal.status).toBe(200)
      await waitForCanonicalTranscriptChange(memory.store, chatID, beforeNormalHash)

      // Archive took every worktree, so the next battle builds its pair from nothing.
      const second = await battle("Battle again in the unarchived chat.")
      expect((await memory.store.turn(second))?.setupTimings?.warmPath).toBe("cold")

      expect((await archive())?.chat.status).toBe("archived")
      expect((await unarchive())?.chat.status).toBe("ready")
      expect(
        await json<PublicSnapshot | null>(
          await request("/arena/sessions/ses_unknown/unarchive", { method: "POST", headers }),
        ),
      ).toBeNull()
    } finally {
      router.restore()
    }
  }, 90_000)

  test("resumes a finished contestant while the other contestant is still working", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure mixed reply fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 1_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Mixed Arena reply",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Finish one result before the other." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted mixed reply turn")

      const mixedRuns = await waitForMixedRunTerminals(memory.store, turnID)
      const finished = mixedRuns.find((run) => run.runState === "complete")
      if (!finished?.transcriptArchiveID) throw new Error("Finished run did not retain its transcript archive")
      const firstArchive = await memory.sessionArchives.findOne({ _id: finished.transcriptArchiveID })
      const finishedModel = router.modelForAssignment(finished.assignment.assignmentID)
      if (!finishedModel) throw new Error("Finished run did not retain an opaque assignment")
      const finishedRequestBoundary = router.calls.get(finishedModel) ?? 0

      const resumed = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            prompt: "Revise your finished result while the other side works.",
            target: finished.side,
          }),
        }),
      )
      expect(resumed.turn?.state).toBe("running")
      expect(resumed.runs.find((run) => run.side === finished.side)?.runState).toBe("pending")

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      await waitForComparison(memory.store, turnID)
      const finalRuns = await memory.store.runsForTurn(turnID)
      const resumedRun = finalRuns.find((run) => run.side === finished.side)
      expect(finalRuns.every((run) => run.runState === "complete" && run.selectable)).toBe(true)
      expect(router.calls.get(finishedModel)).toBe(finishedRequestBoundary + 1)
      expect(resumedRun?.transcriptArchiveID).toBeTruthy()
      const resumedArchive = resumedRun?.transcriptArchiveID
        ? await memory.sessionArchives.findOne({ _id: resumedRun.transcriptArchiveID })
        : null
      expect(resumedArchive?.contentHash).not.toBe(firstArchive?.contentHash)
      expect(router.utilityCalls()).toBe(1)
      expect(router.reportCalls()).toBe(1)
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("complete")
    } finally {
      router.restore()
    }
  }, 30_000)

  test("retries a failed contestant on the same assignment while the other is still working", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure retry fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1], delayedOrdinal: 2, delayMs: 3_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Retry a failed contestant",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail once on one side." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted retry turn")

      const deadline = Date.now() + 20_000
      let found: RunDocument | undefined
      while (Date.now() < deadline && !found) {
        found = (await memory.store.runsForTurn(turnID)).find((run) => run.runState === "error" && run.finalizedAt)
        if (!found) await Bun.sleep(10)
      }
      if (!found) throw new Error("No contestant failed")
      // The memory store hands out its live documents, so keep the failure as it was.
      const failed = structuredClone(found)
      expect(failed.failure).toBe("external")
      const failedModel = router.modelForAssignment(failed.assignment.assignmentID)
      if (!failedModel) throw new Error("Failed run did not retain an opaque assignment")
      expect(router.calls.get(failedModel)).toBe(1)

      const before = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(before.turn?.state).toBe("running")
      expect(before.turn?.canRetry).toBe(true)
      const messageIDs = (snapshot: PublicSnapshot) => {
        const run = snapshot.runs.find((item) => item.side === failed.side)
        return ((run?.messages ?? []) as Array<{ readonly id?: string }>).map((message) => message.id)
      }
      expect(messageIDs(before)).toContain(failed.terminalAssistantMessageID)
      const working = before.runs.find((run) => run.side !== failed.side)
      if (!working) throw new Error("The other contestant is missing")

      const retried = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry`, { method: "POST", headers }),
      )
      expect(retried.turn?.state).toBe("running")
      expect(retried.turn?.canRetry).toBe(false)
      const retriedRun = retried.runs.find((run) => run.side === failed.side)
      expect(retriedRun?.runState).toBe("pending")
      // The side still working is left alone: only the failed one went back to work.
      const refused = await request(`/arena/turns/${turnID}/retry`, { method: "POST", headers })
      expect(refused.ok).toBe(false)

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const finalRuns = await memory.store.runsForTurn(turnID)
      expect(finalRuns.every((run) => run.runState === "complete" && run.selectable)).toBe(true)
      const finalRetried = finalRuns.find((run) => run.side === failed.side)
      expect(finalRetried?.assignment.assignmentID).toBe(failed.assignment.assignmentID)
      expect(finalRetried?.rootSessionID).toBe(failed.rootSessionID)
      expect(finalRetried?.manualRetries).toBe(1)
      // An outage is not the model's failure, so it spends none of the model's retries.
      expect(finalRetried?.modelRetries).toBeUndefined()
      expect(finalRetried?.error).toBeUndefined()
      expect(router.calls.get(failedModel)).toBe(2)
      // The failed step's message is gone, so the thread shows only the answer that finished.
      const after = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      const messages = (after.runs.find((run) => run.side === failed.side)?.messages ?? []) as Array<{
        readonly role?: string
        readonly error?: unknown
      }>
      expect(messageIDs(after)).not.toContain(failed.terminalAssistantMessageID)
      expect(messages.some((message) => message.role === "assistant")).toBe(true)
      expect(messages.some((message) => message.error !== undefined)).toBe(false)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("retries a failed contestant whose first finalization wrote its refs but could not import them", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure partial finalization fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    // The side that fails first does real work on its retry, so its second result differs from
    // the one its failed finalization already wrote.
    const requests = new Map<string, number>()
    let failing: string | undefined
    const router = installOpenRouterStub({
      failFirstOrdinals: [1],
      delayedOrdinal: 2,
      delayMs: 6_000,
      respond: ({ model }) => {
        failing ??= model
        const count = (requests.get(model) ?? 0) + 1
        requests.set(model, count)
        if (model !== failing || count !== 2) return undefined
        return contestantResponse("contestant", 1, "bash", false, "printf 'retried\\n' > retried.txt", "1-2")
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Retry after a partial finalization",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      // A ref file a crash left empty makes every fetch into the checkout fail, so the failed
      // side's finalization writes its own refs and then cannot import them.
      const brokenDirectory = `${directory.path}/.git/refs/battles/crashed/turn-0`
      const broken = `${brokenDirectory}/base`
      await fs.mkdir(brokenDirectory, { recursive: true })
      await writeFile(broken, "")
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail once on one side." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")

      const deadline = Date.now() + 20_000
      let found: RunDocument | undefined
      while (Date.now() < deadline && !found) {
        found = (await memory.store.runsForTurn(turnID)).find((run) => run.runState === "error" && run.finalizedAt)
        if (!found) await Bun.sleep(10)
      }
      if (!found) throw new Error("No contestant failed")
      const failed = structuredClone(found)
      expect(failed.error).toContain("did not send all necessary objects")
      expect(failed.finalCommit).toBeUndefined()

      await rm(broken)
      const retried = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry`, { method: "POST", headers }),
      )
      expect(retried.turn?.state).toBe("running")

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const finalRuns = await memory.store.runsForTurn(turnID)
      expect(finalRuns.map((run) => ({ side: run.side, runState: run.runState, error: run.error }))).toEqual(
        finalRuns.map((run) => ({ side: run.side, runState: "complete", error: undefined })),
      )
      const finalRetried = finalRuns.find((run) => run.side === failed.side)
      if (!finalRetried?.finalCommit || !finalRetried.permanentRef) throw new Error("The retried side has no result")
      const files = await $`git ls-tree -r --name-only ${finalRetried.permanentRef}`.cwd(directory.path).text()
      expect(files.split("\n")).toContain("retried.txt")
    } finally {
      router.restore()
    }
  }, 40_000)

  test("keeps the battle running while the other contestant works after a retry fails to finalize", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure failed retry fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1], delayedOrdinal: 2, delayMs: 8_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "A retry that cannot finalize",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      // An empty ref file fails every import into the checkout until it is removed, so the failed
      // side cannot finalize, before its retry or after it.
      const brokenDirectory = `${directory.path}/.git/refs/battles/crashed/turn-0`
      const broken = `${brokenDirectory}/base`
      await fs.mkdir(brokenDirectory, { recursive: true })
      await writeFile(broken, "")
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail once on one side." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")

      const settledWith = async (predicate: (run: RunDocument) => boolean) => {
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          const found = (await memory.store.runsForTurn(turnID)).find(predicate)
          if (found) return structuredClone(found)
          await Bun.sleep(10)
        }
        throw new Error("No contestant settled as expected")
      }
      const failed = await settledWith((run) => run.runState === "error" && !!run.finalizedAt)
      expect(failed.failure).toBe("external")

      await json<PublicSnapshot>(await request(`/arena/turns/${turnID}/retry`, { method: "POST", headers }))
      await settledWith(
        (run) => run._id === failed._id && run.manualRetries === 1 && run.runState === "error" && !!run.finalizedAt,
      )
      const working = (await memory.store.runsForTurn(turnID)).find((run) => run.side !== failed.side)
      expect(working?.runState).toBe("pending")
      // The other side is still working, so the battle has not stopped.
      expect((await memory.store.turn(turnID))?.state).toBe("running")

      await rm(broken)
      await waitForTurn(memory.store, turnID, "awaiting_stop_resolution")
      const runs = await memory.store.runsForTurn(turnID)
      expect(runs.map((run) => [run.side, run.runState, run.selectable])).toEqual(
        runs.map((run) => (run.side === failed.side ? [run.side, "error", false] : [run.side, "complete", true])),
      )
      const keep = failed.side === "a" ? "apply_b" : "apply_a"
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            revision: (await memory.store.turn(turnID))?.decisionRevision ?? 0,
            resolution: keep,
          }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
    } finally {
      router.restore()
    }
  }, 60_000)

  test("discards a battle whose contestants both failed instead of calling it a tie", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure both-failed fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1, 2] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Both contestants fail",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on both sides." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      const head = await $`git rev-parse HEAD`.cwd(directory.path).text()

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const failed = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(failed.runs.map((run) => [run.runState, run.selectable])).toEqual([
        ["error", false],
        ["error", false],
      ])
      expect(failed.turn?.canRetry).toBe(true)
      expect(failed.turn?.canTie).toBe(false)
      expect(failed.turn?.canDiscardBattle).toBe(true)
      // Two failures leave nothing to compare: no report is paid for, and the first turn is only named.
      expect((await waitForComparison(memory.store, turnID)).output).toBeUndefined()
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("skipped")
      expect(router.reportCalls()).toBe(0)
      expect(router.utilityCalls()).toBe(1)

      // A tie applies A whatever A is, so it would have recorded a vote between two failures.
      // Choosing either failure would do the same, so the engine refuses every vote.
      expect(failed.turn?.canVote).toBe(false)
      for (const vote of ["tie", "a", "b"]) {
        const refused = await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote }),
        })
        expect(refused.ok).toBe(false)
      }
      const kept = await request(`/arena/turns/${turnID}/stop-resolution`, {
        method: "POST",
        headers,
        body: JSON.stringify({ revision: 0, resolution: "apply_a" }),
      })
      expect(kept.ok).toBe(false)
      expect((await memory.store.turn(turnID))?.resolution).toBeUndefined()
      expect(router.battleDecision(turnID)).toBeUndefined()

      const discarded = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ revision: 0, resolution: "discard" }),
        }),
      )
      expect(discarded.turn?.state).toBe("discarded")
      expect(discarded.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(discarded.turn?.vote).toBeUndefined()
      expect(router.battleDecision(turnID)).toBe("discard")
      // Neither side answered, so the discard names nobody.
      expect(discarded.turn?.revealed).toBe(false)
      expect(discarded.turn?.identities).toBeUndefined()
      const stored = await memory.store.turn(turnID)
      expect(stored?.resolution).toEqual({ kind: "stopped", resolution: "discard", revealed: false })
      expect(stored?.placement.a.model).toBeUndefined()
      expect(stored?.placement.b.model).toBeUndefined()
      await waitForReadyChat(memory.store, attached.chat.id)
      expect(await $`git rev-parse HEAD`.cwd(directory.path).text()).toBe(head)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("discards a both-failed battle before a concurrent Retry can restart it", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard and retry race fixture"`.cwd(directory.path).quiet()
    const store = await openLocalFixture()
    let retryDuringDiscard: (() => Promise<void>) | undefined
    const router = installOpenRouterStub({
      respond: () => Response.json({ error: { message: "Provider rejected the request", code: 400 } }, { status: 400 }),
      afterResolve: async ({ decision }) => {
        const retry = retryDuringDiscard
        retryDuringDiscard = undefined
        if (decision === "discard") await retry?.()
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on both sides." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      const head = await $`git rev-parse HEAD`.cwd(directory.path).text()

      await waitForTurn(store, turnID, "awaiting_vote")
      expect((await store.runsForTurn(turnID)).map((run) => run.runState)).toEqual(["error", "error"])
      let retried: Promise<Response> | undefined
      retryDuringDiscard = async () => {
        // The reveal holds the lock. Waiting for the entire retry here would deadlock the test.
        retried = Promise.resolve(request(`/arena/turns/${turnID}/retry`, { method: "POST", headers }))
        await Promise.race([retried, Bun.sleep(500)])
      }

      const discarded = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ revision: 0, resolution: "discard" }),
        }),
      )
      expect((await retried)?.status).toBe(400)
      expect((await store.turn(turnID))?.decisionRevision ?? 0).toBe(0)
      expect(router.battleDecision(turnID)).toBe("discard")
      expect(discarded.turn?.state).toBe("discarded")
      expect(discarded.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(discarded.turn?.vote).toBeUndefined()
      expect(discarded.turn?.revealed).toBe(false)
      expect(discarded.turn?.identities).toBeUndefined()
      const stored = await store.turn(turnID)
      expect(stored?.resolution).toEqual({ kind: "stopped", resolution: "discard", revealed: false })
      expect(stored?.placement.a.model).toBeUndefined()
      expect(stored?.placement.b.model).toBeUndefined()
      expect((await store.runsForTurn(turnID)).some((run) => run.runState === "pending")).toBe(false)
      await waitForReadyChat(store, attached.chat.id)
      expect(await $`git rev-parse HEAD`.cwd(directory.path).text()).toBe(head)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("discards a battle the control plane already discarded when the voter chooses a side", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure committed discard fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Committed discard",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on one side." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      const head = await $`git rev-parse HEAD`.cwd(directory.path).text()

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const settled = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      const chosen = settled.runs.find((run) => run.selectable)
      if (!chosen) throw new Error("Arena did not finish a selectable result")
      // As if another window's discard reached the control plane and a retry then left a side to
      // choose before that discard was recorded here. The test sets that state directly.
      router.resolveBattle(turnID, "discard")

      const voted = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: chosen.side }),
        }),
      )
      expect(voted.turn?.state).toBe("discarded")
      expect(voted.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(voted.turn?.vote).toBeUndefined()
      expect(router.battleDecision(turnID)).toBe("discard")
      await waitForReadyChat(memory.store, attached.chat.id)
      expect(await $`git rev-parse HEAD`.cwd(directory.path).text()).toBe(head)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("stops and discards a running battle the control plane already discarded when the voter picks early", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure committed discard early pick fixture"`.cwd(directory.path).quiet()
    const store = await openLocalFixture()
    // The second contestant is held long enough for the first one's result to be finalized.
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 8_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Finish one result before the other." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      const head = await $`git rev-parse HEAD`.cwd(directory.path).text()

      const deadline = Date.now() + 30_000
      let finished: RunDocument | undefined
      while (!finished && Date.now() < deadline) {
        const turn = await store.turn(turnID)
        const runs = await store.runsForTurn(turnID)
        finished = runs.find((run) => turn?.selectableSides?.includes(run.side))
        if (!finished || !runs.some((run) => run.runState === "pending")) finished = undefined
        if (!finished) await Bun.sleep(10)
      }
      if (!finished) throw new Error("Arena runs did not reach one finalized and one working side")
      router.resolveBattle(turnID, "discard")

      const picked = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: finished.side, context: { revision: 0, early: true } }),
        }),
      )
      expect(picked.turn?.state).toBe("discarded")
      expect(picked.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(picked.turn?.selectedEarly).toBeFalsy()
      expect((await store.runsForTurn(turnID)).some((run) => run.runState === "pending")).toBe(false)
      await waitForReadyChat(store, attached.chat.id)
      expect(await $`git rev-parse HEAD`.cwd(directory.path).text()).toBe(head)
    } finally {
      router.restore()
    }
  }, 60_000)

  test("archives a both-failed battle before a concurrent Retry can restart it", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure archive and retry race fixture"`.cwd(directory.path).quiet()
    const store = await openLocalFixture()
    let retryDuringDiscard: (() => Promise<void>) | undefined
    const router = installOpenRouterStub({
      respond: () => Response.json({ error: { message: "Provider rejected the request", code: 400 } }, { status: 400 }),
      afterResolve: async ({ decision }) => {
        const retry = retryDuringDiscard
        retryDuringDiscard = undefined
        if (decision === "discard") await retry?.()
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await startLocalSession(directory.path, headers)
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on both sides." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")

      await waitForTurn(store, turnID, "awaiting_vote")
      expect((await store.runsForTurn(turnID)).map((run) => run.runState)).toEqual(["error", "error"])
      let retried: Promise<Response> | undefined
      retryDuringDiscard = async () => {
        // The reveal holds the lock. Waiting for the entire retry here would deadlock the test.
        retried = Promise.resolve(request(`/arena/turns/${turnID}/retry`, { method: "POST", headers }))
        await Promise.race([retried, Bun.sleep(500)])
      }

      const archived = await json<PublicSnapshot | null>(
        await request(`/arena/sessions/${source.id}/archive`, { method: "POST", headers }),
      )
      expect((await retried)?.status).toBe(400)
      expect((await store.turn(turnID))?.decisionRevision ?? 0).toBe(0)
      expect(router.battleDecision(turnID)).toBe("discard")
      expect(archived?.chat.status).toBe("archived")
      expect(archived?.turn?.state).toBe("discarded")
      expect(archived?.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(archived?.turn?.revealed).toBe(false)
      const stored = await store.turn(turnID)
      expect(stored?.resolution).toEqual({ kind: "stopped", resolution: "discard", revealed: false })
      expect(stored?.placement.a.model).toBeUndefined()
      const after = await store.runsForTurn(turnID)
      expect(after.some((run) => run.runState === "pending")).toBe(false)
      expect(after.every((run) => !!run.worktreeRemovedAt)).toBe(true)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("archives a battle the control plane discarded after the engine lost its retry", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure lost retry fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1, 2] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Lost retry",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on both sides." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      // A discard reached the control plane, a retry claimed the turn before it was recorded here,
      // and the engine stopped while the retry ran. The test sets that state directly.
      router.resolveBattle(turnID, "discard")
      await memory.store.transitionTurn(turnID, "running")
      await memory.store.transitionTurn(turnID, "interrupted_recovery")

      const archived = await json<PublicSnapshot | null>(
        await request(`/arena/sessions/${source.id}/archive`, { method: "POST", headers }),
      )
      expect(router.battleDecision(turnID)).toBe("discard")
      expect(archived?.chat.status).toBe("archived")
      const stored = await memory.store.turn(turnID)
      expect(stored?.state).toBe("discarded")
      // A battle the engine lost reveals, as an aborted one does.
      expect(stored?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(stored?.placement.a.model).toBeDefined()
      const after = await memory.store.runsForTurn(turnID)
      expect(after.some((run) => run.runState === "pending")).toBe(false)
      expect(after.every((run) => !!run.worktreeRemovedAt)).toBe(true)
    } finally {
      router.restore()
    }
  }, 40_000)

  test("refuses a tie and a plain vote for the failure while one contestant failed", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure one-failed fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "One contestant fails",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Fail on one side." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const settled = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      const chosen = settled.runs.find((run) => run.selectable)
      expect(chosen).toBeDefined()
      expect(settled.runs.filter((run) => run.runState === "error")).toHaveLength(1)
      expect(settled.turn?.canTie).toBe(false)
      expect(settled.turn?.canDiscardBattle).toBe(true)
      // The finished side has nothing to be compared against, so no report is paid for.
      expect((await waitForComparison(memory.store, turnID)).output).toBeUndefined()
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("skipped")
      expect(router.reportCalls()).toBe(0)
      expect(router.utilityCalls()).toBe(1)

      const tie = await request(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vote: "tie" }),
      })
      expect(tie.ok).toBe(false)
      const failedSide = chosen!.side === "a" ? "b" : "a"
      const forFailure = await request(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vote: failedSide }),
      })
      expect(forFailure.ok).toBe(false)
      expect(router.battleDecision(turnID)).toBeUndefined()

      // The finished side still applies, but a vote against a failure is recorded as not counted.
      const voted = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: chosen!.side }),
        }),
      )
      expect(voted.turn?.voteDiscardedReason).toBe("contestant_failed")
      await waitForTurn(memory.store, turnID, "complete")
      expect(router.battleDecision(turnID)).toBe(`select:${chosen!.side}`)
      const stored = await memory.store.turn(turnID)
      expect(stored?.vote).toBe(chosen!.side)
      expect(stored?.appliedSide).toBe(chosen!.side)
      expect(stored?.voteDiscardedReason).toBe("contestant_failed")
    } finally {
      router.restore()
    }
  }, 40_000)

  /** A chat's first battle, waited for until its vote opens. */
  const battleAtVote = async (
    directory: { readonly path: string },
    memory: ReturnType<typeof memoryStore>,
    prompt: string,
  ) => {
    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const source = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: prompt,
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        }),
      }),
    )
    const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
    const admitted = await json<PublicSnapshot>(
      await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt }),
      }),
    )
    const turnID = admitted.turn?.id
    if (!turnID) throw new Error("Arena did not return an admitted turn")
    await waitForTurn(memory.store, turnID, "awaiting_vote")
    const settled = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
    return { headers, turnID, settled }
  }

  const metricsRow = async (memory: ReturnType<typeof memoryStore>, turnID: string) => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const row = await memory.store.battleMetrics.findOne({ _id: turnID })
      if (row) return row
      await Bun.sleep(25)
    }
    throw new Error(`Arena wrote no battle metrics for ${turnID}`)
  }

  test("applies a failed contestant's saved work when the voter accepts it, without counting a vote", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure accepted failure fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const { headers, turnID, settled } = await battleAtVote(directory, memory, "Fail on one side.")
      const failedRun = settled.runs.find((run) => run.runState === "error")
      if (!failedRun) throw new Error("Arena did not fail a contestant")
      expect(failedRun.canAcceptFailed).toBe(true)
      expect(settled.runs.find((run) => run.runState === "complete")?.canAcceptFailed).toBe(false)

      const voted = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: failedRun.side, acceptFailed: true }),
        }),
      )
      expect(voted.turn?.voteDiscardedReason).toBe("contestant_failed")
      expect(voted.turn?.acceptedFailedSide).toBe(failedRun.side)
      await waitForTurn(memory.store, turnID, "complete")
      expect(router.battleDecision(turnID)).toBe(`select:${failedRun.side}`)
      const stored = await memory.store.turn(turnID)
      expect(stored).toMatchObject({
        vote: failedRun.side,
        appliedSide: failedRun.side,
        acceptedFailedSide: failedRun.side,
        voteDiscardedReason: "contestant_failed",
      })
      const row = await metricsRow(memory, turnID)
      expect(row).toMatchObject({ acceptedFailedSide: failedRun.side, voteDiscardedReason: "contestant_failed" })
      expect([row.sides.a?.won, row.sides.b?.won]).toEqual([false, false])
    } finally {
      router.restore()
    }
  }, 40_000)

  test("refuses to accept a side that did not fail", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure refused acceptance fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ failFirstOrdinals: [1] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const { headers, turnID, settled } = await battleAtVote(directory, memory, "Fail on one side.")
      const finished = settled.runs.find((run) => run.runState === "complete")
      if (!finished) throw new Error("Arena did not finish a contestant")
      const refused = await request(`/arena/turns/${turnID}/vote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vote: finished.side, acceptFailed: true }),
      })
      expect(refused.ok).toBe(false)
      expect(router.battleDecision(turnID)).toBeUndefined()
    } finally {
      router.restore()
    }
  }, 40_000)

  test("discards a battle both contestants finished, and records the stage and the reason", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard at vote fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const head = await $`git rev-parse HEAD`.cwd(directory.path).text()
      const { headers, turnID, settled } = await battleAtVote(directory, memory, "Answer on both sides.")
      expect(settled.runs.map((run) => run.selectable)).toEqual([true, true])
      expect(settled.turn?.canDiscardBattle).toBe(true)
      const discarded = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ revision: 0, resolution: "discard", discardReason: "both_wrong" }),
        }),
      )
      expect(discarded.turn?.state).toBe("discarded")
      expect(discarded.turn?.vote).toBeUndefined()
      expect(discarded.turn?.revealed).toBe(true)
      expect(router.battleDecision(turnID)).toBe("discard")
      expect(await $`git rev-parse HEAD`.cwd(directory.path).text()).toBe(head)
      const stored = await memory.store.turn(turnID)
      expect(stored).toMatchObject({ discardStage: "vote", discardReason: "both_wrong" })
      expect(stored).not.toHaveProperty("discardReasonText")
      const row = await metricsRow(memory, turnID)
      expect(row).toMatchObject({ resolutionKind: "stopped", discardStage: "vote", discardReason: "both_wrong" })
      expect(row).not.toHaveProperty("discardReasonText")
      expect([row.sides.a?.won, row.sides.b?.won]).toEqual([false, false])
    } finally {
      router.restore()
    }
  }, 40_000)

  test("discards a battle with 'other' as the reason, and keeps the text that explains it", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard with other reason fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const { headers, turnID, settled } = await battleAtVote(directory, memory, "Answer on both sides.")
      expect(settled.turn?.canDiscardBattle).toBe(true)
      const discarded = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            revision: 0,
            resolution: "discard",
            discardReason: "other",
            discardReasonText: "Both sides ignored the explicit constraint in the prompt.",
          }),
        }),
      )
      expect(discarded.turn?.state).toBe("discarded")
      const stored = await memory.store.turn(turnID)
      expect(stored).toMatchObject({
        discardStage: "vote",
        discardReason: "other",
        discardReasonText: "Both sides ignored the explicit constraint in the prompt.",
      })
      const row = await metricsRow(memory, turnID)
      expect(row).toMatchObject({
        resolutionKind: "stopped",
        discardStage: "vote",
        discardReason: "other",
        discardReasonText: "Both sides ignored the explicit constraint in the prompt.",
      })
    } finally {
      router.restore()
    }
  }, 40_000)

  test("drops discard reason text sent alongside a reason other than 'other'", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard text ignored fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const { headers, turnID, settled } = await battleAtVote(directory, memory, "Answer on both sides.")
      expect(settled.turn?.canDiscardBattle).toBe(true)
      // A client that skips the app's own gate should not be able to attach text to another reason.
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            revision: 0,
            resolution: "discard",
            discardReason: "changed_mind",
            discardReasonText: "This should never be stored.",
          }),
        }),
      )
      const stored = await memory.store.turn(turnID)
      expect(stored).toMatchObject({ discardReason: "changed_mind" })
      expect(stored).not.toHaveProperty("discardReasonText")
      const row = await metricsRow(memory, turnID)
      expect(row).toMatchObject({ discardReason: "changed_mind" })
      expect(row).not.toHaveProperty("discardReasonText")
    } finally {
      router.restore()
    }
  }, 40_000)

  test("interrupts a queued steer and resumes the same contestant session", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure interrupt steer fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayAllMs: 5_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Interrupt queued steer",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Run a tool before answering." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted interrupt turn")

      const deadline = Date.now() + 60_000
      let target: RunDocument | undefined
      while (Date.now() < deadline) {
        const turn = await memory.store.turn(turnID)
        const runs = await memory.store.runsForTurn(turnID)
        target = turn?.state === "running" ? runs.find((run) => run.runState === "pending") : undefined
        if (target && router.contestantRequests.length >= 2) break
        await Bun.sleep(10)
      }
      if (!target) throw new Error("Arena did not keep a contestant running for interruption")

      expect(
        (
          await request(`/arena/turns/${turnID}/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Use the queued steer.", target: target.side }),
          })
        ).status,
      ).toBe(200)

      let pendingMessageID: string | undefined
      while (Date.now() < deadline) {
        const messages = await json<Array<{ info: { id: string; role: string }; parts: readonly unknown[] }>>(
          await request(`/session/${target.rootSessionID}/message`, { headers }),
        )
        pendingMessageID = messages.findLast(
          (message) => message.info.role === "user" && message.info.id !== target!.promptMessageID,
        )?.info.id
        if (pendingMessageID) break
        await Bun.sleep(10)
      }
      if (!pendingMessageID) throw new Error("Arena did not persist the queued steer")
      // The snapshot names the steer as queued while it waits in the inbox (#10).
      const queuedIDs = async () => {
        const snapshot = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
        const run = snapshot.runs.find((candidate) => candidate.id === target!._id)
        return (run as { queuedMessageIDs?: string[] } | undefined)?.queuedMessageIDs ?? []
      }
      expect(await queuedIDs()).toContain(pendingMessageID)

      const requestBoundary = router.contestantRequests.length
      const interrupted = await request(
        `/arena/runs/${target._id}/steer/${encodeURIComponent(pendingMessageID)}/interrupt`,
        { method: "POST", headers },
      )
      expect(interrupted.status).toBe(200)

      while (Date.now() < deadline) {
        const turn = await memory.store.turn(turnID)
        const runs = await memory.store.runsForTurn(turnID)
        if (
          turn?.state === "running" &&
          runs.some((run) => run._id === target!._id && run.runState === "pending") &&
          router.contestantRequests.length > requestBoundary
        )
          break
        await Bun.sleep(10)
      }
      const resumedTurn = await memory.store.turn(turnID)
      const resumedRun = (await memory.store.runsForTurn(turnID)).find((run) => run._id === target!._id)
      if (resumedTurn?.state !== "running" || resumedRun?.runState !== "pending") {
        throw new Error("Arena did not keep the resumed contestant running for a second interruption")
      }
      // Delivered, and the model has not answered it yet: it is no longer queued.
      expect(await queuedIDs()).not.toContain(pendingMessageID)
      expect(
        (
          await request(`/arena/turns/${turnID}/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Use the second queued steer.", target: target.side }),
          })
        ).status,
      ).toBe(200)
      let secondPendingMessageID: string | undefined
      while (Date.now() < deadline) {
        const messages = await json<Array<{ info: { id: string; role: string } }>>(
          await request(`/session/${target.rootSessionID}/message`, { headers }),
        )
        secondPendingMessageID = messages.findLast(
          (message) => message.info.role === "user" && message.info.id !== target!.promptMessageID,
        )?.info.id
        if (secondPendingMessageID && secondPendingMessageID !== pendingMessageID) break
        await Bun.sleep(10)
      }
      if (!secondPendingMessageID || secondPendingMessageID === pendingMessageID) {
        throw new Error("Arena did not persist the second queued steer")
      }
      const interruptedAgain = await request(
        `/arena/runs/${target._id}/steer/${encodeURIComponent(secondPendingMessageID)}/interrupt`,
        { method: "POST", headers },
      )
      expect(interruptedAgain.status).toBe(200)

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const finalRun = (await memory.store.runsForTurn(turnID)).find((run) => run._id === target!._id)
      expect(finalRun?.runState).toBe("complete")
      const messages = await json<Array<{ info: { id: string; role: string; parentID?: string } }>>(
        await request(`/session/${target.rootSessionID}/message`, { headers }),
      )
      expect(messages.filter((message) => message.info.id === pendingMessageID)).toHaveLength(1)
      expect(
        messages.filter((message) => message.info.role === "assistant" && message.info.parentID === pendingMessageID),
      ).toHaveLength(1)
      expect(messages.filter((message) => message.info.id === secondPendingMessageID)).toHaveLength(1)
      expect(
        messages.filter(
          (message) => message.info.role === "assistant" && message.info.parentID === secondPendingMessageID,
        ),
      ).toHaveLength(1)
      expect(router.contestantRequests.length).toBeGreaterThanOrEqual(4)
      const stale = await request(`/arena/runs/${target._id}/steer/${encodeURIComponent(pendingMessageID)}/interrupt`, {
        method: "POST",
        headers,
      })
      expect(stale.status).toBe(400)
    } finally {
      router.restore()
    }
  }, 90_000)

  test("interrupts a queued steer after a background subagent result lands behind it", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure subagent steer fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const turnPrompt = "Delegate the child work, then run your own command."
    const childPrompt = "child-only work"
    const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""))
    let releaseChildren!: () => void
    const childrenReleased = new Promise<void>((resolve) => (releaseChildren = resolve))
    const commandStarted = new Set<string>()
    let generation = 0
    const router = installOpenRouterStub({
      respond: ({ model, messages }) => {
        const key = `${model}-${++generation}`
        const last = messages.at(-1)
        if (messages.some((message) => message.role === "user" && text(message.content).includes(childPrompt))) {
          return childrenReleased.then(() => contestantResponse(model, 1, undefined, false, undefined, key))
        }
        if (last?.role === "user" && text(last.content).includes(turnPrompt)) {
          const base = { id: `chatcmpl-${key}`, object: "chat.completion.chunk", model }
          const call = { description: "Child work", prompt: childPrompt, subagent_type: "general" }
          return chunks([
            { ...base, choices: [{ index: 0, delta: { role: "assistant" } }] },
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call-${key}`,
                        type: "function",
                        function: { name: "task", arguments: JSON.stringify(call) },
                      },
                    ],
                  },
                },
              ],
            },
            {
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
            },
            "[DONE]",
          ])
        }
        // The parent keeps working on its own command while the child runs in the background.
        if (last?.role === "tool" && !commandStarted.has(model)) {
          commandStarted.add(model)
          return contestantResponse(model, 2, "bash", false, "sleep 8", key)
        }
        return contestantResponse(model, 3, undefined, false, undefined, key)
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Interrupt steer behind a subagent result",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: turnPrompt }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted subagent turn")

      const deadline = Date.now() + 60_000
      let target: RunDocument | undefined
      while (Date.now() < deadline) {
        const runs = await memory.store.runsForTurn(turnID)
        target = runs.find((run) => run.runState === "pending")
        if (target && commandStarted.size === 2) break
        await Bun.sleep(10)
      }
      if (!target || commandStarted.size !== 2) throw new Error("Contestants did not start their own commands")

      expect(
        (
          await request(`/arena/turns/${turnID}/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Use the queued steer.", target: target.side }),
          })
        ).status,
      ).toBe(200)

      type Message = {
        info: { id: string; role: string; parentID?: string }
        parts: ReadonlyArray<{ type?: string; synthetic?: boolean }>
      }
      const synthetic = (message: Message) =>
        message.info.role === "user" && message.parts.every((part) => part.synthetic === true)
      let steerID: string | undefined
      while (Date.now() < deadline) {
        const messages = await json<Message[]>(await request(`/session/${target.rootSessionID}/message`, { headers }))
        steerID = messages.findLast(
          (message) =>
            message.info.role === "user" && message.info.id !== target!.promptMessageID && !synthetic(message),
        )?.info.id
        if (steerID) break
        await Bun.sleep(10)
      }
      if (!steerID) throw new Error("Arena did not persist the queued steer")

      // The child finishes while the steer waits, so its result lands behind the steer.
      releaseChildren()
      let resultID: string | undefined
      while (Date.now() < deadline) {
        const messages = await json<Message[]>(await request(`/session/${target.rootSessionID}/message`, { headers }))
        const steerIndex = messages.findIndex((message) => message.info.id === steerID)
        resultID = messages.slice(steerIndex + 1).find(synthetic)?.info.id
        if (resultID) break
        await Bun.sleep(10)
      }
      if (!resultID) throw new Error("The background child result did not land behind the steer")

      const interrupted = await request(`/arena/runs/${target._id}/steer/${encodeURIComponent(steerID)}/interrupt`, {
        method: "POST",
        headers,
      })
      expect(interrupted.status).toBe(200)

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const messages = await json<Message[]>(await request(`/session/${target.rootSessionID}/message`, { headers }))
      expect(
        messages.filter((message) => message.info.role === "assistant" && message.info.parentID === resultID),
      ).toHaveLength(1)
    } finally {
      router.restore()
    }
  }, 90_000)

  test("a background subagent result keeps the contestant's system text", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure subagent system fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const turnPrompt = "Delegate the child work, then end your response."
    const childPrompt = "child-only work"
    const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""))
    const isChild = (messages: ReadonlyArray<{ readonly role?: string; readonly content?: unknown }>) =>
      messages.some((message) => message.role === "user" && text(message.content).includes(childPrompt))
    // Each child answers once its parent has ended its response, so the result lands in a loop that
    // waits only for it.
    const parentEnded = new Map<string, PromiseWithResolvers<void>>()
    const ended = (model: string) => {
      const existing = parentEnded.get(model)
      if (existing) return existing
      const created = Promise.withResolvers<void>()
      parentEnded.set(model, created)
      return created
    }
    let generation = 0
    const router = installOpenRouterStub({
      respond: ({ model, messages }) => {
        const key = `${model}-${++generation}`
        const last = messages.at(-1)
        if (isChild(messages)) {
          return ended(model).promise.then(() => contestantResponse(model, 1, undefined, false, undefined, key))
        }
        if (last?.role === "user" && text(last.content).includes(turnPrompt)) {
          const base = { id: `chatcmpl-${key}`, object: "chat.completion.chunk", model }
          const call = { description: "Child work", prompt: childPrompt, subagent_type: "general" }
          return chunks([
            { ...base, choices: [{ index: 0, delta: { role: "assistant" } }] },
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call-${key}`,
                        type: "function",
                        function: { name: "task", arguments: JSON.stringify(call) },
                      },
                    ],
                  },
                },
              ],
            },
            {
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
            },
            "[DONE]",
          ])
        }
        if (last?.role === "tool") ended(model).resolve()
        return contestantResponse(model, 2, undefined, false, undefined, key)
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Subagent result system text",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: turnPrompt }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted subagent turn")

      await waitForTurn(memory.store, turnID, "awaiting_vote", 60_000)
      const runs = await memory.store.runsForTurn(turnID)
      for (const run of runs) {
        const model = router.modelForAssignment(run.assignment.assignmentID)
        const parent = router.contestantRequests.filter((body) => body.model === model && !isChild(body.messages ?? []))
        // The parent answered its child's result.
        expect(parent.some((body) => JSON.stringify(body.messages?.at(-1)).includes("Background task completed"))).toBe(
          true,
        )
        // The system text heads the cached prefix: a result without it makes the provider re-read
        // the whole conversation uncached.
        expect(new Set(parent.map((body) => JSON.stringify(body.messages?.[0]))).size).toBe(1)
      }
    } finally {
      router.restore()
    }
  }, 90_000)

  test("discards multiple queued steers without interrupting active work", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard steer fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayAllMs: 5_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Discard queued steers",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Run a long command before answering." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted discard turn")

      const deadline = Date.now() + 60_000
      let target: RunDocument | undefined
      while (Date.now() < deadline) {
        const turn = await memory.store.turn(turnID)
        const runs = await memory.store.runsForTurn(turnID)
        target = turn?.state === "running" ? runs.find((run) => run.runState === "pending") : undefined
        if (target && router.contestantRequests.length >= 2) break
        await Bun.sleep(10)
      }
      if (!target) throw new Error("Arena did not keep a contestant running for discard")
      const activeRequestBoundary = router.contestantRequests.length

      for (const prompt of ["Discard this first queued steer.", "Discard this second queued steer."]) {
        expect(
          (
            await request(`/arena/turns/${turnID}/reply`, {
              method: "POST",
              headers,
              body: JSON.stringify({ prompt, target: target.side }),
            })
          ).status,
        ).toBe(200)
      }

      type Message = { info: { id: string; role: string; parentID?: string }; parts: Array<{ text?: string }> }
      const readMessages = async () =>
        json<Message[]>(await request(`/session/${target!.rootSessionID}/message`, { headers }))
      let queuedIDs: string[] = []
      while (Date.now() < deadline) {
        const messages = await readMessages()
        queuedIDs = messages
          .filter((message) => message.info.role === "user" && message.info.id !== target!.promptMessageID)
          .map((message) => message.info.id)
        if (queuedIDs.length >= 2) break
        await Bun.sleep(10)
      }
      if (queuedIDs.length < 2) throw new Error("Arena did not persist both queued steers")

      const discarded = await request(`/arena/runs/${target._id}/steer/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIDs: queuedIDs }),
      })
      expect(discarded.status).toBe(200)
      expect(router.contestantRequests.length).toBe(activeRequestBoundary)
      expect((await readMessages()).some((message) => queuedIDs.includes(message.info.id))).toBe(false)

      const original = await request(`/arena/runs/${target._id}/steer/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIDs: [target.promptMessageID] }),
      })
      expect(original.status).toBe(400)
      const invalid = await request(`/arena/runs/${target._id}/steer/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIDs: ["missing-steer-message"] }),
      })
      expect(invalid.status).toBe(400)
      const duplicate = await request(`/arena/runs/${target._id}/steer/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIDs: [queuedIDs[0], queuedIDs[0]] }),
      })
      expect(duplicate.status).toBe(400)

      expect(
        (
          await request(`/arena/turns/${turnID}/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Keep this consumed steer.", target: target.side }),
          })
        ).status,
      ).toBe(200)
      let consumedID: string | undefined
      while (Date.now() < deadline) {
        const messages = await readMessages()
        const consumed = messages.find(
          (message) => message.info.role === "user" && message.info.id !== target!.promptMessageID,
        )
        consumedID = consumed?.info.id
        if (consumedID && messages.some((message) => message.info.parentID === consumedID)) break
        await Bun.sleep(10)
      }
      if (!consumedID) throw new Error("Arena did not persist the consumed steer")
      const consumed = await request(`/arena/runs/${target._id}/steer/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIDs: [consumedID] }),
      })
      expect(consumed.status).toBe(400)
      expect((await readMessages()).some((message) => message.info.id === consumedID)).toBe(true)

      await waitForTurn(memory.store, turnID, "awaiting_vote")
      expect(router.contestantRequests.length).toBeGreaterThan(activeRequestBoundary)
      expect(router.contestantRequests.some((request) => JSON.stringify(request).includes("Discard this first"))).toBe(
        false,
      )
      expect(router.contestantRequests.some((request) => JSON.stringify(request).includes("Discard this second"))).toBe(
        false,
      )
    } finally {
      router.restore()
    }
  }, 90_000)

  test("a reply to both resumes the finished contestant and steers the one still working", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure mixed both reply fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    // The second contestant is held long enough for the first one's result to be committed, which
    // takes a second or more, so the test sees one finalized side while the other still works.
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 8_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Mixed Arena reply to both",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Finish one result before the other." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted mixed reply turn")

      // One side finished, with its result finalized, and the other still working.
      const deadline = Date.now() + 45_000
      const mixed = async () => {
        const runs = await memory.store.runsForTurn(turnID)
        const finalized = (await memory.store.turn(turnID))?.finalizedSides ?? []
        const finished = runs.find((run) => run.runState === "complete")
        const working = runs.find((run) => run.runState === "pending")
        return finished && working && finalized.includes(finished.side) ? runs : undefined
      }
      let mixedRuns = await mixed()
      while (!mixedRuns && Date.now() < deadline) {
        await Bun.sleep(10)
        mixedRuns = await mixed()
      }
      if (!mixedRuns) throw new Error("Arena runs did not reach one finalized and one working side")
      const models = mixedRuns.map((run) => router.modelForAssignment(run.assignment.assignmentID))
      if (models.some((model) => !model)) throw new Error("A run did not retain an opaque assignment")

      const replied = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Both sides: keep the change minimal.", target: "both" }),
        }),
      )
      expect(replied.turn?.state).toBe("running")
      expect(replied.runs.map((run) => `${run.side}:${run.runState}`)).toEqual(["a:pending", "b:pending"])

      await waitForTurn(memory.store, turnID, "awaiting_vote", 45_000)
      const finalRuns = await memory.store.runsForTurn(turnID)
      expect(finalRuns.every((run) => run.runState === "complete" && run.selectable)).toBe(true)
      for (const model of models) {
        expect(
          router.contestantRequests.some(
            (body) =>
              body.model === model && JSON.stringify(body.messages).includes("Both sides: keep the change minimal."),
          ),
        ).toBe(true)
        // A reply sends the system text the run started with: a changed system makes the provider
        // re-read the whole conversation uncached.
        const systems = new Set(
          router.contestantRequests
            .filter((body) => body.model === model)
            .map((body) => JSON.stringify(body.messages?.[0])),
        )
        expect(systems.size).toBe(1)
      }
    } finally {
      router.restore()
    }
  }, 90_000)

  test("a reply builds the system text again once the preview URLs it named have changed", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure stale system fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    const previousBase = process.env.PASEO_ARENA_PREVIEW_BASE_URL
    process.env.PASEO_ARENA_PREVIEW_BASE_URL = "http://localhost:7101"
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Stale preview URLs" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Start the preview." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not admit the stale system turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const models = (await memory.store.runsForTurn(turnID)).map((run) =>
        router.modelForAssignment(run.assignment.assignmentID),
      )
      if (models.some((model) => !model)) throw new Error("A run did not retain an opaque assignment")

      // Preview routes live in the engine process, so after a restart the same run can have new URLs.
      process.env.PASEO_ARENA_PREVIEW_BASE_URL = "http://localhost:7102"
      await request(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "Check the preview again.", target: "both" }),
      })
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      for (const model of models) {
        const systems = router.contestantRequests
          .filter((body) => body.model === model)
          .map((body) => JSON.stringify(body.messages?.[0]))
        expect(systems[0]).toContain("localhost:7101")
        expect(systems.at(-1)).toContain("localhost:7102")
        expect(systems.at(-1)).not.toContain("localhost:7101")
      }
    } finally {
      router.restore()
      if (previousBase === undefined) delete process.env.PASEO_ARENA_PREVIEW_BASE_URL
      else process.env.PASEO_ARENA_PREVIEW_BASE_URL = previousBase
    }
  }, 90_000)

  test("a reply to both sent before the finished contestant's result is committed waits and reaches both", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure unsettled both reply fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 8_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    // Hold the first side's finalization open, so its run reads complete while its side is not yet
    // in `finalizedSides`: the window a reply used to be dropped in.
    let releaseFinalization = () => {}
    const finalizationHeld = new Promise<void>((resolve) => {
      releaseFinalization = resolve
    })
    let held = false
    const markRunFinalized = memory.store.markRunFinalized.bind(memory.store)
    memory.store.markRunFinalized = async (input) => {
      if (!held) {
        held = true
        await finalizationHeld
      }
      return markRunFinalized(input)
    }

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Unsettled Arena reply to both",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Finish one result before the other." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted unsettled reply turn")

      const deadline = Date.now() + 45_000
      const unsettled = async () => {
        const runs = await memory.store.runsForTurn(turnID)
        const finalized = (await memory.store.turn(turnID))?.finalizedSides ?? []
        const finished = runs.find((run) => run.runState === "complete")
        const working = runs.find((run) => run.runState === "pending")
        return held && finished && working && !finalized.includes(finished.side) ? runs : undefined
      }
      let unsettledRuns = await unsettled()
      while (!unsettledRuns && Date.now() < deadline) {
        await Bun.sleep(10)
        unsettledRuns = await unsettled()
      }
      if (!unsettledRuns) throw new Error("Arena runs did not reach one unfinalized finished side")
      const models = unsettledRuns.map((run) => router.modelForAssignment(run.assignment.assignmentID))

      const reply = request(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "Both sides: settle first, then reply.", target: "both" }),
      })
      setTimeout(releaseFinalization, 300)
      const replied = await json<PublicSnapshot>(await reply)
      expect(replied.turn?.state).toBe("running")
      expect(replied.runs.map((run) => `${run.side}:${run.runState}`)).toEqual(["a:pending", "b:pending"])
      expect((await memory.store.turn(turnID))?.steerCount).toBe(1)

      await waitForTurn(memory.store, turnID, "awaiting_vote", 45_000)
      for (const model of models) {
        expect(
          router.contestantRequests.some(
            (body) =>
              body.model === model && JSON.stringify(body.messages).includes("Both sides: settle first, then reply."),
          ),
        ).toBe(true)
      }
    } finally {
      releaseFinalization()
      router.restore()
    }
  }, 90_000)

  test("a reply that cannot resume the finished contestant fails, reaches neither side, and is not counted", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure unclaimed both reply fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 8_000 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)
    // Another writer took the turn between the reply's read and its claim.
    memory.store.claimRunningReplyContinuation = async (turnID) => {
      const turn = await memory.store.turn(turnID)
      if (!turn) throw new Error(`Arena turn not found: ${turnID}`)
      return { turn, claimed: false as const, comparisonID: undefined }
    }

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Unclaimed Arena reply to both",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Finish one result before the other." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted unclaimed reply turn")

      const deadline = Date.now() + 45_000
      const mixed = async () => {
        const runs = await memory.store.runsForTurn(turnID)
        const finalized = (await memory.store.turn(turnID))?.finalizedSides ?? []
        const finished = runs.find((run) => run.runState === "complete")
        const working = runs.find((run) => run.runState === "pending")
        return finished && working && finalized.includes(finished.side) ? runs : undefined
      }
      while (!(await mixed()) && Date.now() < deadline) await Bun.sleep(10)
      if (!(await mixed())) throw new Error("Arena runs did not reach one finalized and one working side")

      const refused = await request(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "Both sides: this one is refused.", target: "both" }),
      })
      expect(refused.status).toBe(400)
      expect(await refused.text()).toContain("Send it again")
      expect((await memory.store.turn(turnID))?.steerCount ?? 0).toBe(0)

      await waitForTurn(memory.store, turnID, "awaiting_vote", 45_000)
      expect(
        router.contestantRequests.some((body) => JSON.stringify(body.messages).includes("this one is refused")),
      ).toBe(false)
    } finally {
      router.restore()
    }
  }, 90_000)

  test("runs and continues battles from a dirty canonical checkout without moving HEAD or the index", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure dirty arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 750 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Dirty Arena canonical session",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const head = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
      await Bun.write(`${directory.path}/user-draft.txt`, "uncommitted user work\n")
      await $`git add user-draft.txt`.cwd(directory.path).quiet()
      const index = (await $`git write-tree`.cwd(directory.path).quiet().text()).trim()
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const chat = await memory.store.chat(attached.chat.id)
      if (!chat) throw new Error("Arena did not persist the isolated chat")
      const canonical = chat.repository.root

      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create a result without losing my current work." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted dirty turn")
      const partiallyCompleted = await waitForOneCompletedRun(memory.store, turnID)
      expect(partiallyCompleted.filter((run) => run.completedAt)).toHaveLength(1)
      expect(partiallyCompleted.filter((run) => !run.completedAt)).toHaveLength(1)
      const activeSession = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      expect(activeSession.chat.status).toBe("battle_active")
      expect(activeSession.runs.every((run) => (run.messages?.length ?? 0) > 0)).toBe(true)
      expect(activeSession.runs.every((run) => Object.values(run.parts ?? {}).flat().length > 0)).toBe(true)
      const turn = await waitForTurn(memory.store, turnID, "awaiting_vote")
      expect(turn.baseSnapshot).toMatchObject({ canonicalHead: head, indexTree: index })
      expect(turn.baseSnapshot?.permanentRef).toBeTruthy()
      expect(turn.frozenBaseSHA).not.toBe(head)
      expect(turn.frozenBaseSHA).not.toBe(chat.currentCanonicalSHA)
      const finishedRuns = await memory.store.runsForTurn(turnID)
      const durations = finishedRuns.map((run) => run.completedAt!.getTime() - run.startedAt!.getTime())
      expect(Math.abs(durations[0]! - durations[1]!)).toBeGreaterThanOrEqual(500)

      const acknowledged = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      expect(acknowledged.turn?.state).toBe("applying")
      await waitForTurn(memory.store, turnID, "complete")
      const completed = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(completed.turn?.state).toBe("complete")
      expect(completed.chat.canonicalSHA).toBe(head)
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(head)
      expect((await $`git write-tree`.cwd(directory.path).quiet().text()).trim()).toBe(index)
      expect(await Bun.file(`${directory.path}/user-draft.txt`).text()).toBe("uncommitted user work\n")
      expect(await Bun.file(`${directory.path}/arena-result.txt`).exists()).toBe(true)

      const continued = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Continue from the selected dirty-checkout result." }),
        }),
      )
      const continuedTurnID = continued.turn?.id
      if (!continuedTurnID) throw new Error("Arena did not return a continuation turn")
      await waitForTurn(memory.store, continuedTurnID, "awaiting_vote")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${continuedTurnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, continuedTurnID, "complete")
      const continuedResult = await json<PublicSnapshot>(await request(`/arena/turns/${continuedTurnID}`, { headers }))
      expect(continuedResult.turn?.state).toBe("complete")
      expect(continuedResult.chat.canonicalSHA).toBe(head)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("completes with visible conflict markers and admits the next battle", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure conflict fixture"`.cwd(directory.path).quiet()
    await writeFile(`${directory.path}/.git/info/exclude`, "\n.arena-warm-cache\n", { flag: "a" })
    await writeFile(`${directory.path}/.arena-warm-cache`, "canonical cache\n")
    const initialHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command =
      "printf 'contestant result\\n' > arena-result.txt; git update-ref refs/heads/conflict-carry-over HEAD"
    const router = installOpenRouterStub({ contestantCommands: { 1: command, 2: command } })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena conflict session" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create the contested result file." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted conflict turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      await Bun.write(`${directory.path}/arena-result.txt`, "developer version\n")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )

      // The developer's own edit to the contested file collides with the winner's, so the vote
      // stops before writing anything and asks. This is the flow the callout drives: answer
      // "Let an agent resolve", get the markers, clear them.
      const reviewed = await waitForTurn(
        memory.store,
        turnID,
        "application_failed",
        (turn) => turn.gitApplication?.state === "review",
      )
      const edits = reviewed.gitApplication?.review?.items.find((item) => item.kind === "edits")
      expect(edits).toMatchObject({ key: "@edits", paths: ["arena-result.txt"], unmergeable: [] })
      expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toBe("developer version\n")
      expect(
        (await $`git rev-parse --verify --quiet conflict-carry-over`.cwd(directory.path).quiet().nothrow()).exitCode,
      ).not.toBe(0)
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ answers: [{ key: "@edits", fingerprint: edits!.fingerprint, choice: "combine" }] }),
        }),
      )
      const conflicted = await waitForTurn(
        memory.store,
        turnID,
        "application_failed",
        (turn) => turn.gitApplication?.state === "conflicted",
      )
      expect(conflicted.gitApplication?.state).toBe("conflicted")
      expect(conflicted.gitApplication?.conflicts).toContain("arena-result.txt")
      // The whole result lands at once: the markers in the checkout and the branch the winner made.
      expect(conflicted.gitApplication?.refs).toEqual([{ ref: "refs/heads/conflict-carry-over", action: "created" }])
      expect((await $`git rev-parse conflict-carry-over`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)
      expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toContain("<<<<<<<")
      // The promotion writes its whole result in one step, so a conflicted path is an ordinary
      // dirty file. Nothing is unmerged and no sequencer is open -- which is why the parked turn
      // waits on the markers rather than on `git diff --diff-filter=U`.
      const parkedStatus = (await $`git status --short`.cwd(directory.path).quiet().text()).trim()
      expect(parkedStatus).toContain("arena-result.txt")
      expect(parkedStatus.startsWith("U") || parkedStatus.at(1) === "U").toBe(false)
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)

      // A parked promotion takes prompts, and this is the one the callout sends. It lands on the
      // canonical session after the winner's grafted transcript, which is what used to doom it: the
      // retry's graft cleared every message at or after its anchor before re-copying, so the
      // conversation that resolved the conflict disappeared the moment it succeeded.
      const canonicalSessionID = attached.chat.canonicalSessionID
      const resolvePrompt = await request(`/session/${canonicalSessionID}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          noReply: true,
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "help me resolve conflicts" }],
        }),
      })
      expect(resolvePrompt.status).toBe(200)
      // The graft is forked alongside the apply, so a park that returned without waiting on it
      // would leave a half-copied transcript under the prompt above.
      const graftedBefore = (await memory.store.turn(turnID))?.canonicalGraftedAt
      expect(graftedBefore).toBeTruthy()

      // Editing the markers out is the whole of the work. Nothing is staged here on purpose: a
      // trunk merge ends in the user's own commit, and the retry has no unmerged index to read.
      await Bun.write(`${directory.path}/arena-result.txt`, "resolved version\n")

      // And nobody presses anything. Resolving a file writes nothing the daemon can hear, so the
      // app asks again on a timer by re-subscribing, and that subscribe has to re-read the
      // checkout -- otherwise the callout stands over a resolved workspace until the session is
      // attached again. The loop is the timer: an early subscribe can land while the agent's own
      // turn is still settling, which the resume deliberately waits out.
      const resumeDeadline = Date.now() + 20_000
      while (Date.now() < resumeDeadline) {
        if ((await memory.store.turn(turnID))?.state === "complete") break
        await using observed = await observeArenaStream(
          await request(`/arena/sessions/${source.id}/stream`, { headers }),
        )
        await observed.until((frame) => frame.kind === "snapshot")
        await Bun.sleep(250)
      }
      await waitForTurn(memory.store, turnID, "complete")
      expect((await memory.store.turn(turnID))?.gitApplication?.state).toBe("applied")
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)
      expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toBe("resolved version\n")
      // The finished promotion still reports the branch it created with the markers.
      expect((await memory.store.turn(turnID))?.gitApplication?.refs).toEqual([
        { ref: "refs/heads/conflict-carry-over", action: "created" },
      ])
      expect((await $`git rev-parse conflict-carry-over`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)

      const canonicalHistory = await (await request(`/session/${canonicalSessionID}/message`, { headers })).text()
      expect(canonicalHistory).toContain("help me resolve conflicts")
      // Skipped rather than re-run, which is the only way the prompt above could survive it.
      expect((await memory.store.turn(turnID))?.canonicalGraftedAt).toEqual(graftedBefore!)
    } finally {
      router.restore()
    }
  }, 90_000)

  test("can discard the winning result from a review without changing the checkout", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure discard-winner fixture"`.cwd(directory.path).quiet()
    await Bun.write(`${directory.path}/developer-state.txt`, "base\n")
    await $`git add developer-state.txt`.cwd(directory.path).quiet()
    await $`git commit -m "test: add developer state fixture"`.cwd(directory.path).quiet()
    const initialHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    await Bun.write(`${directory.path}/developer-state.txt`, "base\nstaged\n")
    await $`git add developer-state.txt`.cwd(directory.path).quiet()
    await Bun.write(`${directory.path}/developer-state.txt`, "base\nstaged\nunstaged\n")
    const initialIndex = (await $`git write-tree`.cwd(directory.path).quiet().text()).trim()
    const initialStatus = (await $`git status --short`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena discard winner session" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create the discarded result file." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted discard-winner turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      await Bun.write(`${directory.path}/arena-result.txt`, "developer version\n")
      // A revert in progress is something Arena will not write over, so the vote parks on a review.
      await Bun.write(`${directory.path}/.git/REVERT_HEAD`, `${initialHead}\n`)
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      const reviewed = await waitForTurn(memory.store, turnID, "application_failed")
      expect(reviewed.gitApplication?.state).toBe("review")
      expect(reviewed.gitApplication?.review?.items).toEqual([
        { kind: "busy", key: "@busy", fingerprint: "revert", operation: "revert" },
      ])

      const pausedMessage = await request(`/session/${attached.chat.canonicalSessionID}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          noReply: true,
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "keep this message while deciding" }],
        }),
      })
      expect(pausedMessage.status).toBe(200)

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "discard_winner" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "discarded")
      await $`rm -f .git/REVERT_HEAD`.cwd(directory.path).quiet()

      const completed = await memory.store.turn(turnID)
      expect(completed?.gitApplication?.state).toBe("discarded")
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)
      expect((await $`git write-tree`.cwd(directory.path).quiet().text()).trim()).toBe(initialIndex)
      expect((await $`git status --short`.cwd(directory.path).quiet().text()).trim().split(/\r?\n/).toSorted()).toEqual(
        [initialStatus, "?? arena-result.txt"].filter(Boolean).toSorted(),
      )
      expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toBe("developer version\n")
      expect((await memory.store.runsForTurn(turnID)).every((run) => run.worktreeRemovedAt)).toBe(true)
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("ready")
      expect((await memory.store.chat(attached.chat.id))?.retainedWinner).toBeUndefined()
      const history = await (await request(`/session/${attached.chat.canonicalSessionID}/message`, { headers })).text()
      expect(history).toContain("keep this message while deciding")

      const storedChat = await memory.store.chat(attached.chat.id)
      const selectedRun = await memory.store.run(reviewed.runIDs.a)
      if (!completed || !storedChat || !selectedRun) throw new Error("Missing discard recovery fixture")
      for (const crashState of ["applying", "discarding"] as const) {
        completed.state = crashState
        completed.gitApplication = { state: crashState === "applying" ? "failed" : "discarded" }
        storedChat.status = "battle_active"
        storedChat.activeTurnID = turnID
        storedChat.retainedWinner = {
          runID: selectedRun._id,
          worktree: selectedRun.worktree,
          resultRef: "refs/arena/test-discard-recovery",
          state: "live",
        }
        setStoreForTest(memory.store)
        const recovered = await json<PublicSnapshot>(await request(`/arena/chats/${storedChat._id}`, { headers }))
        expect(recovered.chat.status).toBe("ready")
        expect(recovered.turn?.state).toBe("discarded")
        expect(storedChat.retainedWinner).toBeUndefined()
        expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(initialHead)
        expect((await $`git write-tree`.cwd(directory.path).quiet().text()).trim()).toBe(initialIndex)
        expect(await Bun.file(`${directory.path}/developer-state.txt`).text()).toBe("base\nstaged\nunstaged\n")
        expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toBe("developer version\n")
      }

      // The transcript digest updated during discard must admit the next battle, while the
      // staged and unstaged developer edits remain the checkout's starting state.
      const next = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Verify the preserved workspace state." }),
        }),
      )
      const nextTurnID = next.turn?.id
      if (!nextTurnID) throw new Error("Arena did not admit a turn after discarding the winner")
      await waitForTurn(memory.store, nextTurnID, "running")
      await json<PublicSnapshot>(await request(`/arena/turns/${nextTurnID}/stop`, { method: "POST", headers }))
      await waitForTurn(memory.store, nextTurnID, "awaiting_stop_resolution")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${nextTurnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ revision: 0, resolution: "discard" }),
        }),
      )
      await waitForTurn(memory.store, nextTurnID, "discarded")
    } finally {
      router.restore()
    }
  }, 90_000)

  test("recovers a conflict persisted by an older daemon without blocking the chat", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure legacy conflict fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Legacy Arena conflict session" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create the contested result file." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return a legacy conflict turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const winner = (await memory.store.runsForTurn(turnID)).find((run) => run.side === "a")
      const turn = memory.turns.values.find((item) => item._id === turnID)
      if (!winner?.finalCommit || !turn) throw new Error("Arena did not retain the winner")

      await Bun.write(`${directory.path}/arena-result.txt`, "developer version\n")
      await $`git add arena-result.txt`.cwd(directory.path).quiet()
      const developerTree = (await $`git write-tree`.cwd(directory.path).quiet().text()).trim()
      await $`git reset --mixed HEAD`.cwd(directory.path).quiet()
      const baseTree = (await $`git rev-parse HEAD^{tree}`.cwd(directory.path).quiet().text()).trim()
      const winnerTree = (await $`git rev-parse ${winner.finalCommit}^{tree}`.cwd(directory.path).quiet().text()).trim()
      await $`git read-tree -m ${baseTree} ${developerTree} ${winnerTree}`.cwd(directory.path).quiet()
      await $`git checkout --conflict=merge -- arena-result.txt`.cwd(directory.path).quiet()

      turn.state = "application_failed"
      turn.resolution = { kind: "vote", vote: "a", appliedSide: "a" }
      turn.vote = "a"
      turn.appliedSide = "a"
      turn.resultingCanonicalSHA = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
      turn.gitApplication = {
        state: "conflicted",
        reason: "Resolve the checkout's Git conflicts, then retry the Arena resolution.",
        resultCommit: winner.finalCommit,
        conflicts: ["arena-result.txt"],
        baseCommit: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
      }
      setStoreForTest(memory.restart())

      const recovered = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      // "Not blocked" is the claim, not "idle". A parked promotion holds the chat on its own turn
      // and stays there; what changed is that the gates let it take prompts while it waits.
      expect(recovered.chat.status).not.toBe("blocked")
      // The turn stays parked on its markers, like one this daemon parked itself.
      expect(recovered.turn?.state).toBe("application_failed")
      expect(recovered.turn?.gitApplication?.state).toBe("conflicted")
      expect(await Bun.file(`${directory.path}/arena-result.txt`).text()).toContain("<<<<<<<")
      // The unmerged index the older daemon left is settled on sight. Nothing downstream expects
      // one, and the markers it materializes are the same markers that were already there.
      const status = (await $`git status --short`.cwd(directory.path).quiet().text()).trim()
      expect(status).toContain("arena-result.txt")
      expect(status.startsWith("U") || status.at(1) === "U").toBe(false)

      // And it finishes the ordinary way: edit the markers out, retry, done.
      await Bun.write(`${directory.path}/arena-result.txt`, "resolved version\n")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry-resolution`, { method: "POST", headers, body: "{}" }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      expect((await memory.store.turn(turnID))?.gitApplication?.state).toBe("applied")
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("ready")
    } finally {
      router.restore()
    }
  }, 30_000)

  test("installs the winning contestant's real commit chain and residual Git state", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure commit promotion fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const command = (ordinal: number) =>
      `printf 'committed ${ordinal}\\n' > committed.txt; git add committed.txt; git commit -m 'contestant ${ordinal}'; git commit --allow-empty -m 'contestant empty ${ordinal}'; printf 'unstaged ${ordinal}\\n' >> committed.txt; printf 'staged ${ordinal}\\n' > residual-staged.txt; git add residual-staged.txt; printf 'untracked ${ordinal}\\n' > residual-untracked.txt`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(1), 2: command(2) },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena commit promotion" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Commit the result and leave the remaining state intact." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted commit turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(turnID)
      const winner = runs.find((run) => run.side === "a")
      if (!winner?.agentCommit || !winner.finalCommit) throw new Error("Arena did not capture the commit chain")
      expect(winner.agentCommits).toHaveLength(2)
      expect(winner.fullyCommitted).toBe(false)

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(winner.agentCommit)
      expect((await memory.store.turn(turnID))?.resultingCanonicalSHA).toBe(winner.agentCommit)
      expect(
        (await $`git rev-list --reverse ${winner.agentCommits![0]}^..HEAD`.cwd(directory.path).quiet().text())
          .trim()
          .split("\n"),
      ).toEqual(winner.agentCommits)
      const status = await $`git status --short`.cwd(directory.path).quiet().text()
      expect(status).toContain(" M committed.txt")
      expect(status).toContain("A  residual-staged.txt")
      expect(status).toContain("?? residual-untracked.txt")
      expect(await $`git log -2 --format=%s`.cwd(directory.path).quiet().text()).not.toContain("Arena")
      expect(
        (
          await $`git rev-parse ${winner.permanentRef!.replace(/\/a$/, "/selected")}`.cwd(directory.path).quiet().text()
        ).trim(),
      ).toBe(winner.finalCommit)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("applies a winner to the current descendant branch and keeps the chat ready", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure changed branch fixture"`.cwd(directory.path).quiet()
    const sourceBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command = (ordinal: number) =>
      `printf 'winner ${ordinal}\\n' > winner.txt; git add winner.txt; git commit -m 'winner ${ordinal}'`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(1), 2: command(2) },
    })
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena changed public branch" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Commit a winner before the public branch changes." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return a changed branch turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")

      const currentBranch = "fix/other-session"
      await $`git switch -c ${currentBranch}`.cwd(directory.path).quiet()
      await writeFile(`${directory.path}/other-session.txt`, "other session\n")
      await $`git add other-session.txt && git commit -m "other session"`.cwd(directory.path).quiet()
      const currentHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      expect((await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()).toBe(currentBranch)
      expect(
        (await $`git merge-base --is-ancestor ${currentHead} HEAD`.cwd(directory.path).quiet().nothrow()).exitCode,
      ).toBe(0)
      expect(await Bun.file(`${directory.path}/winner.txt`).text()).toMatch(/^winner [12]\n$/)
      expect(await memory.store.chat(attached.chat.id)).toMatchObject({
        status: "ready",
        arenaBranch: currentBranch,
        canonicalCheckout: { branch: currentBranch, detached: false },
      })
      expect(sourceBranch).not.toBe(currentBranch)

      const continued = await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "Continue on the current branch." }),
      })
      expect(continued.status).toBe(200)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("adopts a winning contestant's newly created branch", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure branch promotion fixture"`.cwd(directory.path).quiet()
    const sourceBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    const sourceHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command = (ordinal: number) =>
      `git switch -c arena-winner-${ordinal}; printf 'committed ${ordinal}\\n' > branch-result.txt; git add branch-result.txt; git commit -m 'branch winner ${ordinal}'; printf 'unstaged ${ordinal}\\n' >> branch-result.txt; printf 'staged ${ordinal}\\n' > branch-staged.txt; git add branch-staged.txt; printf 'untracked ${ordinal}\\n' > branch-untracked.txt`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(1), 2: command(2) },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena branch promotion" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create and switch to a new branch for the result." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted branch turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(turnID)
      const winner = runs.find((run) => run.side === "a")
      if (!winner?.agentCommit || !winner.finalBranch) {
        throw new Error("Arena did not capture the branch winner commit")
      }
      const winningBranch = winner.finalBranch
      expect(winner).toMatchObject({
        branchAtRun: sourceBranch,
        branchChanged: true,
        applicability: "applicable",
      })
      expect(winningBranch).toMatch(/^arena-winner-[12]$/)

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      expect((await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()).toBe(winningBranch)
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(winner.agentCommit)
      expect((await $`git rev-parse ${sourceBranch}`.cwd(directory.path).quiet().text()).trim()).toBe(sourceHead)
      const status = await $`git status --short`.cwd(directory.path).quiet().text()
      expect(status).toContain(" M branch-result.txt")
      expect(status).toContain("A  branch-staged.txt")
      expect(status).toContain("?? branch-untracked.txt")
      expect(await memory.store.chat(attached.chat.id)).toMatchObject({
        arenaBranch: winningBranch,
        canonicalCheckout: { branch: winningBranch, detached: false },
      })
    } finally {
      router.restore()
    }
  }, 30_000)

  test("mirrors canonical branches and origin into each contestant", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure mirror fixture"`.cwd(directory.path).quiet()
    await $`git branch arena-main HEAD`.cwd(directory.path).quiet()
    await $`git remote add origin https://example.invalid/mirror.git`.cwd(directory.path).quiet()
    const mainTip = (await $`git rev-parse arena-main`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command = () => `git rev-parse arena-main > mirrored.txt; git config --get remote.origin.url > origin.txt`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(), 2: command() },
    })
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena mirror" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Record the mirrored branch and origin." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted mirror turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      expect((await fs.readFile(`${directory.path}/mirrored.txt`, "utf8")).trim()).toBe(mainTip)
      expect((await fs.readFile(`${directory.path}/origin.txt`, "utf8")).trim()).toBe(
        "https://example.invalid/mirror.git",
      )
    } finally {
      router.restore()
    }
  }, 30_000)

  test("promotes a winner that merged into an existing branch and switches the chat to it", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure existing branch fixture"`.cwd(directory.path).quiet()
    await $`git branch arena-main HEAD`.cwd(directory.path).quiet()
    const mainTip = (await $`git rev-parse arena-main`.cwd(directory.path).quiet().text()).trim()
    await fs.writeFile(`${directory.path}/feature.txt`, "feature\n", "utf8")
    await $`git add feature.txt`.cwd(directory.path).quiet()
    await $`git commit -m "feature work"`.cwd(directory.path).quiet()
    const sourceBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    const sourceHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command = () => `git checkout arena-main && git merge --no-ff --no-edit ${sourceBranch}`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(), 2: command() },
    })
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena merge into main" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Merge this into main." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted merge turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(turnID)
      const winner = runs.find((run) => run.side === "a")
      if (!winner?.rawHead) throw new Error("Arena did not capture the merge winner")
      expect(winner).toMatchObject({
        branchAtRun: sourceBranch,
        finalBranch: "arena-main",
        branchChanged: true,
        applicability: "applicable",
      })

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      expect((await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()).toBe("arena-main")
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(winner.rawHead)
      expect((await $`git rev-parse HEAD^`.cwd(directory.path).quiet().text()).trim()).toBe(mainTip)
      expect((await $`git rev-parse HEAD^2`.cwd(directory.path).quiet().text()).trim()).toBe(sourceHead)
      expect((await $`git rev-parse ${sourceBranch}`.cwd(directory.path).quiet().text()).trim()).toBe(sourceHead)
      // The promotion leaves only the permanent battle refs behind; every transient ref is gone.
      const battleRefs = (
        await $`git for-each-ref --format="%(refname)" refs/battles/`.cwd(directory.path).quiet().text()
      )
        .trim()
        .split("\n")
        .filter(Boolean)
      expect(battleRefs.length).toBeGreaterThan(0)
      expect(battleRefs.filter((ref) => /-safety|-target-tip|-target-existing/.test(ref))).toEqual([])
      const chat = await memory.store.chat(attached.chat.id)
      expect(chat).toMatchObject({
        arenaBranch: "arena-main",
        canonicalCheckout: { branch: "arena-main", detached: false },
      })
      expect(chat?.currentCanonicalSHA).toBe(winner.rawHead)
      // The next turn freezes from the target branch, not the branch the chat started on.
      const completed = await memory.store.turn(turnID)
      if (completed?.warmPreparation?.state === "ready") {
        expect(completed.warmPreparation.worktrees.a?.branch).toBe("arena-main")
      }
    } finally {
      router.restore()
    }
  }, 30_000)

  test("carries a branch and a tag the winner moved and left into the checkout", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure carry-over fixture"`.cwd(directory.path).quiet()
    await $`git branch arena-main HEAD`.cwd(directory.path).quiet()
    const mainTip = (await $`git rev-parse arena-main`.cwd(directory.path).quiet().text()).trim()
    const sourceBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    const sourceHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    const memory = memoryStore()
    const command = () =>
      `git checkout -q arena-main && printf 'main\\n' > on-main.txt && git add on-main.txt && git commit -q -m "on main" && git tag -a v9 -m v9 && git checkout -q ${sourceBranch}`
    const router = installOpenRouterStub({
      contestantCommands: { 1: command(), 2: command() },
    })
    process.env.OPENCODE_ARENA = "1"
    process.env.OPENROUTER_API_KEY = "test-openrouter-key"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena carry over" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Commit and tag on main, then come back." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted carry-over turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(turnID)
      const winner = runs.find((run) => run.side === "a")
      if (!winner?.refChanges) throw new Error("Arena did not record the winner's ref changes")
      expect(winner).toMatchObject({
        branchAtRun: sourceBranch,
        finalBranch: sourceBranch,
        branchChanged: false,
        applicability: "applicable",
      })
      const byRef = new Map(winner.refChanges.map((change) => [change.ref, change]))
      const main = byRef.get("refs/heads/arena-main")
      const tag = byRef.get("refs/tags/v9")
      if (!main?.after || !tag?.after) throw new Error("Arena did not record the moved branch and tag")
      expect(main.before).toBe(mainTip)
      expect(tag.before).toBeUndefined()
      expect(winner.refChanges).toHaveLength(2)

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      // The chat stays on its branch; the branch and tag the winner moved and left came along.
      expect((await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()).toBe(sourceBranch)
      expect((await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()).toBe(sourceHead)
      expect((await $`git rev-parse arena-main`.cwd(directory.path).quiet().text()).trim()).toBe(main.after)
      expect((await $`git rev-parse arena-main^`.cwd(directory.path).quiet().text()).trim()).toBe(mainTip)
      expect((await $`git rev-parse refs/tags/v9`.cwd(directory.path).quiet().text()).trim()).toBe(tag.after)
      expect((await $`git cat-file -t refs/tags/v9`.cwd(directory.path).quiet().text()).trim()).toBe("tag")
      const completed = await memory.store.turn(turnID)
      expect(completed?.gitApplication).toMatchObject({
        state: "applied",
        refs: [
          { ref: "refs/heads/arena-main", action: "updated" },
          { ref: "refs/tags/v9", action: "created" },
        ],
      })
      // The stored prefix must still locate both objects after the vote.
      const importedRefs = (
        await $`git for-each-ref --format="%(refname) %(objectname)" ${winner.refChangesPrefix!}`
          .cwd(directory.path)
          .quiet()
          .text()
      )
        .trim()
        .split("\n")
        .sort()
      expect(importedRefs).toEqual([
        `${winner.refChangesPrefix}/heads/arena-main ${main.after}`,
        `${winner.refChangesPrefix}/tags/v9 ${tag.after}`,
      ])
    } finally {
      router.restore()
    }
  }, 30_000)

  test("binds concurrent chat resolution to each session's existing checkout", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure branch adoption fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    const headers = {
      "content-type": "application/json",
      "x-opencode-directory": directory.path,
    }
    const sourceBranch = (await $`git branch --show-current`.cwd(directory.path).quiet().text()).trim()
    const sourceHead = (await $`git rev-parse HEAD`.cwd(directory.path).quiet().text()).trim()
    const sourceA = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Arena canonical session A" }),
      }),
    )
    const sourceB = await json<{ id: string }>(
      await request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Arena canonical session B" }),
      }),
    )
    const [attachedA, repeatedA, attachedB] = await Promise.all([
      json<PublicSnapshot>(await request(`/arena/sessions/${sourceA.id}`, { headers })),
      json<PublicSnapshot>(await request(`/arena/sessions/${sourceA.id}`, { headers })),
      json<PublicSnapshot>(await request(`/arena/sessions/${sourceB.id}`, { headers })),
    ])
    const [chatA, chatB] = await Promise.all([
      memory.store.chat(attachedA.chat.id),
      memory.store.chat(attachedB.chat.id),
    ])
    if (!chatA || !chatB) throw new Error("Arena did not persist both canonical chats")

    expect(repeatedA.chat.id).toBe(attachedA.chat.id)
    expect(chatA.source).toEqual({ root: directory.path, branch: sourceBranch })
    expect(chatB.source).toEqual({ root: directory.path, branch: sourceBranch })
    expect(chatA.repository.root).toBe(directory.path)
    expect(chatB.repository.root).toBe(directory.path)
    expect(chatA.repository.branch).toBe(sourceBranch)
    expect(chatB.repository.branch).toBe(sourceBranch)
    expect(chatA.currentCanonicalSHA).toBe(sourceHead)
    expect(chatB.currentCanonicalSHA).toBe(sourceHead)
  }, 30_000)

  test.each(["snapshot", "stream"])(
    "records the %s account as the chat's owner and never transfers it",
    async (transport) => {
      await using directory = await tmpdir({
        git: true,
        config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
      })
      await $`git add opencode.json`.cwd(directory.path).quiet()
      await $`git commit -m "test: configure ownership fixture"`.cwd(directory.path).quiet()
      const memory = memoryStore()
      process.env.OPENCODE_ARENA = "1"
      setStoreForTest(memory.store)

      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const attach = async (sessionID: string, userID?: string) => {
        const query = userID ? `?userID=${encodeURIComponent(userID)}` : ""
        const path = `/arena/sessions/${sessionID}${transport === "stream" ? "/stream" : ""}${query}`
        if (transport === "snapshot") return json<PublicSnapshot>(await request(path, { headers }))
        await using watched = await observeArenaStream(await request(path, { headers }))
        const frame = await watched.until((value) => value.kind === "snapshot")
        if (frame.kind !== "snapshot") throw new Error("Missing ownership snapshot")
        return frame.snapshot
      }
      const unowned = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena unowned session" }),
        }),
      )
      const owned = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena owned session" }),
        }),
      )

      const attached = await attach(owned.id, "user-1")
      await attach(owned.id, "user-2")
      const anonymous = await attach(unowned.id)

      const [ownedChat, unownedChat] = await Promise.all([
        memory.store.chat(attached.chat.id),
        memory.store.chat(anonymous.chat.id),
      ])
      expect(ownedChat?.userId).toBe("user-1")
      expect(unownedChat?.userId).toBeUndefined()

      // A chat written before accounts existed takes the next resolver's account.
      const claimed = await attach(unowned.id, "user-3")
      expect((await memory.store.chat(claimed.chat.id))?.userId).toBe("user-3")
    },
    30_000,
  )

  test("rejects Battle when a canonical normal prompt was admitted first", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure normal admission fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 1, delayMs: 500 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Arena normal admission session",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const normal = request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "Reserve this canonical normal turn." }],
        }),
      })
      let earlyNormalResponse: Response | undefined
      void normal.then((response) => {
        earlyNormalResponse = response
      })
      while (router.contestantRequests.length === 0 && !earlyNormalResponse) await Bun.sleep(5)
      if (earlyNormalResponse) {
        throw new Error(
          `Normal prompt settled before reaching OpenRouter: ${earlyNormalResponse.status} ${await earlyNormalResponse.text()}`,
        )
      }
      const rating = await memory.store.latestSingleAgentRating(source.id)
      if (!rating) throw new Error("Arena did not assign a single-agent contestant")
      expect(router.contestantRequests[0]?.model).toBe(router.modelForAssignment(rating.assignment.assignmentID))

      const battle = await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "This battle must wait for normal execution." }),
      })
      expect(battle.status).toBeGreaterThanOrEqual(400)
      expect((await normal).status).toBe(200)
      expect((await memory.store.chat(attached.chat.id))?.status).toBe("ready")
    } finally {
      router.restore()
    }
  }, 30_000)

  for (const selectedSide of ["a", "b"] as const) {
    test(`keeps canceling an early ${selectedSide === "a" ? "B" : "A"} loser that has not registered its prompt yet`, async () => {
      await using directory = await tmpdir({
        git: true,
        config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
      })
      await $`git add opencode.json`.cwd(directory.path).quiet()
      await $`git commit -m "test: configure early selection fixture"`.cwd(directory.path).quiet()
      const store = await openLocalFixture()
      const router = installOpenRouterStub()
      const loserSide = selectedSide === "a" ? "b" : "a"
      const enteredLoser = Promise.withResolvers<void>()
      const releaseLoser = Promise.withResolvers<void>()
      const updateRun = store.updateRun.bind(store)
      let blocked = false
      store.updateRun = async (runID, patch) => {
        const run = await store.run(runID)
        if (!blocked && run?.side === loserSide && patch.startedAt) {
          blocked = true
          enteredLoser.resolve()
          await releaseLoser.promise
        }
        return updateRun(runID, patch)
      }
      process.env.OPENCODE_ARENA = "1"
      setStoreForTest(store)

      try {
        const headers = {
          "content-type": "application/json",
          "x-opencode-directory": directory.path,
        }
        const source = await startLocalSession(directory.path, headers)
        const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
        const admitted = await json<PublicSnapshot>(
          await request(`/arena/chats/${attached.chat.id}/turns`, {
            method: "POST",
            headers,
            body: JSON.stringify({ prompt: "Create an early selected result." }),
          }),
        )
        const turnID = admitted.turn?.id
        if (!turnID) throw new Error("Arena did not return an admitted early-selection turn")
        await enteredLoser.promise
        const winner = await waitForSelectableRun(store, turnID, selectedSide)

        const early = await json<PublicSnapshot>(
          await request(`/arena/turns/${turnID}/vote`, {
            method: "POST",
            headers,
            body: JSON.stringify({ vote: selectedSide, context: { revision: 0, early: true } }),
          }),
        )
        expect(early.turn?.state).toBe("early_selected")
        releaseLoser.resolve()

        const complete = await waitForTurn(store, turnID, "complete")
        const runs = await store.runsForTurn(turnID)
        const loser = runs.find((run) => run.side === loserSide)
        expect(complete.selectedEarly).toBe(true)
        expect(winner.durationMs).toBeTypeOf("number")
        expect(loser?.runState).toBe("stopped")
        expect(loser?.durationMs).toBeNull()
        expect(new Set(router.contestantRequests.map((item) => item.model))).toEqual(
          new Set([router.modelForAssignment(winner.assignment.assignmentID)]),
        )
      } finally {
        releaseLoser.resolve()
        router.restore()
      }
    }, 30_000)
  }

  test("serves a stopped-battle diff when contestants lack finalized results", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure stopped battle fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 750 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Stopped Arena diff",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create results that will be stopped." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted stopped turn")
      await waitForTurn(memory.store, turnID, "running")

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop`, {
          method: "POST",
          headers,
        }),
      )
      const stopped = await waitForTurn(memory.store, turnID, "awaiting_stop_resolution")
      const runs = memory.runs.values.filter((item) => item.turnID === turnID)
      const a = runs.find((run) => run.side === "a")
      const b = runs.find((run) => run.side === "b")
      if (!a?.finalCommit || !a.permanentRef || !b?.finalCommit) {
        throw new Error("Arena did not finalize both stopped results before the diff fixture mutation")
      }
      const aCommit = a.finalCommit
      const aRef = a.permanentRef
      delete (b as Mutable).finalCommit
      delete (b as Mutable).finalTree
      delete (b as Mutable).permanentRef

      type Diff = {
        baseCommit: string
        a: { commit: string; ref?: string }
        b: { commit: string; ref?: string }
        treesEqual: boolean
        files: { file: string; status: string }[]
      }
      const partial = await json<Diff>(await request(`/arena/turns/${turnID}/diff`, { headers }))
      expect(partial).toMatchObject({
        baseCommit: stopped.frozenBaseSHA,
        a: { commit: aCommit, ref: aRef },
        b: { commit: stopped.frozenBaseSHA },
      })
      expect(partial.b.ref).toBeUndefined()
      // The missing side is the base itself, so every file is A's alone and nothing conflicts.
      expect(partial.files.length).toBeGreaterThan(0)
      expect(partial.files.every((file) => file.status === "only_a")).toBe(true)
      const first = partial.files[0]!.file
      const read = await json<{ file: { file: string; a?: { missing: boolean } }; divergence: { status: string } }>(
        await request(`/arena/turns/${turnID}/diff/file?${new URLSearchParams({ path: first })}`, { headers }),
      )
      expect(read.file.file).toBe(first)
      expect(read.file.a?.missing).toBe(false)
      expect(read.divergence.status).toBe("only_a")

      delete (a as Mutable).finalCommit
      delete (a as Mutable).finalTree
      delete (a as Mutable).permanentRef
      const diff = await json<Diff>(await request(`/arena/turns/${turnID}/diff`, { headers }))
      expect(diff).toMatchObject({
        baseCommit: stopped.frozenBaseSHA,
        a: { commit: stopped.frozenBaseSHA },
        b: { commit: stopped.frozenBaseSHA },
        treesEqual: true,
        files: [],
      })
      expect(diff.a.ref).toBeUndefined()
      expect(diff.b.ref).toBeUndefined()

      const discarded = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/stop-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({ revision: 0, resolution: "discard" }),
        }),
      )
      expect(discarded.turn?.state).toBe("discarded")
      expect(discarded.turn?.resolution).toEqual({ kind: "stopped", resolution: "discard" })
      expect(discarded.turn?.comparisonState).toBe("skipped")
    } finally {
      router.restore()
    }
  }, 30_000)

  test("finishes a Keep a restart cut off before it left the stopped state", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure interrupted keep fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ delayedOrdinal: 2, delayMs: 750 })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Interrupted Keep",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create results that will be stopped and kept." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted stopped turn")
      await waitForTurn(memory.store, turnID, "running")
      await json<PublicSnapshot>(await request(`/arena/turns/${turnID}/stop`, { method: "POST", headers }))
      await waitForTurn(memory.store, turnID, "awaiting_stop_resolution")
      const a = memory.runs.values.find((run) => run.turnID === turnID && run.side === "a")
      if (!a?.finalCommit) throw new Error("Arena did not finalize the stopped A result")

      // What Keep records before its background promotion moves the turn on; the process stops there.
      const stopped = await memory.store.turn(turnID)
      if (!stopped) throw new Error("Arena lost the stopped turn")
      const revealed = await AssignmentClient.resolveAssignments("battle", turnID, "select:a")
      const model = (side: "a" | "b") =>
        revealed.assignments.find((item) => item.assignmentID === stopped.placement[side].assignmentID)!.model
      const recorded = await memory.store.recordResolution({
        turnID,
        resolution: stoppedResolution("apply_a"),
        appliedSide: "a",
        models: { a: model("a"), b: model("b") },
        expectedState: "awaiting_stop_resolution",
        at: new Date(),
      })
      expect(recorded.recorded).toBe(true)
      const refused = await request(`/arena/turns/${turnID}/stop-resolution`, {
        method: "POST",
        headers,
        body: JSON.stringify({ revision: 0, resolution: "apply_a" }),
      })
      expect((await json<PublicSnapshot>(refused)).turn?.state).toBe("awaiting_stop_resolution")

      setStoreForTest(memory.restart())
      const recovered = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      expect(recovered.turn?.state).toBe("complete")
      expect(recovered.chat.status).toBe("ready")
      expect((await $`git rev-parse HEAD^{tree}`.cwd(directory.path).text()).trim()).toBe(a.finalTree)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("diffs the finished side against the base while the other side is still working", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure partial diff fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Partial Arena diff",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create results to review one at a time." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted partial diff turn")
      const finished = await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = memory.runs.values.filter((item) => item.turnID === turnID)
      const a = runs.find((run) => run.side === "a")
      const b = runs.find((run) => run.side === "b")
      if (!a?.finalCommit || !a.permanentRef || !b?.finalCommit) {
        throw new Error("Arena did not finalize both results before the diff fixture mutation")
      }
      // Wind the turn back to one finished side: B is working again after a reply, which keeps
      // its last result's commit on the run.
      const turn = memory.turns.values.find((item) => item._id === turnID) as Mutable
      turn.state = "running"
      ;(b as Mutable).runState = "pending"

      type Diff = {
        baseCommit: string
        a: { commit: string; ref?: string }
        b: { commit: string; ref?: string }
        files: { file: string; status: string }[]
      }
      const partial = await json<Diff>(await request(`/arena/turns/${turnID}/diff`, { headers }))
      expect(partial).toMatchObject({
        baseCommit: finished.frozenBaseSHA,
        a: { commit: a.finalCommit, ref: a.permanentRef },
        b: { commit: finished.frozenBaseSHA },
      })
      expect(partial.b.ref).toBeUndefined()
      // B stands in as the base, so every file is A's alone and nothing conflicts.
      expect(partial.files.length).toBeGreaterThan(0)
      expect(partial.files.every((file) => file.status === "only_a")).toBe(true)
      // Each file's contents are read on their own, from the same stand-in.
      const first = partial.files[0]!.file
      const read = await json<{ file: { file: string }; divergence: { status: string } }>(
        await request(`/arena/turns/${turnID}/diff/file?${new URLSearchParams({ path: first })}`, { headers }),
      )
      expect(read.file.file).toBe(first)
      expect(read.divergence.status).toBe("only_a")
      ;(a as Mutable).runState = "pending"
      const neither = await request(`/arena/turns/${turnID}/diff`, { headers })
      expect(neither.ok).toBe(false)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("makes a finalized empty contestant result selectable", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure empty arena result fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub({ emptyOrdinals: [1] })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Empty Arena result",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "A service-only result should still be selectable." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted empty-result turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const result = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      const empty = result.runs.find((run) => run.diff?.files === 0)
      const changed = result.runs.find((run) => (run.diff?.files ?? 0) > 0)

      expect(empty?.selectable).toBe(true)
      expect(changed?.selectable).toBe(true)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("runs battles, accepts a randomized normal contestant turn, and continues battling", async () => {
    await using directory = await tmpdir({
      git: true,
      config: {
        formatter: false,
        lsp: false,
        tool_output: { max_bytes: TOOL_OUTPUT_DISPLAY_CAP, max_lines: 1_000 },
        watcher: { ignore: [".git"] },
      },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    await using arenaDirectory = await tmpdir()
    let store = await connectLocalStore({ directory: arenaDirectory.path })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Arena canonical session",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(attached.chat.status).toBe("ready")
      expect(attached.chat.canonicalSessionID).toBe(source.id)
      const chat = await store.chat(attached.chat.id)
      if (!chat) throw new Error("Arena did not persist the isolated chat")
      const canonical = chat.repository.root

      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            prompt: "Create a distinct result file.",
            participantID: "cid_test-participant",
          }),
        }),
      )
      const firstTurnID = admitted.turn?.id
      if (!firstTurnID) throw new Error("Arena did not return an admitted turn")
      const first = await waitForTurn(store, firstTurnID, "awaiting_vote")
      const firstRuns = await store.runsForTurn(firstTurnID)
      expect(new Set(router.contestantRequests.map((request) => request.model)).size).toBe(2)
      expect(
        router.contestantRequests.every((request) =>
          request.messages?.some((message) =>
            typeof message.content === "string"
              ? message.content.includes(CONTESTANT_WORKTREE_INSTRUCTION)
              : message.content?.some((part) => part.text?.includes(CONTESTANT_WORKTREE_INSTRUCTION)),
          ),
        ),
      ).toBe(true)
      const beforeVote = await json<PublicSnapshot>(await request(`/arena/turns/${firstTurnID}`, { headers }))
      expect(beforeVote.turn?.canVote).toBe(true)
      expect(beforeVote.turn?.revealed).toBe(false)
      expect(beforeVote.turn?.identities).toBeUndefined()
      expect(beforeVote.runs.every((run) => run.identity === undefined)).toBe(true)
      expect(beforeVote.runs.every((run) => (run.messages?.length ?? 0) > 0)).toBe(true)
      const hydrated = JSON.stringify(beforeVote.runs)
      for (const placement of Object.values(first.placement)) {
        expect(hydrated).not.toContain(placement.assignmentID)
      }
      expect(JSON.stringify(first)).not.toContain("routingToken")
      expect(first.placement.a.assignmentID).not.toBe(first.placement.b.assignmentID)

      expect(firstRuns).toHaveLength(2)
      const malformed = firstRuns[0]!
      const originalSessionID = malformed.rootSessionID
      let degraded: PublicSnapshot
      try {
        await store.runs.updateOne({ _id: malformed._id }, { $set: { rootSessionID: "malformed-session-id" } })
        degraded = await json<PublicSnapshot>(await request(`/arena/turns/${firstTurnID}`, { headers }))
      } finally {
        await store.runs.updateOne({ _id: malformed._id }, { $set: { rootSessionID: originalSessionID } })
      }
      const malformedIndex = degraded.runs.findIndex((run) => run.id === malformed._id)
      expect(malformedIndex).toBeGreaterThanOrEqual(0)
      expect(degraded.runs[malformedIndex]?.messages).toBeUndefined()
      expect(
        degraded.runs.filter((_, index) => index !== malformedIndex).every((run) => (run.messages?.length ?? 0) > 0),
      ).toBe(true)
      const degradedJSON = JSON.stringify(degraded.runs)
      for (const placement of Object.values(first.placement)) {
        expect(degradedJSON).not.toContain(placement.assignmentID)
      }
      expect(firstRuns.map((run) => run.runState)).toEqual(["complete", "complete"])
      expect(firstRuns.every((run) => typeof run.durationMs === "number" && run.durationMs >= 0)).toBe(true)
      expect(firstRuns.every((run) => run.applicability === "applicable")).toBe(true)
      expect(firstRuns.every((run) => run.finalCommit && run.permanentRef && run.archiveComplete)).toBe(true)
      expect(firstRuns[0]?.finalTree).not.toBe(firstRuns[1]?.finalTree)
      expect(await Promise.all(firstRuns.map((run) => exists(run.worktree)))).toEqual([true, true])

      const winner = firstRuns.find((run) => run.side === "a")!
      const loser = firstRuns.find((run) => run.side === "b")!
      const acknowledged = await json<PublicSnapshot>(
        await request(`/arena/turns/${firstTurnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "tie", participantID: "cid_test-participant" }),
        }),
      )
      expect(acknowledged.turn?.state).toBe("applying")
      expect(acknowledged.turn?.revealed).toBe(true)
      await waitForTurn(store, firstTurnID, "complete")
      const voted = await json<PublicSnapshot>(await request(`/arena/turns/${firstTurnID}`, { headers }))
      expect(voted.turn?.state).toBe("complete")
      expect(voted.turn?.vote).toBe("tie")
      expect(voted.turn?.appliedSide).toBe("a")
      expect((await store.turn(firstTurnID))?.selectedEarly).toBe(false)
      expect((await store.turn(firstTurnID))?.participantID).toBe("cid_test-participant")
      expect((await store.turn(firstTurnID))?.voteParticipantID).toBe("cid_test-participant")
      expect(voted.turn?.revealed).toBe(true)
      expect(voted.turn?.identities?.a.name).not.toBe(voted.turn?.identities?.b.name)
      expect(voted.runs.every((run) => run.identity !== undefined)).toBe(true)
      const persistedVoted = await store.turn(firstTurnID)
      expect(persistedVoted?.placement.a.model).toBe(voted.turn?.identities?.a.name)
      expect(persistedVoted?.placement.b.model).toBe(voted.turn?.identities?.b.name)
      const retained = await json<PublicSnapshot>(await request(`/arena/turns/${firstTurnID}`, { headers }))
      expect(retained.runs.every((run) => (run.messages?.length ?? 0) > 0)).toBe(true)
      // The canonical session is established once and never swapped for the winner's: the winner's
      // messages are grafted onto it instead, so it outlives every contestant worktree.
      expect(voted.chat.canonicalSessionID).toBe(source.id)
      expect((await store.turn(firstTurnID))?.canonicalUserMessageID).toBeTruthy()
      // The battle's rows end at the last message the graft copied, not at the next user message.
      const grafted = await json<Array<{ readonly info: { readonly id: string } }>>(
        await request(`/session/${source.id}/message`, { headers }),
      )
      expect((await store.turn(firstTurnID))?.canonicalLastMessageID).toBe(grafted.at(-1)?.info.id)
      // The winner stays live through the next-send boundary. The loser lets go of its worktree at
      // once, and the next pair's warm-up adopts it: it leaves its generation's path for the next.
      await waitForRemoved(firstRuns.find((run) => run.side !== "a")!.worktree)
      expect(await Promise.all(firstRuns.map((run) => exists(run.worktree)))).toEqual([true, false])
      expect((await store.run(loser._id))?.worktreeRemovedAt).toBeTruthy()
      expect((await store.run(winner._id))?.worktreeRemovedAt).toBeUndefined()

      const resolved = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      expect(resolved.chat.id).toBe(attached.chat.id)
      // The resolve before a send carries the controls; reading the chat brings both archived threads.
      const archived = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      expect(archived.runs.every((run) => (run.messages?.length ?? 0) > 0)).toBe(true)
      expect(archived.runs.every((run) => Object.values(run.parts ?? {}).flat().length > 0)).toBe(true)
      const normalRequestBoundary = router.contestantRequests.length
      const normal = await request(`/session/${source.id}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [
            {
              type: "text",
              text: `Handle this turn without a battle in ${canonical}/normal-result.txt.`,
            },
          ],
        }),
      })
      expect(normal.status).toBe(200)
      const rating = await store.latestSingleAgentRating(source.id)
      if (!rating) throw new Error("Arena did not assign a single-agent contestant")
      expect(router.contestantRequests.slice(normalRequestBoundary).map((request) => request.model)).toContain(
        router.modelForAssignment(rating.assignment.assignmentID),
      )
      const normalHead = (await $`git rev-parse HEAD`.cwd(canonical).quiet().text()).trim()
      expect(await Bun.file(`${canonical}/normal-result.txt`).text()).toBe("normal contestant result\n")
      const requestBoundary = router.contestantRequests.length
      await store.close()
      store = await connectLocalStore({ directory: arenaDirectory.path })
      setStoreForTest(store)
      const continued = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            prompt: `Continue from the selected result at ${canonical}/normal-result.txt.`,
          }),
        }),
      )
      const secondTurnID = continued.turn?.id
      if (!secondTurnID) throw new Error("Arena did not return a continuation turn")
      const second = await waitForTurn(store, secondTurnID, "awaiting_vote")
      expect(second.turnIndex).toBe(1)
      expect(second.sourceCanonicalSessionID).toBe(source.id)
      expect(second.baseSnapshot?.canonicalHead).toBe(normalHead)
      expect(second.frozenBaseSHA).not.toBe(normalHead)
      const secondRuns = await store.runsForTurn(secondTurnID)
      const continuationRequests = router.contestantRequests.slice(requestBoundary)
      expect(continuationRequests.length).toBeGreaterThanOrEqual(2)
      expect(
        continuationRequests.every((request) => !JSON.stringify(request).includes(`${canonical}/normal-result.txt`)),
      ).toBe(true)
      expect(
        continuationRequests.every((request) =>
          secondRuns.some((run) => JSON.stringify(request).includes(`${run.worktree}/normal-result.txt`)),
        ),
      ).toBe(true)
      await json<PublicSnapshot>(
        await request(`/arena/turns/${secondTurnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "tie" }),
        }),
      )
      await waitForTurn(store, secondTurnID, "complete")
      await waitForReadyChat(store, attached.chat.id)
      const completed = await json<PublicSnapshot>(await request(`/arena/turns/${secondTurnID}`, { headers }))
      expect(completed.turn?.state).toBe("complete")

      expect(await $`git rev-parse HEAD`.cwd(canonical).text()).toContain(completed.chat.canonicalSHA)
      expect(await $`git rev-parse ${winner.permanentRef!}`.cwd(directory.path).text()).toContain(winner.finalCommit!)
      expect(await $`git rev-parse ${loser.permanentRef!}`.cwd(directory.path).text()).toContain(loser.finalCommit!)

      const admittedOnly = await request(`/session/${completed.chat.canonicalSessionID}/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent: "build",
          messageID: MessageID.ascending(),
          noReply: true,
          model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4-flash" },
          parts: [{ type: "text", text: "Admit this normal turn without running it." }],
        }),
      })
      expect(admittedOnly.status).toBe(200)
      // The test server exposes the response as a stream. Consume it before
      // mutating the same repository outside the request lifecycle.
      await admittedOnly.text()
      await Bun.write(`${canonical}/external-change.txt`, "external change\n")
      await $`git add external-change.txt`.cwd(canonical).quiet()
      await $`git commit -m "test: external change"`.cwd(canonical).quiet()
      const rejected = await request(`/arena/chats/${attached.chat.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "Do not accept an unrelated commit as a normal turn." }),
      })
      expect(rejected.status).toBeGreaterThanOrEqual(400)

      const turns = await store.turns.find().toArray()
      const runs = await store.runs.find().toArray()
      const generations = await store.generations.find().toArray()
      const events = await store.events.find().toArray()
      const sessionArchives = await store.sessionArchives.find().toArray()
      const artifacts = await store.artifacts.find().toArray()
      const comparisons = await store.comparisons.find().toArray()
      expect(turns).toHaveLength(2)
      expect(runs).toHaveLength(4)
      expect(generations.length).toBeGreaterThanOrEqual(6)
      expect(events.length).toBeGreaterThan(0)
      expect(events.some((event) => event.coalesced)).toBe(true)
      expect(sessionArchives).toHaveLength(4)
      expect(artifacts.some((artifact) => artifact.kind === "transcript")).toBe(true)
      expect(artifacts.some((artifact) => artifact.kind === "generation_request")).toBe(true)
      // A truncated tool output is not copied: the transcript keeps what the agent saw.
      expect(artifacts.some((artifact) => artifact.kind === "tool_output")).toBe(false)
      expect(comparisons.length).toBeGreaterThanOrEqual(1)
      expect(router.calls.size).toBeGreaterThanOrEqual(2)
    } finally {
      router.restore()
      await store.close()
    }
  }, 30_000)

  test("observes a replaced test Store without leaking the previous Arena state", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
    process.env.OPENCODE_ARENA = "1"
    const first = memoryStore()
    setStoreForTest(first.store)

    const sourceA = await json<{ id: string }>(
      await Server.Default().app.request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "First Store" }),
      }),
    )
    const attachedA = await json<PublicSnapshot>(
      await Server.Default().app.request(`/arena/sessions/${sourceA.id}`, { headers }),
    )

    const second = memoryStore()
    setStoreForTest(second.store)
    const sourceB = await json<{ id: string }>(
      await Server.Default().app.request("/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Second Store" }),
      }),
    )
    const attachedB = await json<PublicSnapshot>(
      await Server.Default().app.request(`/arena/sessions/${sourceB.id}`, { headers }),
    )

    expect(first.chats.values.map((chat) => chat._id)).toEqual([attachedA.chat.id])
    expect(second.chats.values.map((chat) => chat._id)).toEqual([attachedB.chat.id])
    expect(attachedB.chat.id).not.toBe(attachedA.chat.id)
  })

  test("keeps both outcomes intact until a missing transcript archive can be retained", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena archive invariant" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const chat = await memory.store.chat(attached.chat.id)
      if (!chat) throw new Error("Arena did not persist the isolated chat")
      const canonical = chat.repository.root
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create a retained result." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      const runs = await memory.store.runsForTurn(turnID)
      const missing = runs[0]
      if (!missing?.transcriptArchiveID) throw new Error("Arena did not archive the first result")
      await memory.sessionArchives.deleteOne({ _id: missing.transcriptArchiveID })
      missing.archiveComplete = undefined
      missing.transcriptArchiveID = undefined
      const saveSessionArchive = memory.store.saveSessionArchive.bind(memory.store)
      let failArchives = true
      memory.store.saveSessionArchive = (archive) =>
        failArchives && archive.runID === missing._id
          ? Promise.reject(new Error("injected transcript archive failure"))
          : saveSessionArchive(archive)

      const head = (await $`git rev-parse HEAD`.cwd(canonical).quiet().text()).trim()
      const acknowledged = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      expect(acknowledged.turn?.state).toBe("applying")
      await waitForTurn(memory.store, turnID, "application_failed")
      const unchanged = await memory.store.turn(turnID)
      expect(unchanged?.resolution).toEqual({ kind: "vote", vote: "a", appliedSide: "a" })
      expect((await $`git rev-parse HEAD`.cwd(canonical).quiet().text()).trim()).toBe(head)
      expect(await Promise.all(runs.map((run) => exists(run.worktree)))).toEqual([true, true])
      expect(
        await Promise.all(runs.map((run) => $`git rev-parse ${run.permanentRef!}`.cwd(directory.path).quiet().text())),
      ).toEqual(runs.map((run) => `${run.finalCommit}\n`))
      expect(
        await Promise.all(runs.map(async (run) => (await request(`/session/${run.rootSessionID}`, { headers })).ok)),
      ).toEqual([true, true])

      await using streamed = await observeArenaStream(await request(`/arena/sessions/${source.id}/stream`, { headers }))
      await streamed.until((frame) => frame.kind === "snapshot")
      failArchives = false
      const retried = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/retry-resolution`, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        }),
      )
      expect(["applying", "canonicalizing", "cleanup_pending", "complete"]).toContain(retried.turn?.state)
      await waitForTurn(memory.store, turnID, "complete")
      expect((await memory.store.run(missing._id))?.archiveComplete).toBe(true)
      await streamed.until(
        (frame) =>
          frame.kind === "changes" &&
          frame.changes.some((change) => change.kind === "state" && change.snapshot.turn?.state === "complete"),
      )
      expect(streamed.frames.filter((frame) => frame.kind === "snapshot")).toHaveLength(1)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("retries failed startup recovery and repairs both application completion crash points", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena recovery invariant" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create a recoverable result." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote")
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      await waitForTurn(memory.store, turnID, "complete")
      const chat = memory.chats.values.find((item) => item._id === attached.chat.id)
      const turn = memory.turns.values.find((item) => item._id === turnID)
      if (!chat || !turn) throw new Error("Arena did not retain the completed battle")

      chat.status = "battle_active"
      chat.activeTurnID = turnID
      const loadTurn = memory.store.turn.bind(memory.store)
      let failRecovery = true
      memory.store.turn = (id) =>
        failRecovery ? Promise.reject(new Error("injected startup recovery failure")) : loadTurn(id)
      setStoreForTest(memory.store)
      expect((await request(`/arena/chats/${chat._id}`, { headers })).status).toBe(400)
      expect(chat.status).toBe("battle_active")
      // A chat that failed recovery is tried again when it is next read.
      failRecovery = false
      const recovered = await json<PublicSnapshot>(await request(`/arena/chats/${chat._id}`, { headers }))
      expect(recovered.chat.status).toBe("ready")
      expect(recovered.turn?.state).toBe("complete")

      turn.state = "cleanup_pending"
      turn.cleanup = { state: "complete" }
      chat.status = "ready"
      chat.activeTurnID = undefined
      setStoreForTest(memory.store)
      const repaired = await json<PublicSnapshot>(await request(`/arena/chats/${chat._id}`, { headers }))
      expect(repaired.chat.status).toBe("ready")
      expect(repaired.turn?.state).toBe("complete")
      expect((await memory.store.turn(turnID))?.state).toBe("complete")
    } finally {
      router.restore()
    }
  }, 30_000)

  test("marks interrupted utility comparisons failed without rerunning models or deleting raw artifacts", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena comparison recovery" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create evidence for a restart comparison." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      const turn = await waitForTurn(memory.store, turnID, "awaiting_vote")
      const comparison = await waitForComparison(memory.store, turnID)
      const artifactIDs = [...comparison.artifactIDs]
      const contestantCalls = Array.from(router.calls.entries())
      const utilityCalls = router.utilityCalls()

      comparison.state = "running"
      comparison.output = undefined
      comparison.error = undefined
      turn.comparisonState = "running"
      setStoreForTest(memory.restart())
      const recovered = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(recovered.turn?.state).toBe("awaiting_vote")
      expect(recovered.turn?.canVote).toBe(true)
      expect(recovered.comparison?.state).toBe("failed")
      expect((await memory.comparisons.findOne({ _id: comparison._id }))?.error).toBe(
        "Arena utility comparison was interrupted by a process restart",
      )
      expect(comparison.artifactIDs).toEqual(artifactIDs)
      expect(
        await Promise.all(
          artifactIDs.map((id) => memory.artifacts.findOne({ _id: id }).then((artifact) => !!artifact)),
        ),
      ).toEqual(artifactIDs.map(() => true))
      expect(Array.from(router.calls.entries())).toEqual(contestantCalls)
      expect(router.utilityCalls()).toBe(utilityCalls)

      const voted = await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      expect(voted.turn?.state).toBe("applying")
      await waitForTurn(memory.store, turnID, "complete")

      comparison.state = "running"
      comparison.error = undefined
      turn.comparisonState = "running"
      setStoreForTest(memory.restart())
      const completed = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      expect(completed.chat.status).toBe("ready")
      expect(completed.turn?.state).toBe("complete")
      expect(completed.comparison?.state).toBe("failed")
      expect(Array.from(router.calls.entries())).toEqual(contestantCalls)
      expect(router.utilityCalls()).toBe(utilityCalls)
      expect(comparison.artifactIDs).toEqual(artifactIDs)

      comparison.state = "complete"
      comparison.output = "Recovered completed comparison"
      comparison.error = undefined
      turn.comparisonState = "running"
      setStoreForTest(memory.restart())
      const reconciled = await json<PublicSnapshot>(await request(`/arena/chats/${attached.chat.id}`, { headers }))
      expect(reconciled.comparison?.state).toBe("complete")
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("complete")
      expect(Array.from(router.calls.entries())).toEqual(contestantCalls)
      expect(router.utilityCalls()).toBe(utilityCalls)

      comparison.state = "failed"
      comparison.error = "injected historical summary failure"
      turn.comparisonState = "failed"
      await using historical = await observeArenaStream(
        await request(`/arena/sessions/${source.id}/stream?turnID=${turnID}`, { headers }),
      )
      const initial = await historical.until((frame) => frame.kind === "snapshot")
      if (initial.kind !== "snapshot") throw new Error("Missing historical snapshot")
      expect(initial.snapshot.turn?.state).toBe("complete")
      expect(initial.snapshot.comparison?.state).toBe("failed")
      await json<PublicSnapshot>(await request(`/arena/turns/${turnID}/retry-comparison`, { method: "POST", headers }))
      const completedRetry = await historical.until(
        (frame) =>
          frame.kind === "changes" &&
          frame.changes.some((change) => change.kind === "state" && change.snapshot.comparison?.state === "complete"),
      )
      if (completedRetry.kind !== "changes") throw new Error("Missing summary update")
      const state = completedRetry.changes.find((change) => change.kind === "state")
      expect(state?.snapshot.turn?.state).toBe("complete")
      expect(state?.snapshot.runs.every((run) => run.messages === undefined && run.parts === undefined)).toBe(true)
      expect(historical.frames.filter((frame) => frame.kind === "snapshot")).toHaveLength(1)
      expect(Array.from(router.calls.entries())).toEqual(contestantCalls)
      expect(router.utilityCalls()).toBe(utilityCalls + 1)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("a rate-limited summary retry reads running from the press until it lands, and a second press is a no-op", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    let utility: "rate_limited" | "held" | "report" = "rate_limited"
    const held = Promise.withResolvers<void>()
    const router = installOpenRouterStub({
      utilityResponse: async () => {
        if (utility === "rate_limited") {
          return Response.json(
            { error: { message: "Provider returned error", code: 429 } },
            { status: 429, headers: { "retry-after": "0.001" } },
          )
        }
        if (utility === "held") await held.promise
        return undefined
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena summary retry" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create evidence for a rate-limited summary." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote", (turn) => turn.comparisonState === "failed")
      const failed = await json<PublicSnapshot>(await request(`/arena/turns/${turnID}`, { headers }))
      expect(failed.comparison?.state).toBe("failed")
      const rateLimitedCalls = router.utilityCalls()
      expect(rateLimitedCalls).toBeGreaterThan(1)

      utility = "held"
      const pressed = await request(`/arena/turns/${turnID}/retry-comparison`, { method: "POST", headers })
      expect(pressed.status).toBe(200)
      const retrying = await json<PublicSnapshot>(pressed)
      expect(retrying.turn?.comparisonState).toBe("running")
      expect(retrying.comparison?.state).toBe("running")

      const again = await request(`/arena/turns/${turnID}/retry-comparison`, { method: "POST", headers })
      expect(again.status).toBe(200)
      const stillRetrying = await json<PublicSnapshot>(again)
      expect(stillRetrying.turn?.comparisonState).toBe("running")
      expect(stillRetrying.comparison?.state).toBe("running")

      held.resolve()
      utility = "report"
      const comparison = await waitForComparison(memory.store, turnID)
      expect(comparison.output).toBe("The two retained Git results and transcripts were compared.")
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("complete")
      expect(router.utilityCalls()).toBe(rateLimitedCalls + 1)
    } finally {
      held.resolve()
      router.restore()
    }
  }, 30_000)

  test("a vote ends a rate-limited summary's retries, and a summary retry after the vote does nothing", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure arena fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    // A long Retry-After keeps the engine waiting between attempts when the vote lands.
    const router = installOpenRouterStub({
      utilityResponse: async () =>
        Response.json(
          { error: { message: "Provider returned error", code: 429 } },
          { status: 429, headers: { "retry-after": "30" } },
        ),
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = {
        "content-type": "application/json",
        "x-opencode-directory": directory.path,
      }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "Arena summary after the vote" }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "Create evidence for a summary cut off by the vote." }),
        }),
      )
      const turnID = admitted.turn?.id
      if (!turnID) throw new Error("Arena did not return an admitted turn")
      await waitForTurn(memory.store, turnID, "awaiting_vote", (turn) => turn.comparisonState === "running")
      const deadline = Date.now() + 10_000
      while (router.utilityCalls() === 0 && Date.now() < deadline) await Bun.sleep(10)
      const calls = router.utilityCalls()
      expect(calls).toBe(1)

      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, {
          method: "POST",
          headers,
          body: JSON.stringify({ vote: "a" }),
        }),
      )
      const voted = Date.now()
      let turn = await memory.store.turn(turnID)
      while (turn?.comparisonState !== "failed" && Date.now() - voted < 10_000) {
        await Bun.sleep(10)
        turn = await memory.store.turn(turnID)
      }
      expect(turn?.comparisonState).toBe("failed")
      expect(Date.now() - voted).toBeLessThan(5_000)
      const comparison = await memory.store.comparisons.findOne({ turnID })
      expect(comparison?.state).toBe("failed")
      expect(comparison?.error).toBe("Utility request failed with status 429")
      expect(router.utilityCalls()).toBe(calls)

      const pressed = await request(`/arena/turns/${turnID}/retry-comparison`, { method: "POST", headers })
      expect(pressed.status).toBe(200)
      const afterPress = await json<PublicSnapshot>(pressed)
      expect(afterPress.comparison?.state).toBe("failed")
      await Bun.sleep(200)
      expect((await memory.store.turn(turnID))?.comparisonState).toBe("failed")
      expect(router.utilityCalls()).toBe(calls)
    } finally {
      router.restore()
    }
  }, 30_000)

  test("copies the winner's subagent session under the chat, so the chat keeps its transcript", async () => {
    await using directory = await tmpdir({
      git: true,
      config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } },
    })
    await $`git add opencode.json`.cwd(directory.path).quiet()
    await $`git commit -m "test: configure subagent graft fixture"`.cwd(directory.path).quiet()
    const memory = memoryStore()
    const turnPrompt = "Delegate the reading, then answer."
    const childPrompt = "child-only reading"
    const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""))
    let generation = 0
    const router = installOpenRouterStub({
      respond: ({ model, messages }) => {
        const key = `${model}-${++generation}`
        const last = messages.at(-1)
        if (messages.some((message) => message.role === "user" && text(message.content).includes(childPrompt))) {
          return contestantResponse(model, 1, undefined, false, undefined, key)
        }
        if (last?.role === "user" && text(last.content).includes(turnPrompt)) {
          const base = { id: `chatcmpl-${key}`, object: "chat.completion.chunk", model }
          const call = {
            description: "Child reading",
            prompt: childPrompt,
            subagent_type: "general",
            background: false,
          }
          return chunks([
            { ...base, choices: [{ index: 0, delta: { role: "assistant" } }] },
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call-${key}`,
                        type: "function",
                        function: { name: "task", arguments: JSON.stringify(call) },
                      },
                    ],
                  },
                },
              ],
            },
            {
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
            },
            "[DONE]",
          ])
        }
        return contestantResponse(model, 3, undefined, false, undefined, key)
      },
    })
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(memory.store)

    try {
      const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
      const source = await json<{ id: string }>(
        await request("/session", {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "Subagent graft",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          }),
        }),
      )
      const attached = await json<PublicSnapshot>(await request(`/arena/sessions/${source.id}`, { headers }))
      const admitted = await json<PublicSnapshot>(
        await request(`/arena/chats/${attached.chat.id}/turns`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: turnPrompt }),
        }),
      )
      const turnID = admitted.turn!.id
      await waitForTurn(memory.store, turnID, "awaiting_vote", 60_000)
      const winner = (await memory.store.runsForTurn(turnID)).find((run) => run.side === "a")!
      expect(winner.descendantSessionIDs).toHaveLength(1)
      await json<PublicSnapshot>(
        await request(`/arena/turns/${turnID}/vote`, { method: "POST", headers, body: JSON.stringify({ vote: "a" }) }),
      )
      await waitForTurn(memory.store, turnID, "complete")

      const children = await json<Array<{ id: string; parentID?: string }>>(
        await request(`/session/${source.id}/children`, { headers }),
      )
      expect(children).toHaveLength(1)
      const copy = children[0]!
      expect(copy.id).not.toBe(winner.descendantSessionIDs[0])
      expect((await memory.store.turn(turnID))?.canonicalSubagentSessionIDs).toEqual([copy.id])

      type Message = {
        parts: ReadonlyArray<{ type?: string; tool?: string; state?: { metadata?: { sessionId?: string } } }>
      }
      const chat = await json<Message[]>(await request(`/session/${source.id}/message`, { headers }))
      const task = chat.flatMap((message) => message.parts).find((part) => part.tool === "task")
      expect(task?.state?.metadata?.sessionId).toBe(copy.id)
      const transcript = await json<Message[]>(await request(`/session/${copy.id}/message`, { headers }))
      expect(JSON.stringify(transcript)).toContain(childPrompt)
      expect(JSON.stringify(transcript)).not.toContain("/.agent-duel/worktrees/")
    } finally {
      router.restore()
    }
  }, 90_000)
})
