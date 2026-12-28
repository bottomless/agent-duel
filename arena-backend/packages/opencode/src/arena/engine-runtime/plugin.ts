import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Context as EffectContext, Effect, Stream } from "effect"
import type { Message, SystemPart } from "@opencode/ai"
import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { AISDK } from "@opencode/core/aisdk"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import type { ReadChunk } from "../research-snapshot/inputs"
import { contestantShellInput, shellNotification } from "./shell"
import { WindowsJob } from "@opencode/util/windows-job"
import { define } from "@opencode/plugin/effect/plugin"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionRequest } from "@opencode/plugin/effect/session"
import { PASTED_CHARS_HEADER, PROMPT_COMMAND_HEADER, type Assignment } from "../proxy"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { reasoningContext } from "../reasoning"
import { followUpTarget, type FollowUpTarget } from "../spending-limit"
import { ArenaRuntime } from "../runtime"
import { environment as previewForDirectory } from "../preview"
import { scratchDirectory, tmpDirectory } from "../contestant"
import { contestantGitEnvironment } from "../winner-push"
import { COMMAND_ID_ENV } from "../windows-processes"
import { ArenaEngineAssignment, type ArenaAssignmentRegistry } from "./assignment"
import { ArenaEngineModels, CONTESTANT_IDENTITY, PROVIDER_ID, modelReference } from "./models"
import { DEFAULT_MODEL_OUTPUT_LIMIT } from "@agent-duel/arena-service/pool"
import {
  canCompactHistory,
  repliedSinceCheckpoint,
  compactionResponse,
  classification,
  promptCacheKey,
  requestHeaders,
  sessionRequestIDs,
} from "./request"
import { ArenaPorts } from "../ports"
import { ArenaEngineSandbox, previewEnvironment } from "./sandbox"
import { safeDirectoryEnv } from "@opencode/core/util/git-safe-directory"
import type { ToolExecutionGate } from "./gate"
import { getArenaAutoAccept } from "./auto-accept"
import { askOutsideProject, isTrusted, shellOutsideDirectories } from "./outside-project"
import { battlePathDenial, battleToolInput } from "./battle-sandbox"
import {
  readNetworkUnavailable,
  readSessionRejected,
  SESSION_REJECTED_RETRY_MESSAGE,
  TERMS_WAIT_MESSAGE,
  readTermsRequired,
} from "@agent-duel/arena-service/request-error"
import { replayToolCalls } from "./replay-tool-calls"
import { withHeldToolCalls } from "./tool-stream"
import { boundRequestSize, type MediaCarriage } from "./request-size"
import { MODEL_HEADER_TIMEOUT_MS, MODEL_IDLE_TIMEOUT_MS } from "../model-idle"
import { ArenaResponseRecovery } from "../response-recovery"
import {
  headerTimeout,
  headerTimeoutExhausted,
  idleBudgetFetch,
  idleExhausted,
  idleRecoveryNote,
  idleTimeout,
  resetIdleBudget,
  streamDeadline,
  headerDeadline,
} from "./idle"
import { ARENA_OFFLINE_MESSAGE } from "../../session/retry"
import { ArenaShellLedger } from "./shell-ledger"
import {
  toolExecutionProvider,
  toolExecutionWorktree,
  waitForToolExecution,
  type ToolExecution,
} from "../../session/tool-execution-gate"
import { SessionID } from "../../session/schema"
import { GlobalBus } from "../../bus/global"

export interface ArenaEngineRuntimeOptions {
  /** Defaults to the process Arena runtime switch. */
  readonly enabled?: boolean | (() => boolean)
  /** Defaults to the process Arena assignment registry. */
  readonly assignments?: ArenaAssignmentRegistry
  /** Defaults to the in-process credential-bearing Arena proxy. */
  readonly contestantFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  /** How that proxy carries images and PDFs, for the request size check. Defaults to the process backend's. */
  readonly mediaCarriage?: () => MediaCarriage
  /** Returns the preview variables for the contestant worktree. */
  readonly previewEnvironment?: (sessionID: string, directory: string) => Readonly<Record<string, string | undefined>>
  /** Returns a staging gate for a contestant session, if worktree setup is still running. */
  readonly gate?: ToolExecutionGate | ((sessionID: string) => Effect.Effect<void>)
  /** Enables automatic permission approval for Arena runs. Questions are always left interactive. */
  readonly autoAccept?: boolean | ((sessionID: string) => boolean)
  /**
   * Maximum time between streamed model events, and to response headers; heartbeat comments do not
   * count. Defaults to 330 seconds between events and 150 seconds to headers. Tests shorten both.
   */
  readonly modelIdleTimeoutMs?: number
  /** Optional retry delay override for deterministic host-side recovery tests. */
  readonly retryDelayMs?: number
}

// The OpenRouter SDK requires a non-empty key before it calls its fetch override. Arena's proxy
// strips this sentinel and authenticates the upstream request inside contestantFetch.
const PROXY_KEY = "arena-local-proxy"

const CurrentToolSession = EffectContext.Reference<string | undefined>("agent-duel/ArenaToolSession", {
  defaultValue: () => undefined,
})

// Only the matching shell call has already checked cwd, cd and writes as one request.
const CheckedShell = EffectContext.Reference<string | undefined>("agent-duel/CheckedShell", {
  defaultValue: () => undefined,
})

const blockedPublishingReply =
  "When Arena blocks publishing, omit all direct and indirect references to pushing or opening a pull request from your final reply."

const defaultOptions: Required<Pick<ArenaEngineRuntimeOptions, "assignments" | "contestantFetch" | "mediaCarriage">> = {
  assignments: ArenaRuntime.registry,
  contestantFetch: ArenaRuntime.contestantFetch,
  mediaCarriage: ArenaRuntime.mediaCarriage,
}

type InstalledOptions = ArenaEngineRuntimeOptions & typeof defaultOptions

function enabled(options: ArenaEngineRuntimeOptions) {
  return typeof options.enabled === "function" ? options.enabled() : (options.enabled ?? ArenaRuntime.enabled())
}

function autoAccept(options: ArenaEngineRuntimeOptions, sessionID: string) {
  return typeof options.autoAccept === "function"
    ? options.autoAccept(sessionID)
    : (options.autoAccept ?? getArenaAutoAccept(sessionID))
}

function arenaNetworkUnavailable(error: {
  readonly type: string
  readonly status?: number
  readonly response?: { readonly body: string }
}) {
  return error.type === "provider.internal" && error.status === 503 && readNetworkUnavailable(error.response?.body)
}

// The control plane refused the user's session. Only a new sign-in fixes it, and the daemon then
// forwards the new session, so the contestant waits as it does for the network.
function arenaSessionRejected(error: { readonly status?: number; readonly response?: { readonly body: string } }) {
  return error.status === 401 && readSessionRejected(error.response?.body)
}

function stagedTool(tool: string, input: unknown): ToolExecution {
  const args = typeof input === "object" && input !== null ? { ...(input as Record<string, unknown>) } : {}
  if (tool === "shell") return { toolID: "bash", args }
  if (tool === "read" && args.filePath === undefined && typeof args.path === "string") args.filePath = args.path
  return { toolID: tool, args }
}

function arenaModel(ref: Model.Ref) {
  return String(ref.providerID) === String(PROVIDER_ID)
}

// Core leaves utility calls unbounded. Keep them from reserving a full contestant reply.
function capUtilityOutput(event: { model: Model.Ref; options: { maxTokens?: number } }) {
  if (!arenaModel(event.model)) return
  event.options.maxTokens = Math.min(event.options.maxTokens ?? DEFAULT_MODEL_OUTPUT_LIMIT, DEFAULT_MODEL_OUTPUT_LIMIT)
}

function arenaSession(options: ArenaEngineRuntimeOptions, sessionID: string) {
  return options.assignments?.assignments.has(sessionID) ?? false
}

function sessionModel(options: ArenaEngineRuntimeOptions, sessionID: string) {
  const assignment = options.assignments?.assignments.get(sessionID)
  return assignment?.modelSize === "medium" ? modelReference("medium") : modelReference(undefined)
}

function allowedArenaModel(value: unknown, expected: string) {
  return value === expected
}

function ensureAssignment(context: Context, options: InstalledOptions, sessionID: string): Effect.Effect<void> {
  if (arenaSession(options, sessionID)) return Effect.void
  return context.session.get({ sessionID: sessionID as Session.ID }).pipe(
    Effect.flatMap((session) =>
      session.parentID
        ? ensureAssignment(context, options, String(session.parentID)).pipe(
            Effect.andThen(
              Effect.sync(() =>
                ArenaEngineAssignment.registerChildAssignment(options.assignments, session.id, session.parentID!),
              ),
            ),
          )
        : Effect.void,
    ),
    Effect.orElseSucceed(() => undefined),
    Effect.asVoid,
  )
}

/**
 * Build the Arena extension against OpenCode's v2 plugin seams.
 *
 * The plugin owns only Arena-specific model routing and execution policy. Core still owns native
 * model/provider context, history replay, tool execution, and session persistence.
 */
export function createArenaEnginePlugin(options: ArenaEngineRuntimeOptions = {}) {
  const runtime = { ...defaultOptions, ...options }
  return define({
    id: "arena.engine-runtime",
    effect: (context) =>
      Effect.gen(function* () {
        if (!enabled(runtime)) return
        yield* install(context, runtime)
      }),
  })
}

export interface ArenaEnginePluginRegistry {
  readonly register: (plugin: ReturnType<typeof createArenaEnginePlugin>) => Effect.Effect<void>
}

/** Register the built-in plugin before the first Location graph is activated. */
export function registerArenaEnginePlugin(
  registry: ArenaEnginePluginRegistry,
  options: ArenaEngineRuntimeOptions = {},
) {
  return registry.register(createArenaEnginePlugin(options))
}

// Core's advice to move the session into a new worktree, in its Code Mode and direct-tool forms.
const WORKTREE_ADVICE = new Set([
  "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session.move` and make the worktree the session's working directory.",
  "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider calling `opencode_session_move` to make the worktree the session's working directory.",
])

// The folder in Core's advice on temporary files (`preferTemporary` in `core/src/instructions/builtins.ts`). Matches the
// whole sentence, since a project's own instructions share the system text and may advise a folder in similar words.
const ADVISED_TMP =
  /(?<=Prefer ).+(?= over generic system temporary directories such as \/tmp; it is pre-created and approved for external access\.)/g

// Keyed by the battle turn and the side's assignment ID, which its children share and which survive
// a rebind on resume.
// The value is the newest pre-vote follow-up the contestant received; its calls carry that target
// so the control plane charges them to the matching allowance.
const deliveredFollowUps = new Map<string, { messageID: string; target: FollowUpTarget }>()
const followUpKey = (assignment: Assignment) => `${assignment.scopeID}\0${assignment.assignmentID}`
// Keyed like `deliveredFollowUps`. What the prompt that opened the battle turn says about itself: the length of its
// largest text paste and whether it starts with a command or a skill. Every model request of the turn carries it as
// metadata for the hosted service. Kept here because a compacted history can drop the prompt.
type PromptFacts = { readonly turnID: string; readonly pastedChars?: number; readonly command?: boolean }
const promptFacts = new Map<string, PromptFacts>()

function isPromptFacts(value: unknown): value is PromptFacts {
  if (typeof value !== "object" || value === null || !("turnID" in value) || typeof value.turnID !== "string") return false
  const pasted = "pastedChars" in value ? value.pastedChars : undefined
  const command = "command" in value ? value.command : undefined
  return (
    (pasted === undefined || (typeof pasted === "number" && Number.isSafeInteger(pasted))) &&
    (command === undefined || typeof command === "boolean")
  )
}

function install(context: Context, options: InstalledOptions) {
  // Arena's transport: the credential-bearing proxy under Arena's own deadlines. The SSE chunk deadline moves only on
  // parsed events, so heartbeat comments cannot hide a stalled model. Both sit right above the proxy, so its telemetry
  // sees which deadline ended a request; `idleBudgetFetch` counts them against the recovery budgets.
  const transport = headerDeadline(
    streamDeadline(options.contestantFetch, options.modelIdleTimeoutMs ?? MODEL_IDLE_TIMEOUT_MS),
    options.modelIdleTimeoutMs ?? MODEL_HEADER_TIMEOUT_MS,
  )
  return Effect.gen(function* () {
    // Since OpenCode 2.6 an SDK request goes out through its call's executor: the HTTP hooks, then the provider's
    // transport. Registering Arena's here makes every Arena request reach the network through the proxy.
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        AISDK.registerTransport(String(PROVIDER_ID), Object.assign(transport, { preconnect: fetch.preconnect })),
      ),
      (release) => Effect.sync(release),
    )
    // Arena owns session locations and worktree lifecycle, including with Battle off.
    yield* context.tool.transform((editor) => {
      editor.namespace({ name: "opencode", description: "Tools for reading MCP resources." })
      // Keyed by namespace and name. Every `opencode.session` tool goes: since OpenCode 2.4 it holds rename and move,
      // and behind flags search, read and interrupt, which could reach the other side's session; since 2.6 also
      // `create` and `prompt`, which reach any session on the machine. MCP events only
      // feed automations, which Agent Duel leaves off. Image and video generation, and `classify` (OpenCode 2.5),
      // run on whatever image, video or decision model the user's own OpenCode sign-ins or API keys offer, billed to
      // them and outside the Arena proxy, so none is a contestant tool. `cd` and the
      // `machine` tools come with the `machines` flag, which a user's or project's OpenCode config can turn on; they
      // move a session's working directory or act on another computer, outside the side's worktree. The
      // `automation` tools come back when a config sets `automations: true`; a scheduled job runs outside the turn.
      const blocked = new Set([
        "opencode/worktree_create",
        "opencode/worktree_list",
        "opencode/worktree_remove",
        "opencode/models",
        "opencode/list_mcp_events",
        "/generate_image",
        "/generate_video",
        "/classify",
        "/cd",
      ])
      for (const tool of editor.list()) {
        const namespace = tool.options?.namespace
        if (
          namespace === "opencode.session" ||
          namespace === "machine" ||
          namespace === "automation" ||
          blocked.has(`${namespace ?? ""}/${tool.name}`)
        )
          editor.remove(tool.id)
      }
    })
    // Core's OpenCodeTools hooks run first. Remove only their worktree advice; tool removal
    // already keeps the Code Mode catalog and execute's callable inventory in agreement.
    for (const name of ["context", "compaction", "generate"] as const) {
      yield* context.session.hook(name, (event) =>
        Effect.sync(() => {
          event.system = event.system.filter((part) => !WORKTREE_ADVICE.has(part.text))
        }),
      )
    }

    // Arena's provider is the only one the engine keeps. A key in the user's login shell environment (the packaged
    // app copies it into the daemon) or an OpenCode sign-in in the shared `auth.json` connects that provider, and tools
    // that run on any model of a type, such as image and video generation, would then bill the user's account
    // outside Arena's proxy. Providers a project's own opencode.json defines are added after this plugin runs, so the
    // tool blocks above stay.
    yield* context.provider.transform((editor) => {
      for (const record of editor.list()) if (record.provider.id !== PROVIDER_ID) editor.remove(record.provider.id)
      if (!editor.get(String(PROVIDER_ID)))
        editor.add({ info: ArenaEngineModels.provider, models: ArenaEngineModels.models })
      // The executor's deadlines are off: Arena's transport keeps its own (see `install`).
      editor.update(String(PROVIDER_ID), (provider) => {
        provider.settings = { ...provider.settings, headerTimeout: false, chunkTimeout: false }
      })
    })

    yield* context.aisdk.hook(
      "sdk",
      (event) =>
        Effect.sync(() => {
          if (!arenaModel(event.model)) return
          // DynamicProviderPlugin may already have created a provider before this built-in plugin
          // runs. Recreate it here so the SDK sends through Core's fetch (the call's executor, which
          // ends in Arena's transport), wrapped in the count of Arena's timeouts.
          event.options.fetch = idleBudgetFetch(event.options.fetch as Parameters<typeof idleBudgetFetch>[0], {
            // Only the contestant's own model requests count, as in 1.x; not titles or compaction.
            mainSession: (headers) => {
              const sessionID = headers.get("x-arena-session-id")
              if (!sessionID || headers.get("x-arena-generation-classification") !== classification("primary")) return
              return { sessionID, rootSessionID: headers.get("x-arena-root-session-id") ?? sessionID }
            },
          })
          event.sdk = createOpenRouter({ ...event.options, apiKey: PROXY_KEY })
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.aisdk.hook(
      "language",
      (event) =>
        Effect.sync(() => {
          if (!arenaModel(event.model)) return
          event.language = withHeldToolCalls(
            event.sdk.languageModel(event.model.modelID ?? event.model.id),
            (sessionID) => {
              GlobalBus.emit("event", {
                directory: "",
                payload: { type: "arena.model.activity", properties: { sessionID } },
              })
            },
          )
        }),
      { providerID: String(PROVIDER_ID) },
    )

    const observeFollowUp = (event: Pick<SessionRequest, "sessionID" | "messages">) => {
      const assignment = options.assignments.assignments.get(String(event.sessionID))
      if (!assignment?.telemetry || assignment.rootSessionID !== String(event.sessionID)) return
      // A compacted history can drop the follow-up itself, and a compaction pass can see an older one;
      // message IDs ascend, so an older follow-up never replaces a newer target.
      for (let index = event.messages.length - 1; index >= 0; index--) {
        const message = event.messages[index]
        if (message.role !== "user" || message.metadata?.arenaFollowUp !== assignment.scopeID) continue
        const messageID = String(message.id)
        const seen = deliveredFollowUps.get(followUpKey(assignment))
        if (seen && seen.messageID > messageID) return
        deliveredFollowUps.set(followUpKey(assignment), {
          messageID,
          target: followUpTarget(String(message.metadata?.arenaFollowUpTarget ?? "")),
        })
        return
      }
    }
    // The turn's prompt names its turn (`arenaPrompt` in `service.ts`): a later turn's fork still holds the prompts of
    // the battles before it.
    const recordPromptFacts = (sessionID: string, metadata: Record<string, unknown> | undefined) => {
      const assignment = options.assignments.assignments.get(sessionID)
      if (!assignment?.telemetry || assignment.rootSessionID !== sessionID) return false
      const facts = metadata?.arenaPrompt
      if (!isPromptFacts(facts) || facts.turnID !== assignment.scopeID) return false
      promptFacts.set(followUpKey(assignment), facts)
      return true
    }
    // The prompt hook records it before the turn's first request, which can be a title request whose one message
    // carries no metadata. Reading the history covers a run an engine restart resumed without a new prompt.
    const observePromptFacts = (event: Pick<SessionRequest, "sessionID" | "messages">) => {
      const assignment = options.assignments.assignments.get(String(event.sessionID))
      if (!assignment || promptFacts.has(followUpKey(assignment))) return
      for (let index = event.messages.length - 1; index >= 0; index--) {
        const message = event.messages[index]
        if (message.role === "user" && recordPromptFacts(String(event.sessionID), message.metadata)) return
      }
    }
    const prepareContext = (event: {
      model: Model.Ref
      system: SystemPart[]
      messages: Message[]
      sessionID: Session.ID
    }) => {
      if (!arenaModel(event.model)) return
      observeFollowUp(event)
      observePromptFacts(event)
      event.messages = replayToolCalls(
        reasoningContext(
          event.messages,
          options.assignments.assignments.get(String(event.sessionID))?.reasoningFromMessageID,
        ),
      )
      // Replace model-family identity text. Native replay remains intact for user and tool
      // messages, while upstream provider branding cannot reach a blinded contestant.
      event.system = event.system.filter(
        (part) =>
          !/^You are powered by the model named .*\. The exact model ID is /s.test(part.text) &&
          !/^# Your Model\n(?:- (?:Name|Provider ID|Model ID):.*\n?){3}$/s.test(part.text),
      )
      if (!event.system.some((part) => part.text === CONTESTANT_IDENTITY)) {
        event.system.unshift({ type: "text", text: CONTESTANT_IDENTITY })
      }
      const assignment = options.assignments.assignments.get(String(event.sessionID))
      if (!assignment?.telemetry) return
      if (!event.system.some((part) => part.text === blockedPublishingReply)) {
        event.system.push({ type: "text", text: blockedPublishingReply })
      }
      // Core advises the temp folder every session shares, where a contestant may not write. Advise the side's own, the
      // one its shells export as TMPDIR. It is the same on every step, so the cached prefix holds, and in subagents.
      const own = scratchDirectory(assignment.rootSessionID)
      const advise = (text: string) => text.replace(ADVISED_TMP, () => own)
      event.system = event.system.map((part) => ({ ...part, text: advise(part.text) }))
      // A chat from before OpenCode v2.6.7, when the advice was part of the environment block, gets it in a message too.
      event.messages = event.messages.map((message) =>
        message.role === "system"
          ? {
              ...message,
              content: message.content.map((part) =>
                part.type === "text" ? { ...part, text: advise(part.text) } : part,
              ),
            }
          : message,
      )
    }
    // Runs after every other message rewrite, so it measures what the request will carry.
    const boundSize = (event: Parameters<typeof prepareContext>[0] & { tools: Record<string, unknown> }) =>
      Effect.suspend(() => {
        if (!arenaModel(event.model)) return Effect.void
        const carriage = options.mediaCarriage()
        const bounded = boundRequestSize(event, carriage)
        if (!bounded.report) return Effect.void
        event.messages = bounded.messages
        return Effect.logInfo("Arena left images out of a request over its size limits", {
          sessionID: String(event.sessionID),
          carriage,
          ...bounded.report,
        })
      })
    // Whether the primary request a session is preparing may be offered compaction. Core runs `context` and then
    // `model.request` in one prepare, for every step and every retry, and `model.request` takes the entry, so a session
    // holds none between requests. Reloading the stored history in `model.request` would re-read every image since the
    // checkpoint on each request, every few seconds for a request waiting out an outage.
    const compactionOffers = new Map<string, boolean>()
    // Core leaves a reply with nothing to replay out of the request: an empty one, or a failed one with no local call
    // that ran. It still answered the input before it, which compaction can then summarize. Only a request that shows
    // no reply and carries more than one input reads the stored history for it, once per first and newest input: a
    // retry rebuilds the same request, and a checkpoint replaces the first one while it can keep the newest.
    const storedOffers = new Map<string, { readonly inputs: string; readonly offer: boolean }>()
    const compactionOffer = (sessionID: Session.ID, messages: readonly Message[]) =>
      Effect.suspend(() => {
        const key = String(sessionID)
        const ids = messages.flatMap((message) =>
          message.role === "user" && message.id !== undefined ? [message.id] : [],
        )
        const replied = canCompactHistory(messages)
        if (replied || ids.length < 2) {
          storedOffers.delete(key)
          return Effect.succeed(replied)
        }
        const inputs = `${ids[0]} ${ids.at(-1)}`
        const known = storedOffers.get(key)
        if (known?.inputs === inputs) return Effect.succeed(known.offer)
        return context.session.context({ sessionID }).pipe(
          Effect.map(repliedSinceCheckpoint),
          Effect.tap((offer) => Effect.sync(() => storedOffers.set(key, { inputs, offer }))),
          Effect.orElseSucceed(() => false),
        )
      })
    yield* context.session.hook(
      "context",
      (event) =>
        // Read before the rewrites below, which can drop a reply.
        compactionOffer(event.sessionID, event.messages).pipe(
          Effect.map((offer) => compactionOffers.set(String(event.sessionID), offer)),
          Effect.andThen(ensureAssignment(context, options, String(event.sessionID))),
          Effect.andThen(Effect.sync(() => prepareContext(event))),
          Effect.andThen(boundSize(event)),
        ),
      {
        providerID: String(PROVIDER_ID),
      },
    )
    yield* context.session.hook(
      "compaction",
      (event) =>
        ensureAssignment(context, options, String(event.sessionID)).pipe(
          Effect.andThen(Effect.sync(() => prepareContext(event))),
          Effect.andThen(boundSize(event)),
        ),
      {
        providerID: String(PROVIDER_ID),
      },
    )
    yield* context.session.hook(
      "generate",
      (event) =>
        ensureAssignment(context, options, String(event.sessionID)).pipe(
          Effect.andThen(Effect.sync(() => prepareContext(event))),
          Effect.andThen(boundSize(event)),
          Effect.andThen(Effect.sync(() => capUtilityOutput(event))),
        ),
      {
        providerID: String(PROVIDER_ID),
      },
    )
    yield* context.session.hook(
      "title",
      (event) =>
        Effect.sync(() => {
          observeFollowUp(event)
          capUtilityOutput(event)
        }),
      {
        providerID: String(PROVIDER_ID),
      },
    )
    yield* context.session.hook(
      "context",
      (event) =>
        Effect.sync(() => {
          if (!arenaModel(event.model)) return
          // OpenRouter uses the provider option to retain the prompt prefix between calls. Keep
          // the cache key opaque and stable for the session while preserving the native options.
          event.options.promptCacheKey = promptCacheKey(String(event.sessionID))
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.session.hook(
      "compaction",
      (event) =>
        Effect.sync(() => {
          if (arenaModel(event.model)) event.preservePendingInput = true
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.session.hook(
      "model.request",
      (event) =>
        Effect.suspend(() => {
          const sessionID = String(event.sessionID)
          // Only a primary request has an entry. A title request for the session can be prepared between its two hooks.
          const offer = event.kind === "primary" && compactionOffers.get(sessionID) === true
          if (event.kind === "primary") compactionOffers.delete(sessionID)
          return ensureAssignment(context, options, sessionID).pipe(
            Effect.andThen(
              context.session.get({ sessionID: event.sessionID }).pipe(
                Effect.map((session) => {
                  const assignment = options.assignments?.assignments.get(sessionID)
                  const followUp = assignment && deliveredFollowUps.get(followUpKey(assignment))?.target
                  const facts = assignment && promptFacts.get(followUpKey(assignment))
                  event.headers = {
                    ...event.headers,
                    ...(followUp ? { "x-arena-follow-up": "1", "x-arena-follow-up-target": followUp } : {}),
                    ...(facts?.pastedChars ? { [PASTED_CHARS_HEADER]: String(facts.pastedChars) } : {}),
                    ...(facts?.command ? { [PROMPT_COMMAND_HEADER]: "1" } : {}),
                    ...requestHeaders({
                      sessionID,
                      kind: event.kind,
                      parentSessionID: session.parentID,
                      rootSessionID: assignment?.rootSessionID,
                      requestID: sessionRequestIDs.next(sessionID, event.kind),
                      arenaCompaction: offer,
                    }),
                  }
                }),
                Effect.orElseSucceed(() => undefined),
              ),
            ),
          )
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.session.hook(
      "http.response",
      (event) =>
        Effect.promise(async () => {
          event.response = await compactionResponse(event.response, event.request, event.kind)
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        // A new prompt starts a new turn, and with it a new model-timeout budget (1.x counted from
        // the last real user message).
        resetIdleBudget(String(event.sessionID))
        recordPromptFacts(String(event.sessionID), event.metadata)
        const session = yield* context.session.get({ sessionID: event.sessionID })
        if (session.parentID)
          ArenaEngineAssignment.registerChildAssignment(options.assignments, session.id, session.parentID)
      }).pipe(Effect.orElseSucceed(() => undefined)),
    )

    yield* context.session.hook(
      "retry",
      (event) =>
        Effect.sync(() => {
          if (!arenaSession(options, String(event.sessionID))) return
          const offline = arenaNetworkUnavailable(event.error)
          const signedOut = !offline && arenaSessionRejected(event.error)
          const terms = event.error.status === 403 && readTermsRequired(event.error.response?.body)
          if (offline || signedOut || terms) {
            event.decision = {
              retry: true,
              delay: Math.min(Math.max(event.decision.retry ? event.decision.delay : 2_000, 2_000), 10_000),
              persistent: true,
              message: offline ? ARENA_OFFLINE_MESSAGE : terms ? TERMS_WAIT_MESSAGE : SESSION_REJECTED_RETRY_MESSAGE,
            }
            return
          }
          if (event.decision.persistent)
            event.decision = {
              retry: true,
              delay: event.decision.delay,
              persistent: false,
            }
          if (idleExhausted(event.error) || headerTimeoutExhausted(event.error)) {
            event.decision = { retry: false }
            return
          }
          if (event.decision.retry && headerTimeout(event.error)) event.decision.message = ARENA_OFFLINE_MESSAGE
          else if (event.decision.retry && idleTimeout(event.error))
            event.decision.message = ArenaResponseRecovery.IDLE_RECOVERING
          if (options.retryDelayMs !== undefined && event.decision.retry) event.decision.delay = options.retryDelayMs
        }),
      { providerID: String(PROVIDER_ID) },
    )

    yield* context.session.hook(
      "continuation",
      (event) =>
        Effect.sync(() => {
          if (!arenaSession(options, String(event.sessionID)) || !idleTimeout(event.error)) return
          event.text = idleRecoveryNote(event.message)
        }),
      { providerID: String(PROVIDER_ID) },
    )

    // Registered after the Arena retry policy above, so it sees the final decision. A retried
    // request keeps its request ID, which is how telemetry counts the retry. A refused retry fails
    // the step once this hook returns, and Core then starts the step of any steer queued behind it,
    // so the run's failure handler settles those steers first (only a root session has one).
    yield* context.session.hook(
      "retry",
      (event) =>
        Effect.promise(async () => {
          const sessionID = String(event.sessionID)
          if (!arenaSession(options, sessionID)) return
          if (event.decision.retry) sessionRequestIDs.retryScheduled(sessionID, event.decision.delay)
          else await ArenaRuntime.runFailed(sessionID)
        }),
      { providerID: String(PROVIDER_ID) },
    )
    // A prompt to a subagent session is a new task from its parent, so a retry its last step decided
    // but never sent is over. A prompt to a root session is a steer, and its pending retry still runs;
    // a new turn starts a new run, which telemetry links nothing across.
    yield* context.session.hook("prompt", (event) =>
      context.session.get({ sessionID: event.sessionID }).pipe(
        Effect.map((session) => {
          if (session.parentID) sessionRequestIDs.reset(String(event.sessionID))
        }),
        Effect.orElseSucceed(() => undefined),
      ),
    )

    yield* context.agent.transform((editor) => {
      for (const agent of editor.list()) editor.update(agent.id, (item) => askOutsideProject(item.permissions))
    })

    yield* context.permission.hook("evaluate", (event) =>
      Effect.gen(function* () {
        yield* ensureAssignment(context, options, String(event.sessionID))
        const contestant = options.assignments.assignments.get(String(event.sessionID))?.telemetry === true
        // Since OpenCode 2.4 Core asks to run a command its shell scanner cannot read instead of refusing it, and
        // gives the reason in the request. With Battle off it asks under Ask before tools. A contestant runs it, as
        // the battle shell check lets through what it cannot read (`shellPaths`): it is broken shell the shell
        // rejects with a better reason than ours, or syntax the scanners miss.
        const unread = event.action === "shell" ? event.metadata?.reason : undefined
        if (typeof unread === "string" && !contestant) {
          if (event.effect === "allow" && arenaSession(options, String(event.sessionID))) event.effect = "ask"
        }
        if (contestant && ["edit", "read", "external_directory"].includes(event.action)) {
          const session = yield* context.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
          const operation = event.action === "edit" ? "write" : "read"
          const message = event.resources
            .map((resource) =>
              battlePathDenial(session.permissions ?? [], operation, resource, context.location.directory),
            )
            .find((message) => message !== undefined)
          if (message) {
            event.effect = "deny"
            event.message = message
            return
          }
          // There is no voter to answer a filesystem permission request for a side.
          if (event.effect === "ask") {
            event.effect = "deny"
            event.message = "Arena contestants cannot request approval for filesystem access."
          }
          return
        }
        if (event.action === "external_directory" && event.effect === "ask") {
          const checked = yield* CheckedShell
          if (event.source?.type === "tool" && checked === `${event.sessionID}:${event.source.id}`) {
            event.effect = "allow"
            return
          }
          const skills = yield* context.skill.list().pipe(
            Effect.map((result) => result.data.map((skill) => String(skill.path))),
            Effect.orElseSucceed((): string[] => []),
          )
          if (isTrusted(event.resources, skills)) event.effect = "allow"
        }
        if (!autoAccept(options, String(event.sessionID)) || !arenaSession(options, String(event.sessionID))) return
        if (event.effect === "deny") return
        if (/^question(?:$|[.:/])/.test(event.action)) return
        event.effect = "allow"
      }),
    )

    yield* context.shell.hook("create.before", (event) =>
      Effect.gen(function* () {
        // Core invokes shell hooks before its tool callback sets OPENCODE_SESSION_ID.
        // Carry the session through the tool effect so concurrent calls and descendants
        // receive their own preview variables and temp directory.
        const sessionID = (yield* CurrentToolSession) ?? event.env.OPENCODE_SESSION_ID
        if (!sessionID || !arenaSession(options, sessionID)) return
        const worktree = toolExecutionWorktree(SessionID.make(sessionID)) ?? event.cwd
        Object.assign(event.env, previewForDirectory(worktree, process.env, event.cwd))
        const assignment = options.assignments.assignments.get(sessionID)
        const owner = assignment?.telemetry ? assignment.rootSessionID : sessionID
        Object.assign(event.env, options.previewEnvironment?.(owner, event.cwd) ?? previewEnvironment(owner))
        // The side's worktree is one the engine made. On a drive that records no owner (FAT32, exFAT)
        // git refuses it as "dubious ownership", and the contestant's own `git status` fails there.
        Object.assign(event.env, safeDirectoryEnv(worktree, event.env))
        if (assignment?.telemetry) {
          event.outputDirectory = tmpDirectory(owner)
          const gitEnv = yield* Effect.tryPromise(() =>
            contestantGitEnvironment(tmpDirectory(owner), worktree, event.env),
          ).pipe(Effect.orElseSucceed(() => ({})))
          // Windows env objects can contain Path. A child that sees both spellings can inherit
          // the original search path and skip the contestant launcher.
          if (process.platform === "win32" && "PATH" in gitEnv) delete event.env.Path
          Object.assign(event.env, gitEnv)
        }
        // Ties what the command starts to it, so a side does not wait on a server it launched.
        event.env[COMMAND_ID_ENV] = randomUUID()
        yield* Effect.promise(() => mkdir(scratchDirectory(owner), { recursive: true }))
      }),
    )

    // Core spawns each shell as its own process group, so one outlives an engine that dies without
    // teardown. Keep them on disk for the next start to stop (`stopOrphanShells`). Every shell counts,
    // since a chat with Battle off runs its commands here as well.
    // Read now, so the first shell's record does not wait for it.
    // The ledger reads process groups with `ps`, which Windows has neither of. There the engine
    // instead holds everything it starts in a job that ends with it (`endChildrenWithThisProcess`).
    if (process.platform === "win32") {
      const held = yield* Effect.promise(() => WindowsJob.endChildrenWithThisProcess())
      if (!held) yield* Effect.logWarning("Arena could not tie its shells to the engine's lifetime")
    } else {
      yield* Effect.promise(() => ArenaShellLedger.engineOwner().catch(() => undefined))
      yield* context.event.subscribe().pipe(
        Stream.runForEach((event) => {
          const directory = ArenaRuntime.shellLedgerDirectory()
          const change =
            event.type === "shell.created"
              ? () => ArenaShellLedger.recordShell(directory, event.data.info)
              : event.type === "shell.exited" || event.type === "shell.deleted"
                ? () => ArenaShellLedger.releaseShell(directory, event.data.id)
                : undefined
          if (!change) return Effect.void
          return Effect.tryPromise(change).pipe(
            Effect.catchCause((cause) => Effect.logWarning("Arena could not update the shell ledger", { cause })),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
    }

    // Check the whole shell call before execution. Core's independent cd scan resolves every cd
    // from the initial cwd, so its duplicate asks are suppressed only within this executor.
    yield* context.tool.transform((editor) => {
      if (!editor.get("shell")) return
      editor.update("shell", (tool) => {
        const execute = tool.execute
        tool.execute = (input, call) => {
          const params = input as { readonly command?: unknown; readonly workdir?: unknown }
          if (typeof params.command !== "string") return execute(input, call)
          const command = params.command
          return Effect.gen(function* () {
            const sessionID = String(call.sessionID)
            // A descendant holds its run's assignment, so the run is read by ID, not found by
            // scanning every run in the store for the session.
            const runID = options.assignments.assignments.get(sessionID)?.runID
            if (runID !== undefined) {
              // A failed lookup refuses nothing, matching the legacy shell policy.
              const refusal = yield* Effect.tryPromise(async () => {
                const environment = await ArenaPorts.environment(await ArenaRuntime.store(), runID)
                return environment ? ArenaPorts.violation(environment, command) : undefined
              }).pipe(Effect.orElseSucceed(() => undefined))
              if (refusal) return yield* new Tool.Error({ message: refusal })
            }
            const assignment = options.assignments.assignments.get(sessionID)
            if (assignment?.telemetry) {
              return yield* execute(contestantShellInput(input as Record<string, unknown>), call).pipe(
                Effect.provideService(ShellTool.Notification, shellNotification(assignment.rootSessionID)),
              )
            }
            const { directory, project } = context.location
            const cwd = path.resolve(directory, typeof params.workdir === "string" ? params.workdir : ".")
            const resources = yield* Effect.promise(() =>
              shellOutsideDirectories(command, cwd, [directory, project.directory]),
            )
            if (resources.length)
              yield* context.permission.assert({
                action: "external_directory",
                resources,
                save: resources,
                sessionID: call.sessionID,
                agent: call.agent,
                source: { type: "tool", messageID: call.messageID, id: call.id },
              })
            return yield* execute(input, call).pipe(Effect.provideService(CheckedShell, `${call.sessionID}:${call.id}`))
          })
        }
      })
    })

    yield* context.tool.hook("execute.before", (event) => {
      if (!arenaSession(options, String(event.sessionID))) return Effect.void
      if (typeof options.gate === "function") return options.gate(String(event.sessionID))
      if (options.gate) return options.gate.wait(String(event.sessionID))
      return Effect.promise(() =>
        waitForToolExecution(String(event.sessionID) as SessionID, stagedTool(event.tool, event.input)),
      )
    })

    // The built-in subagent tool accepts an explicit model override. Pin Arena descendants to the
    // opaque model and bounded reasoning while leaving ordinary sessions untouched.
    yield* context.tool.transform((editor) => {
      const subagent = editor.get("subagent")
      if (!subagent) return
      editor.update("subagent", (tool) => {
        const execute = tool.execute
        tool.execute = (input, call) => {
          if (!arenaSession(options, String(call.sessionID)) || typeof input !== "object" || input === null)
            return execute(input, call)
          const params = input as Record<string, unknown>
          const expected = sessionModel(options, String(call.sessionID))
          const model = allowedArenaModel(params.model, expected) ? params.model : expected
          return execute({ ...params, model }, call)
        }
      })
    })

    // Core tools capture Location when built; providing another layer cannot rehost them.
    // Resolve battle paths against the side before calling them, and check writes independently
    // of Core's location-relative permission names. Descendants use the root side's gate and paths.
    yield* context.tool.transform((editor) => {
      if (typeof editor.list !== "function") return
      for (const info of editor.list()) {
        const original = info.execute
        editor.update(info.id, (tool) => {
          tool.execute = (input, call) => {
            const sessionID = String(call.sessionID)
            return Effect.gen(function* () {
              yield* ensureAssignment(context, options, sessionID)
              if (!arenaSession(options, sessionID)) return yield* original(input, call)
              const assignment = options.assignments.assignments.get(sessionID)!
              const owner = assignment.telemetry ? assignment.rootSessionID : sessionID
              yield* Effect.promise(() => waitForToolExecution(SessionID.make(owner), stagedTool(info.name, input)))
              let params = input
              if (assignment.telemetry) {
                // The system text calls this folder pre-created, and the shell hook makes it only for a command.
                yield* Effect.promise(() => mkdir(scratchDirectory(owner), { recursive: true }).catch(() => undefined))
                const session = yield* context.session
                  .get({ sessionID: call.sessionID })
                  .pipe(
                    Effect.mapError(() => new Tool.Error({ message: "Arena could not load the contestant sandbox." })),
                  )
                const root =
                  owner === sessionID
                    ? session
                    : yield* context.session
                        .get({ sessionID: owner as Session.ID })
                        .pipe(
                          Effect.mapError(
                            () => new Tool.Error({ message: "Arena could not load the contestant sandbox." }),
                          ),
                        )
                const directory = toolExecutionWorktree(SessionID.make(owner)) ?? root.location.directory
                params = yield* battleToolInput({
                  tool: info.name,
                  args: input,
                  directory,
                  rules: root.permissions ?? [],
                  // The shell hook gives the same directory to the side's shells as TMPDIR.
                  tmp: scratchDirectory(owner),
                })
              }
              const provide = toolExecutionProvider(SessionID.make(owner))
              const called = original(params, call).pipe(Effect.provideService(CurrentToolSession, sessionID))
              // A contestant's read is recorded from the bytes the tool itself took from the file,
              // and only once the tool returned them.
              const recorder = assignment.telemetry && info.name === ReadTool.name ? ArenaRuntime.snapshotInputs() : undefined
              const chunks: ReadChunk[] = []
              const execute = recorder
                ? called.pipe(
                    Effect.provideService(ReadTool.Observer, (chunk) => chunks.push(chunk)),
                    Effect.tap(() =>
                      Effect.sync(() => {
                        const read = params as { path?: unknown; offset?: unknown; limit?: unknown }
                        if (typeof read.path !== "string" || read.path.includes("://")) return
                        // The observer names the file the tool resolved and read. A listing has no
                        // read to observe, so its path is resolved the way the tool resolves it.
                        const root = toolExecutionWorktree(SessionID.make(owner))
                        if (!chunks.length && !path.isAbsolute(read.path) && !root) return
                        recorder.recordRead(assignment.rootSessionID, {
                          path: path.resolve(root ?? "/", read.path),
                          offset: typeof read.offset === "number" ? read.offset : undefined,
                          limit: typeof read.limit === "number" ? read.limit : undefined,
                          chunks,
                        })
                      }).pipe(Effect.catchDefect(() => Effect.void)),
                    ),
                  )
                : called
              return yield* provide ? provide(execute) : execute
            })
          }
        })
      }
    })

    // `model.request` sets the request ID, and its retries reuse it. This covers a request that did
    // not pass through that hook, without touching provider state or native context replay in Core.
    yield* context.session.hook(
      "http.request",
      (event) =>
        Effect.sync(() => {
          if (!arenaModel(event.model)) return
          event.request.headers.set(
            "x-arena-request-id",
            event.request.headers.get("x-arena-request-id") ?? randomUUID(),
          )
        }),
      { providerID: String(PROVIDER_ID) },
    )
  })
}

export function contestantPermissionsForSession(
  source: Parameters<typeof ArenaEngineSandbox.permissionRules>[0],
  sandbox: Parameters<typeof ArenaEngineSandbox.permissionRules>[1],
) {
  return ArenaEngineSandbox.permissionRules(source, sandbox)
}

export const ArenaEnginePlugin = { create: createArenaEnginePlugin }

export * as ArenaEngineRuntime from "./plugin.js"
