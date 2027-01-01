import path from "node:path"
import { and, desc, eq, gt, inArray, lt, or } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { Form } from "@opencode/core/form"
import { Permission as CorePermission } from "@opencode/core/permission"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { GoalHold } from "@opencode/core/plugin/goal-hold"
import { Shell } from "@opencode/core/shell"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session as CoreSession } from "@opencode/core/session"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionMove } from "@opencode/core/session/move"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { StepFailedError } from "@opencode/core/session/error"
import { SubagentHold } from "@opencode/core/session/subagent-hold"
import { toSessionError } from "@opencode/core/session/to-session-error"
import type { Goal } from "@opencode/schema/goal"
import type { SessionError } from "@opencode/schema/session-error"
import { SessionMessage } from "@opencode/schema/session-message"
import { Session as SessionSchema } from "@opencode/schema/session"
import { Model } from "@opencode/schema/model"
import { Agent } from "@opencode/schema/agent"
import { WorktreeTable } from "@opencode/core/worktree/sql"
import { FSUtil } from "@opencode/util/fs-util"
import { ID as WorkspaceID } from "@opencode/schema/workspace"
import { Money } from "@opencode/schema/money"
import { ID as FormID } from "@opencode/schema/form"
import { Permission as PermissionSchema } from "@opencode/schema/permission"
import * as Prompt from "@opencode/schema/prompt"
import * as PromptInput from "@opencode/schema/prompt-input"
import { SessionEvent } from "@opencode/schema/session-event"
import * as PermissionV1 from "@opencode/schema/v1/permission"
import * as SessionV1 from "@opencode/schema/v1/session"
import type { Tool } from "@opencode/schema/tool"
import { AbsolutePath } from "@opencode/schema/schema"
import { makeGlobalNode, tags } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { failedAnswer, latestRun, pendingMessage, project, projectSession, partID } from "./projection"
import { joinPrompt, replaceWords } from "./message-attachments"
import { CurrentDirectory } from "@/project/instance-context"
import { getArenaAutoAccept, idleRecovery, setArenaAutoAccept } from "@/arena/engine-runtime"
import { ArenaResponseRecovery } from "@/arena/response-recovery"
import { shellRestartInput } from "@/arena/shell-restart"
import { backgroundWaitInput, battleResumeInput } from "@/arena/resume-note"
import { cancelSessionShells, knownShells, pendingShellsOf, type PendingShell } from "@/arena/engine-runtime/shell"
import { EXTERNAL_WRITE } from "@/arena/contestant"
import { ArenaCommands, type ArenaCommand, type CommandExpansion } from "@/arena/command"
import { ArenaGoal } from "@/arena/goal"
import type {
  ArenaMessageInfo,
  ArenaModel,
  ArenaPart,
  ArenaPermissionReply,
  ArenaQuestionRequest,
  ArenaQuestion,
  ArenaPromptPart,
  ArenaPromptInput,
  ArenaStatus,
  ArenaTranscript,
  SessionCreateInput,
} from "./schema"

export * as SessionV1 from "@opencode/schema/v1/session"
export * as PermissionV1 from "@opencode/schema/v1/permission"
// Arena callers use the retained V1 wire IDs.  They carry the same `msg_` values as Core IDs;
// canonical methods cast at the storage boundary so the projection never becomes a second store.
export { MessageID } from "@opencode/schema/v1/session"
export { ID as SessionID } from "@opencode/schema/session"
export { partID }
export { abandonedAttempts, messagesToGraft } from "./projection"
export const PartID = {
  make: (messageID: SessionMessage.ID, index: number) => partID(messageID, index),
}
export * from "./schema"

export interface DirectoryInterface {
  readonly ref: () => Effect.Effect<Location.Ref>
  readonly provide: <A, E, R>(ref: Location.Ref, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E>
}

/** Host-owned location context. Arena worktrees provide this around each operation. */
export class Directory extends Context.Service<Directory, DirectoryInterface>()("@agent-duel/ArenaDirectory") {}

export { CurrentDirectory }

export interface SessionInterface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionV1.SessionInfo, Error>
  readonly create: (input?: SessionCreateInput) => Effect.Effect<SessionV1.SessionInfo, Error>
  readonly children: (parentID: SessionSchema.ID) => Effect.Effect<SessionV1.SessionInfo[], Error>
  /**
   * The folders of the repository at `root` that sessions are open in, archived ones included. Without a file
   * read, as a session of another project can be on a drive that doesn't answer. A folder of another checkout
   * comes back as the same folder in this one. Empty while an older database is still being imported.
   */
  readonly foldersIn: (root: string) => Effect.Effect<readonly string[], Error>
  /**
   * `from` reads the transcript from that message on. A contestant root is a fork of the whole chat,
   * and a run's thread starts at its prompt, so the forked rows before it need not be read. A message
   * that is not in the transcript, such as a prompt still in the inbox, reads nothing.
   */
  readonly messages: (input: {
    readonly sessionID: SessionSchema.ID
    readonly from?: SessionV1.MessageID
  }) => Effect.Effect<ArenaTranscript, Error>
  /** The transcript `messages` would read once the session's canonical rows are `messages`. Writes nothing. */
  readonly projectMessages: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messages: readonly SessionMessage.Info[]
  }) => Effect.Effect<ArenaTranscript, Error>
  readonly canonicalMessages: (sessionID: SessionSchema.ID) => Effect.Effect<readonly SessionMessage.Info[], Error>
  /**
   * Input Core holds in the session inbox until the runner promotes it at a step boundary, such as
   * a steer sent while the contestant works, projected as the messages it becomes on delivery.
   * `messages` reads the transcript only, so a queued steer is visible only here.
   */
  readonly pending: (input: { readonly sessionID: SessionSchema.ID }) => Effect.Effect<ArenaTranscript, Error>
  /**
   * Withdraw pending inputs, all or none. Fails, and withdraws nothing, when the runner already
   * delivered any of them.
   */
  readonly cancelPending: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messageIDs: readonly SessionV1.MessageID[]
  }) => Effect.Effect<void, Error>
  /**
   * Move pending messages into the transcript without a model request, the way a 1.x steer stayed
   * as an unanswered message when its run was cut off. Returns how many moved.
   */
  readonly deliverPending: (sessionID: SessionSchema.ID) => Effect.Effect<number, Error>
  /** Whether the session is writing the summary that a `/compact` asked for. */
  readonly compactingOnRequest: (sessionID: SessionSchema.ID) => Effect.Effect<boolean, Error>
  readonly getPart: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID: SessionV1.MessageID
    readonly partID: string
  }) => Effect.Effect<ArenaPart | undefined, Error>
  readonly fork: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID?: SessionV1.MessageID
    readonly onMessageMapping?: (mapping: ReadonlyMap<string, SessionV1.MessageID>) => void
  }) => Effect.Effect<SessionV1.SessionInfo, Error>
  readonly updateMessage: (message: ArenaMessageInfo) => Effect.Effect<ArenaMessageInfo, Error>
  /** Update a canonical V2 row after a native path transform, retaining provider state and content. */
  readonly updateCanonicalMessage: (input: {
    readonly sessionID: SessionSchema.ID
    readonly message: SessionMessage.Info
  }) => Effect.Effect<SessionMessage.Info, Error>
  readonly updatePart: (part: ArenaPart) => Effect.Effect<ArenaPart, Error>
  /**
   * `updatePart` for many parts, with one read and one write per message instead of one per part.
   * A message in `bases`, by ID, takes the parts on top of that version instead of its stored row.
   */
  readonly updateParts: (
    parts: readonly ArenaPart[],
    bases?: ReadonlyMap<string, SessionMessage.Info>,
  ) => Effect.Effect<void, Error>
  readonly removeMessage: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID: SessionV1.MessageID
  }) => Effect.Effect<SessionV1.MessageID, Error>
  readonly remove: (sessionID: SessionSchema.ID) => Effect.Effect<void, Error>
  readonly setAgentModel: (input: {
    readonly sessionID: SessionSchema.ID
    readonly agent: string
    readonly model: ArenaModel
    readonly time?: number
  }) => Effect.Effect<void, Error>
  readonly setPermission: (input: {
    readonly sessionID: SessionSchema.ID
    readonly permission: PermissionV1.Ruleset
  }) => Effect.Effect<void, Error>
  readonly copyMessage: (input: {
    readonly sourceSessionID: SessionSchema.ID
    readonly sourceMessageID: SessionV1.MessageID
    readonly targetSessionID: SessionSchema.ID
    readonly targetMessageID: SessionV1.MessageID
    readonly transform?: (message: SessionMessage.Info) => Effect.Effect<SessionMessage.Info, Error>
  }) => Effect.Effect<SessionMessage.Info, Error>
  /** Each message's `seq` in its session. Core's fork keeps a copied row's `seq`. */
  readonly messageSeqs: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyMap<string, number>, Error>
}

export class Session extends Context.Service<Session, SessionInterface>()("@agent-duel/ArenaSession") {}

export interface CancelOptions {
  readonly shells: boolean
}

export interface PromptInterface {
  readonly prompt: (input: ArenaPromptInput) => Effect.Effect<import("./schema").WithParts | undefined, Error>
  readonly loop: (input: {
    readonly interruptedBattleID?: string
    /** When the wait limit stopped this session's background work, for a Retry after it. */
    readonly backgroundWaitAt?: number
    readonly stoppedShellIDs?: readonly string[]
    readonly sessionID: SessionSchema.ID
  }) => Effect.Effect<import("./schema").WithParts | undefined, Error>
  /**
   * The session's latest answer, after the run it has now ends. Unlike `loop` it never starts a
   * run: Core answers the last message again when `resume` finds the session idle.
   */
  readonly join: (input: {
    readonly sessionID: SessionSchema.ID
    /**
     * When the caller began to follow the session. An idle session whose last run failed since then
     * settles on that failure. An older one leaves the last answer standing, as a failed /compact does.
     */
    readonly since?: number
  }) => Effect.Effect<import("./schema").WithParts | undefined, Error>
  /**
   * Admit input into a session that may be working and wake its runner, without waiting for the
   * answer. The runner that owns the turn delivers it at its next step boundary.
   */
  readonly steer: (input: ArenaPromptInput) => Effect.Effect<void, Error>
  /** Interrupts the session and its child job. Stop also ends shells; steering keeps Preview alive. */
  readonly cancel: (sessionID: SessionSchema.ID, options?: CancelOptions) => Effect.Effect<void, Error>
  /** Child results stop starting runs of these sessions until the next `prompt` or `loop` of each. */
  readonly holdChildResults: (sessionIDs: readonly SessionSchema.ID[]) => Effect.Effect<void, Error>
  /** Lets child results start runs of these sessions again, for a prompt that does not go through `prompt` or `loop`. */
  readonly releaseChildResults: (sessionIDs: readonly SessionSchema.ID[]) => Effect.Effect<void, Error>
  /** Whether the session has a run, a running job, or a job result that has not reached its parent. */
  readonly working: (sessionID: SessionSchema.ID) => Effect.Effect<boolean, Error>
  /** The session's background shell commands whose result has not reached it: running, or being delivered. */
  readonly pendingShells: (sessionID: SessionSchema.ID) => Effect.Effect<readonly PendingShell[], Error>
  readonly prepare: () => Effect.Effect<void, Error>
  /** What a message that starts with a slash asks for in the current directory; nothing for plain text. */
  readonly resolveCommand: (text: string) => Effect.Effect<ArenaCommand | undefined, Error>
  /** What a command would send to the session, run in the current directory. Sends and changes nothing. */
  readonly expandCommand: (input: {
    readonly sessionID: SessionSchema.ID
    readonly command: Exclude<ArenaCommand, { kind: "compact" }>
    readonly goalRounds?: number
  }) => Effect.Effect<CommandExpansion, Error>
  /** Compacts the session at its next step boundary. `wait` returns when it ended, and fails if it failed. */
  readonly compact: (input: {
    readonly sessionID: SessionSchema.ID
    readonly wait: boolean
  }) => Effect.Effect<void, Error>
  /** Keeps interrupts from pausing the session's goal, until `endGoal`. */
  readonly holdGoal: (sessionID: SessionSchema.ID) => Effect.Effect<void, Error>
  /** Pauses the goal if it is still active, so nothing continues it. */
  readonly endGoal: (sessionID: SessionSchema.ID, reason: string) => Effect.Effect<void, Error>
  /** Continues a goal that `endGoal` or a restart cut off. */
  readonly rearmGoal: (sessionID: SessionSchema.ID) => Effect.Effect<void, Error>
  readonly goal: (sessionID: SessionSchema.ID) => Effect.Effect<Goal.State | undefined, Error>
  /** Puts back the goal the session had before this one, if this one is still current. */
  readonly restoreGoal: (
    sessionID: SessionSchema.ID,
    goalID: string,
    previous: Goal.State | undefined,
  ) => Effect.Effect<void, Error>
}

export class SessionPrompt extends Context.Service<SessionPrompt, PromptInterface>()(
  "@agent-duel/ArenaSessionPrompt",
) {}

export interface StatusInterface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<ArenaStatus, Error>
}

export class SessionStatus extends Context.Service<SessionStatus, StatusInterface>()(
  "@agent-duel/ArenaSessionStatus",
) {}

export interface PermissionInterface {
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>, Error>
  /** For a rejection, returns the session whose pending request was rejected. */
  readonly reply: (input: ArenaPermissionReply) => Effect.Effect<string | undefined, Error>
  readonly setAutoAccept: (sessionID: string, enabled: boolean) => Effect.Effect<void, Error>
}

export class Permission extends Context.Service<Permission, PermissionInterface>()("@agent-duel/ArenaPermission") {}

export interface QuestionInterface {
  readonly list: () => Effect.Effect<ReadonlyArray<ArenaQuestionRequest>, Error>
  readonly reply: (input: {
    readonly requestID: string
    readonly answers: ReadonlyArray<ReadonlyArray<string>>
  }) => Effect.Effect<void, Error>
  /** Returns the session whose form was dismissed. */
  readonly reject: (requestID: string) => Effect.Effect<string, Error>
}

export class Question extends Context.Service<Question, QuestionInterface>()("@agent-duel/ArenaQuestion") {}

/** Host-provided move operation used when a localized session changes worktree. */
export interface MoveSessionInterface {
  readonly moveSession: (input: {
    readonly sessionID: SessionSchema.ID
    readonly directory: string
    readonly workspaceID?: string
    readonly moveChanges?: boolean
  }) => Effect.Effect<void, Error>
}

export class MoveSessionService extends Context.Service<MoveSessionService, MoveSessionInterface>()(
  "@agent-duel/MoveSession",
) {}

const encodeCanonical = Schema.encodeSync(SessionMessage.Info)

const modelRef = (value: ArenaModel): Model.Ref => ({
  id: value.modelID,
  providerID: value.providerID,
  ...(value.variant ? { variant: Model.VariantID.make(value.variant) } : {}),
})

const epoch = (value: number) => DateTime.makeUnsafe(value)

const currentSessionID = (value: string) => SessionSchema.ID.make(String(value))
/**
 * A queued steer the runner delivered before it could be withdrawn. The app reads `code` and lets
 * the message move into the thread instead of reporting a failed delete.
 */
export class SteerDeliveredError extends Error {
  readonly code = "arena_steer_delivered"
  constructor() {
    super("Arena pending steer was already consumed")
    this.name = "SteerDeliveredError"
  }
}

const currentMessageID = (value: string) => SessionMessage.ID.make(String(value))
const wireMessageID = (value: string) => SessionV1.MessageID.make(String(value))

const currentError = (value: NonNullable<SessionV1.Assistant["error"]>): SessionMessage.Assistant["error"] => {
  const data = value.data
  return {
    type: value.name,
    message: "message" in data ? data.message : value.name,
    ...("statusCode" in data && data.statusCode !== undefined ? { status: data.statusCode } : {}),
    ...("responseBody" in data && data.responseBody !== undefined ? { response: { body: data.responseBody } } : {}),
  }
}

const arenaError = (error: string) => ({ type: "arena", message: error })
const CLEARED = "[Old tool result content cleared]"

const normalizeError = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Error, R> =>
  effect.pipe(Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))))

/**
 * Writes a projected tool output back over the text items it was joined from (`textFromContent` in
 * `projection.ts`), keeping non-text content. A background shell's result is two text items, and a
 * contestant fork writes every part back: putting the joined output in the first item sent the
 * second item's text twice, glued to the end of the first.
 */
const preserveToolContent = (current: readonly Tool.Content[], output: string) => {
  if (output.length === 0) return current
  const texts = current.flatMap((item) => (item.type === "text" ? [item.text] : []))
  if (texts.length === 0) return [...current, { type: "text" as const, text: output }]
  const split = splitToolText(texts, output)
  if (!split) return current
  let position = 0
  return current.flatMap((item): Tool.Content[] => {
    if (item.type !== "text") return [item]
    const text = split[position++]
    return text === undefined ? [] : [{ ...item, text }]
  })
}

/**
 * Splits `output` back into the texts it was joined from, or `undefined` when nothing changed. A
 * text that `output` still ends or starts with is kept; what lies between goes to the first changed
 * item. Endings are matched first so that text added at a boundary stays with the item before it: a
 * path or port that ends one item grows at its end. Text alone cannot place the boundary between two
 * changed items, so they become one.
 */
const splitToolText = (texts: readonly string[], output: string): (string | undefined)[] | undefined => {
  if (output === texts.join("")) return undefined
  let last = texts.length - 1
  let end = output.length
  while (last > 0 && output.endsWith(texts[last], end)) end -= texts[last--].length
  let first = 0
  let start = 0
  while (first < last && start + texts[first].length <= end && output.startsWith(texts[first], start))
    start += texts[first++].length
  return texts.map((text, index) =>
    index < first || index > last ? text : index === first ? output.slice(start, end) : undefined,
  )
}

const locationRef = (input: { readonly directory: string; readonly workspaceID?: string }): Location.Ref =>
  Location.Ref.make({
    directory: AbsolutePath.make(input.directory),
    ...(input.workspaceID ? { workspaceID: WorkspaceID.make(input.workspaceID) } : {}),
  })

const promptFiles = (files: ArenaPromptInput["files"]): PromptInput.Prompt["files"] =>
  files?.map((file) =>
    "uri" in file
      ? file
      : {
          uri: `data:${file.mime};base64,${file.data}`,
          ...(file.name ? { name: file.name } : {}),
        },
  )

const partFiles = (parts: readonly ArenaPromptPart[] | undefined): PromptInput.Prompt["files"] =>
  parts?.flatMap((part) =>
    part.type === "file"
      ? [
          {
            uri: part.url,
            ...(part.filename ? { name: part.filename } : {}),
          },
        ]
      : [],
  )

const formQuestion = (field: Form.Field): ArenaQuestion => {
  const header = field.title ?? field.key
  const question = field.description ? `${header}: ${field.description}` : header
  const options =
    "options" in field && field.options
      ? field.options.map((option) => ({
          label: option.label,
          description: option.description ?? "",
        }))
      : field.type === "boolean"
        ? [
            { label: "true", description: "Yes" },
            { label: "false", description: "No" },
          ]
        : []
  return {
    question,
    header,
    options,
    ...(field.type === "multiselect" ? { multiple: true } : {}),
    ...(field.type === "string" ? { custom: field.custom ?? true } : {}),
  }
}

const formRequest = (form: Form.Info): ArenaQuestionRequest => ({
  id: String(form.id),
  sessionID: String(form.sessionID),
  questions: form.fields.map(formQuestion),
})

function replaceCanonicalPart(
  current: SessionMessage.AssistantContent,
  part: ArenaPart,
): SessionMessage.AssistantContent {
  if (part.type === "text")
    return current.type === "text"
      ? { ...current, text: part.text, native: part.metadata }
      : { type: "text", text: part.text, native: part.metadata }
  if (part.type === "reasoning") {
    if (current.type !== "reasoning") return { type: "reasoning", text: part.text, native: part.metadata }
    return { ...current, text: part.text, native: part.metadata }
  }
  if (part.type !== "tool") return current
  if (current.type !== "tool")
    return {
      type: "tool",
      id: part.callID,
      name: part.tool,
      time: { created: epoch(Date.now()) },
      state: { status: "streaming", input: "" },
    }
  const value = part.state
  if (value.status === "pending")
    return { ...current, id: part.callID, name: part.tool, state: { status: "streaming", input: value.raw } }
  if (value.status === "running")
    return {
      ...current,
      id: part.callID,
      name: part.tool,
      state: { status: "running", input: value.input, metadata: value.metadata ?? {} },
    } as SessionMessage.AssistantContent
  if (value.status === "completed")
    return {
      ...current,
      id: part.callID,
      name: part.tool,
      state: {
        status: "completed",
        input: value.input,
        content:
          value.time.compacted !== undefined
            ? [{ type: "text", text: CLEARED }]
            : preserveToolContent(current.state.status === "completed" ? current.state.content : [], value.output),
        metadata: value.metadata,
      },
    } as SessionMessage.AssistantContent
  return {
    ...current,
    id: part.callID,
    name: part.tool,
    state: { status: "error", input: value.input, error: arenaError(value.error), metadata: value.metadata },
  } as SessionMessage.AssistantContent
}

const updateRow = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  message: SessionMessage.Info,
) {
  const encoded = encodeCanonical(message)
  const { id, type, ...data } = encoded
  // Since OpenCode 2.4 an assistant's content lives in `session_part` rows, and a read appends any inline content
  // after them. The row below carries the whole content inline, so drop the parts first or it reads twice; Core
  // reads inline content as before and moves it back into parts on the next content event. One transaction, so
  // a stop between the two writes cannot leave the message with neither.
  yield* database.db
    .transaction((tx) =>
      Effect.gen(function* () {
        if (message.type === "assistant")
          yield* tx
            .delete(SessionPartTable)
            .where(and(eq(SessionPartTable.message_id, message.id), eq(SessionPartTable.session_id, sessionID)))
            .run()
        yield* tx
          .update(SessionMessageTable)
          .set({ type, time_created: DateTime.toEpochMillis(message.time.created), data })
          .where(and(eq(SessionMessageTable.id, message.id), eq(SessionMessageTable.session_id, sessionID)))
          .run()
      }),
    )
    .pipe(Effect.orDie)
})

const directoryLayer: Layer.Layer<Directory, never, LocationServiceMap.Service> = Layer.effect(
  Directory,
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const ref = () =>
      Effect.gen(function* () {
        return yield* CurrentDirectory
      })
    const provide = <A, E, R>(target: Location.Ref, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(locations.get(target)),
        Effect.provideService(CurrentDirectory, target),
      ) as Effect.Effect<A, E>
    return Directory.of({ ref, provide })
  }),
)

type SessionDeps = CoreSession.Service | Database.Service | Bus.Service | SessionInbox.Service | Directory

const layer: Layer.Layer<Session, never, SessionDeps> =
  Layer.effect(
    Session,
    Effect.gen(function* () {
      const sessions = yield* CoreSession.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const directory = yield* Directory

      // Core's cursor leaves its anchor out, and the anchor has to come first: an answer takes its
      // parentID from the user message before it. The rows after it are read first, so any found
      // were written after the anchor, and the anchor read that follows finds it too.
      const messagesFrom = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, from: SessionMessage.ID) {
        const after = yield* sessions.messages({ sessionID, order: "asc", cursor: { id: from, direction: "next" } })
        const anchor = yield* sessions.message({ sessionID, messageID: from })
        return anchor ? [anchor, ...after] : after
      })

      const messages = Effect.fn("ArenaSession.messages")(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly from?: SessionV1.MessageID
      }) {
        const canonical =
          input.from === undefined
            ? yield* sessions.messages({ sessionID: input.sessionID, order: "asc" })
            : yield* messagesFrom(input.sessionID, currentMessageID(input.from))
        // Without the rows before `from`, a user message there takes the session's current model and
        // agent rather than the last switch before it. A contestant's are set once, right after its
        // fork, and every later prompt and steer asks for the same ones, so the two agree.
        return yield* projectMessages({ sessionID: input.sessionID, messages: canonical })
      })

      const projectMessages = Effect.fn("ArenaSession.projectMessages")(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly messages: readonly SessionMessage.Info[]
      }) {
        const info = yield* sessions.get(input.sessionID)
        return project(input.messages, input.sessionID, info.model, info.agent)
      })

      const pending = Effect.fn("ArenaSession.pending")(function* (input: { readonly sessionID: SessionSchema.ID }) {
        const items = yield* sessions.inbox(input.sessionID)
        const queued = items.flatMap((item) => {
          const message = pendingMessage(item)
          return message ? [message] : []
        })
        if (queued.length === 0) return []
        const info = yield* sessions.get(input.sessionID)
        return project(queued, input.sessionID, info.model, info.agent)
      })

      // Core's cancel takes one item and its own lock, so several in a row could stop halfway once the
      // runner delivers one. Check and cancel them all under the lock promotion takes instead.
      const cancelPending = Effect.fn("ArenaSession.cancelPending")(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly messageIDs: readonly SessionV1.MessageID[]
      }) {
        const ids = input.messageIDs.map(currentMessageID)
        yield* inbox.serialized(
          input.sessionID,
          Effect.gen(function* () {
            const pending = new Set(
              (yield* sessions.inbox(input.sessionID))
                .filter((item) => pendingMessage(item) !== undefined)
                .map((item) => item.id),
            )
            if (ids.some((id) => !pending.has(id))) return yield* Effect.fail(new SteerDeliveredError())
            yield* Effect.forEach(
              ids,
              (inboxID) => bus.publish(SessionEvent.InboxCancelled, { sessionID: input.sessionID, inboxID }),
              { discard: true },
            )
          }),
        )
      })

      // Core's own promotion step, without the model request that follows it: the delivered event
      // writes the message under the inbox ID. Serialized with the runner's promotion, so an item
      // it delivered first is skipped rather than written twice.
      const deliverPending = Effect.fn("ArenaSession.deliverPending")(function* (sessionID: SessionSchema.ID) {
        return yield* inbox.serialized(
          sessionID,
          Effect.gen(function* () {
            const items = (yield* sessions.inbox(sessionID)).filter((item) => pendingMessage(item) !== undefined)
            yield* Effect.forEach(
              items,
              (item) =>
                bus
                  .publish(SessionEvent.InboxDelivered, { sessionID, inboxID: item.id })
                  .pipe(
                    Effect.catchDefect((defect) =>
                      defect instanceof SessionInbox.LifecycleConflict ? Effect.void : Effect.die(defect),
                    ),
                  ),
              { discard: true },
            )
            return items.length
          }),
        )
      })

      const getCanonical = (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) =>
        sessions
          .message({ sessionID, messageID })
          .pipe(
            Effect.flatMap((value) =>
              value ? Effect.succeed(value) : Effect.fail(new Error(`Message not found: ${messageID}`)),
            ),
          )

      const updateMessage = Effect.fn("ArenaSession.updateMessage")(function* (message: ArenaMessageInfo) {
        const current = yield* getCanonical(currentSessionID(message.sessionID), currentMessageID(message.id))
        if (message.role === "assistant" && current.type === "assistant") {
          const updated: SessionMessage.Assistant = {
            ...current,
            agent: Agent.ID.make(message.agent),
            model: {
              id: message.modelID,
              providerID: message.providerID,
              ...(message.variant ? { variant: Model.VariantID.make(message.variant) } : {}),
            },
            time: {
              ...current.time,
              created: epoch(message.time.created),
              ...(message.time.completed === undefined ? {} : { completed: epoch(message.time.completed) }),
            },
            ...(message.error === undefined ? {} : { error: currentError(message.error) }),
            cost: Money.USD.make(message.cost),
            tokens: {
              ...current.tokens,
              input: message.tokens.input,
              output: message.tokens.output,
              reasoning: message.tokens.reasoning,
              cache: message.tokens.cache,
            },
            finish: message.finish as SessionMessage.Assistant["finish"],
          }
          yield* updateRow(database, currentSessionID(message.sessionID), updated)
        }
        return message
      })

      const updateCanonicalMessage = Effect.fn("ArenaSession.updateCanonicalMessage")(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly message: SessionMessage.Info
      }) {
        yield* updateRow(database, input.sessionID, input.message)
        return input.message
      })

      /**
       * Writes parts of one message: one read of it, and one content event or row write. An assistant
       * `base` stands in for the stored row; its content goes out with the parts, the rest of the row stays.
       */
      const updateMessageParts = Effect.fnUntraced(function* (
        parts: readonly ArenaPart[],
        base?: SessionMessage.Info,
      ) {
        const first = parts[0]
        if (!first) return
        const current =
          base?.type === "assistant"
            ? base
            : yield* getCanonical(currentSessionID(first.sessionID), currentMessageID(first.messageID))
        const position = (part: ArenaPart) => Number(part.id.slice(part.id.lastIndexOf("_") + 1))
        if (current.type === "assistant") {
          const content = [...current.content]
          for (const part of parts) {
            const index = position(part)
            if (index in content) content[index] = replaceCanonicalPart(content[index]!, part)
          }
          yield* bus.publish(SessionEvent.MessageContentUpdated, {
            sessionID: first.sessionID,
            messageID: currentMessageID(first.messageID),
            content: content.map((item) => Schema.encodeSync(SessionMessage.AssistantContent)(item)),
          })
        } else if (current.type === "user") {
          let next = current
          for (const part of parts) {
            const index = position(part)
            if (part.type === "text" && index === 0) {
              next = { ...next, ...replaceWords(next.text, next.metadata, part.text) }
            } else if (part.type === "file" && index > 0) {
              const files = [...(next.files ?? [])]
              const comma = part.url.indexOf(",")
              const data = comma === -1 ? "" : part.url.slice(comma + 1)
              files[index - 1] = Prompt.FileAttachment.make({
                data,
                mime: part.mime,
                source: { type: "inline" },
                name: part.filename,
              })
              next = { ...next, files }
            }
          }
          if (next !== current) yield* updateRow(database, first.sessionID as SessionSchema.ID, next)
        }
      })

      const updatePart = Effect.fn("ArenaSession.updatePart")(function* (part: ArenaPart) {
        yield* updateMessageParts([part])
        return part
      })

      const updateParts = Effect.fn("ArenaSession.updateParts")(function* (
        parts: readonly ArenaPart[],
        bases?: ReadonlyMap<string, SessionMessage.Info>,
      ) {
        const byMessage = new Map<string, ArenaPart[]>()
        for (const part of parts) {
          const key = `${part.sessionID}/${part.messageID}`
          const group = byMessage.get(key)
          if (group) group.push(part)
          else byMessage.set(key, [part])
        }
        for (const group of byMessage.values())
          yield* updateMessageParts(group, bases?.get(String(group[0]!.messageID)))
      })

      const copyMessage = Effect.fn("ArenaSession.copyMessage")(function* (input: {
        readonly sourceSessionID: SessionSchema.ID
        readonly sourceMessageID: SessionV1.MessageID
        readonly targetSessionID: SessionSchema.ID
        readonly targetMessageID: SessionV1.MessageID
        readonly transform?: (message: SessionMessage.Info) => Effect.Effect<SessionMessage.Info, Error>
      }) {
        const source = yield* getCanonical(input.sourceSessionID, currentMessageID(input.sourceMessageID))
        const transformed = input.transform ? yield* input.transform(source) : source
        const message = { ...transformed, id: currentMessageID(input.targetMessageID) }
        const encoded = encodeCanonical(message)
        const { type, ...data } = encoded
        const latest = yield* database.db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, input.targetSessionID))
          .orderBy(desc(SessionMessageTable.seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        const seq = (latest?.seq ?? -1) + 1
        yield* database.db
          .insert(SessionMessageTable)
          .values({
            id: currentMessageID(input.targetMessageID),
            session_id: input.targetSessionID,
            type,
            seq,
            time_created: DateTime.toEpochMillis(message.time.created),
            time_updated: Date.now(),
            data,
          })
          .run()
          .pipe(Effect.orDie)
        yield* Bus.reserveSequence(database.db, input.targetSessionID, seq)
        return message
      })

      const messageSeqs = Effect.fn("ArenaSession.messageSeqs")(function* (sessionID: SessionSchema.ID) {
        const rows = yield* database.db
          .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, sessionID))
          .all()
          .pipe(Effect.orDie)
        return new Map(rows.map((row) => [String(row.id), row.seq])) as ReadonlyMap<string, number>
      })

      const fork = Effect.fn("ArenaSession.fork")(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly messageID?: SessionV1.MessageID
        readonly onMessageMapping?: (mapping: ReadonlyMap<string, SessionV1.MessageID>) => void
      }) {
        const source = yield* sessions.messages({ sessionID: input.sessionID, order: "asc" })
        const before = input.messageID ? currentMessageID(input.messageID) : undefined
        const forked = yield* sessions.fork({ sessionID: input.sessionID, before })
        const copied = yield* sessions.messages({ sessionID: forked.id, order: "asc" })
        const mapping = new Map<string, SessionV1.MessageID>()
        source
          .slice(0, before ? source.findIndex((message) => message.id === before) : source.length)
          .forEach((message, index) => {
            const replacement = copied[index]
            if (replacement) mapping.set(message.id, wireMessageID(replacement.id))
          })
        input.onMessageMapping?.(mapping)
        return projectSession(forked)
      })

      return Session.of({
        get: (sessionID) => normalizeError(sessions.get(sessionID).pipe(Effect.map(projectSession))),
        create: (input = {}) =>
          normalizeError(
            Effect.gen(function* () {
              const common = {
                id: input.id,
                title: input.title,
                agent: input.agent ? Agent.ID.make(input.agent) : undefined,
                model: input.model ? modelRef(input.model) : undefined,
                metadata: input.metadata,
                permissions: input.permissions,
              }
              if (input.parentID)
                return yield* sessions.create({ ...common, parentID: input.parentID }).pipe(Effect.map(projectSession))
              const location = input.location
                ? {
                    directory: AbsolutePath.make(input.location.directory),
                    ...(input.location.workspaceID
                      ? { workspaceID: WorkspaceID.make(input.location.workspaceID) }
                      : {}),
                  }
                : yield* directory.ref()
              return yield* sessions.create({ ...common, location }).pipe(Effect.map(projectSession))
            }),
          ),
        children: (parentID) =>
          normalizeError(sessions.list({ parentID }).pipe(Effect.map((result) => result.data.map(projectSession)))),
        foldersIn: Effect.fnUntraced(function* (root) {
          const imported = yield* V1Migration.status().pipe(Effect.provideService(Database.Service, database))
          if (imported.status !== "completed") return []
          return yield* normalizeError(
            database.db
              .selectDistinct({ directory: SessionTable.directory, path: SessionTable.path })
              .from(SessionTable)
              .where(
                or(
                  // By every id the project has had: a new remote changes it, and a session opened through a
                  // link keeps the old one.
                  inArray(
                    SessionTable.project_id,
                    database.db
                      .select({ id: WorktreeTable.project_id })
                      .from(WorktreeTable)
                      .where(eq(WorktreeTable.directory, AbsolutePath.make(root))),
                  ),
                  // And by place, as a folder that once was a repository of its own keeps that id. `0` follows `/`.
                  and(gt(SessionTable.directory, `${root}/`), lt(SessionTable.directory, `${root}0`)),
                ),
              )
              .all()
              .pipe(
                Effect.map((rows) =>
                  rows.flatMap((row) => {
                    if (FSUtil.contains(root, row.directory)) return [row.directory]
                    // Without a path it is from an older version, which had the real directory, so in another checkout.
                    return row.path === null ? [] : [path.resolve(root, row.path)]
                  }),
                ),
              ),
          )
        }),
        messages: (input) => normalizeError(messages(input)),
        projectMessages: (input) => normalizeError(projectMessages(input)),
        canonicalMessages: (sessionID) => normalizeError(sessions.messages({ sessionID, order: "asc" })),
        pending: (input) => normalizeError(pending(input)),
        cancelPending: (input) => normalizeError(cancelPending(input)),
        deliverPending: (sessionID) => normalizeError(deliverPending(sessionID)),
        compactingOnRequest: (sessionID) =>
          normalizeError(
            sessions.messages({ sessionID, type: "compaction", order: "desc", limit: 1 }).pipe(
              Effect.map(
                ([latest]) =>
                  latest?.type === "compaction" && latest.status === "running" && latest.reason === "manual",
              ),
            ),
          ),
        // A pane fetches every photo it shows and each tool call opened, and a contestant root is a
        // fork of the whole chat, so this reads the one row: a part is projected from its own message
        // alone. The session's model and agent only fill in the message's info, which is not returned.
        getPart: (input) =>
          normalizeError(
            Effect.gen(function* () {
              const message = yield* sessions.message({
                sessionID: input.sessionID,
                messageID: currentMessageID(input.messageID),
              })
              if (!message) return undefined
              return project([message], input.sessionID)[0]?.parts.find((part) => part.id === input.partID)
            }),
          ),
        fork: (input) => normalizeError(fork(input)),
        updateMessage: (message) => normalizeError(updateMessage(message)),
        updateCanonicalMessage: (input) => normalizeError(updateCanonicalMessage(input)),
        updatePart: (part) => normalizeError(updatePart(part)),
        updateParts: (parts, bases) => normalizeError(updateParts(parts, bases)),
        removeMessage: (input) =>
          normalizeError(
            Effect.gen(function* () {
              const messageID = currentMessageID(input.messageID)
              // A noReply prompt is durable in Core's inbox until the runner promotes it.  Arena
              // discard/interrupt paths address it by message ID, so cancel the admission before
              // touching canonical rows; deleting SQL alone would leave the prompt executable.
              const pending = yield* sessions.inbox(input.sessionID)
              if (pending.some((item) => item.id === messageID)) {
                yield* sessions.cancelInbox({ sessionID: input.sessionID, inboxID: messageID })
                return input.messageID
              }
              yield* database.db
                .delete(SessionMessageTable)
                .where(and(eq(SessionMessageTable.id, messageID), eq(SessionMessageTable.session_id, input.sessionID)))
                .run()
                .pipe(Effect.orDie)
              return input.messageID
            }),
          ),
        remove: (sessionID) => normalizeError(sessions.remove(sessionID)),
        setAgentModel: (input) =>
          normalizeError(
            Effect.gen(function* () {
              yield* sessions.switchAgent({ sessionID: input.sessionID, agent: Agent.ID.make(input.agent) })
              yield* sessions.switchModel({ sessionID: input.sessionID, model: modelRef(input.model) })
            }),
          ),
        setPermission: (input) =>
          normalizeError(
            sessions.setPermissions({
              sessionID: input.sessionID,
              permissions: input.permission.map((rule) => ({
                // Core asks for external-directory approval first, then applies
                // edit rules to the concrete file resource.
                action: rule.permission === EXTERNAL_WRITE ? "edit" : rule.permission,
                resource: rule.pattern,
                effect: rule.action,
              })),
            }),
          ),
        copyMessage: (input) => normalizeError(copyMessage(input)),
        messageSeqs: (sessionID) => normalizeError(messageSeqs(sessionID)),
      })
    }),
  )

export const locationServiceMapNode = LayerNode.unbound(LocationServiceMap.Service, tags.values.global)
export const directoryNode = makeGlobalNode({
  service: Directory,
  layer: directoryLayer,
  deps: [locationServiceMapNode],
})
export const sessionNode = makeGlobalNode({
  service: Session,
  layer,
  deps: [CoreSession.node, Database.node, Bus.node, SessionInbox.node, directoryNode],
})
export const node = sessionNode

const promptLayer: Layer.Layer<
  SessionPrompt,
  never,
  CoreSession.Service | Session | Directory | Job.Service | KV.Service
> = Layer.effect(
  SessionPrompt,
  Effect.gen(function* () {
    const sessions = yield* CoreSession.Service
    const arena = yield* Session
    const directory = yield* Directory
    const jobs = yield* Job.Service
    const kv = yield* KV.Service
    // A failed drain comes back as an error, not as the errored assistant that 1.x returned.
    // Settle on that assistant instead, so the run fails the way Arena classifies (and offers
    // Retry for). Interruption is not an error here and still ends the loop.
    const failedRun = Effect.fnUntraced(function* (
      transcript: ArenaTranscript,
      started: number,
      error: SessionError.Error,
      failure?: Parameters<typeof toSessionError>[0],
    ) {
      const failed = failedAnswer(transcript, error, { started, now: yield* Clock.currentTimeMillis })
      if (!failed) return yield* Effect.fail(failure ?? new StepFailedError({ error }))
      return failed
    })
    // The idle session's messages. A run can start on its own right after the wait, so read again
    // when one works or ended since: half of its work would hide how it ends.
    const settled = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      while (true) {
        yield* sessions.wait(sessionID)
        const messages = yield* sessions.messages({ sessionID, order: "asc" })
        if ((yield* sessions.active).has(sessionID)) continue
        const [newest] = yield* sessions.messages({ sessionID, type: "idle", order: "desc", limit: 1 })
        if (newest?.id === messages.findLast((message) => message.type === "idle")?.id)
          return { messages, transcript: yield* arena.projectMessages({ sessionID, messages }) }
      }
    })
    const lastAnswer = (transcript: ArenaTranscript) => transcript.findLast((entry) => entry.info.role === "assistant")
    // Core starts another run at once for input queued behind a finished or failed one, such as a
    // child's result, and that run can finish the work or fail. So the session's latest run decides how
    // the side did. A refusal is final: `latestRun` keeps it over later runs, and one that the first run
    // ends with is not waited for, since the side's end stops what still runs.
    const settle = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, started: number) {
      const [before] = yield* sessions.messages({ sessionID, type: "idle", order: "desc", limit: 1 })
      const failure = yield* sessions.resume(sessionID).pipe(
        Effect.as(undefined),
        Effect.catch((cause) => Effect.succeed(cause)),
      )
      if (failure !== undefined && toSessionError(failure).type === "provider.content-filter")
        return yield* failedRun(yield* arena.messages({ sessionID }), started, toSessionError(failure), failure)
      const { messages, transcript } = yield* settled(sessionID)
      const latest = latestRun(messages, before?.id)
      if (latest?.outcome === "failed" || (failure !== undefined && latest === undefined))
        return yield* failedRun(transcript, started, latest?.error ?? toSessionError(failure), failure)
      if (failure !== undefined && latest?.outcome === "interrupted") return yield* Effect.interrupt
      return lastAnswer(transcript)
    })
    const loop = Effect.fn("ArenaSessionPrompt.loop")(function* (
      input: Parameters<PromptInterface["loop"]>[0],
      /** When this run's work was admitted; a prompt admits it before the loop joins. */
      admittedAt?: number,
    ) {
      const notes = [
        ...(input.interruptedBattleID ? [battleResumeInput(input.sessionID, input.interruptedBattleID)] : []),
        ...(input.backgroundWaitAt === undefined ? [] : [backgroundWaitInput(input.sessionID, input.backgroundWaitAt)]),
        shellRestartInput(input.sessionID, input.stoppedShellIDs),
      ]
      for (const note of notes) {
        if (!note) continue
        const messages = yield* sessions.messages({ sessionID: input.sessionID })
        const inbox = yield* sessions.inbox(input.sessionID)
        const exists = [...messages, ...inbox].some((message) => message.id === note.id)
        if (!exists)
          yield* sessions.synthetic({
            sessionID: input.sessionID,
            id: SessionMessage.ID.make(note.id),
            text: note.text,
            resume: false,
          })
      }
      yield* SubagentHold.release(input.sessionID)
      return yield* settle(input.sessionID, admittedAt ?? (yield* Clock.currentTimeMillis))
    })
    const join = Effect.fn("ArenaSessionPrompt.join")(function* (
      input: Parameters<PromptInterface["join"]>[0],
    ) {
      if ((yield* sessions.active).has(input.sessionID))
        return yield* settle(input.sessionID, yield* Clock.currentTimeMillis)
      const { messages, transcript } = yield* settled(input.sessionID)
      if (input.since !== undefined) {
        const since = input.since
        const followed = messages.filter(
          (message) => message.type !== "idle" || DateTime.toEpochMillis(message.time.created) >= since,
        )
        const last = latestRun(followed, undefined)
        if (last?.outcome === "failed")
          return yield* failedRun(transcript, input.since, last.error ?? toSessionError(undefined))
      }
      return lastAnswer(transcript)
    })
    // Admission is durable once it returns. `wake` starts the runner, or rings the doorbell of the
    // one already running so it drains again before it goes idle.
    const admit = Effect.fn("ArenaSessionPrompt.admit")(function* (input: ArenaPromptInput, wake: boolean) {
      const prompt = joinPrompt(input.text, input.parts)
      const metadata = {
        ...(input.metadata ?? {}),
        ...prompt.metadata,
        ...(input.system !== undefined ? { arenaSystem: input.system } : {}),
      }
      const location = yield* directory.ref()
      yield* directory.provide(
        location,
        Effect.gen(function* () {
          const entries = yield* InstructionEntry.Service
          if (input.system === undefined) {
            yield* entries.remove({ sessionID: input.sessionID, key: InstructionEntry.Key.make("arena") })
          } else {
            yield* entries.put({
              sessionID: input.sessionID,
              key: InstructionEntry.Key.make("arena"),
              value: input.system,
            })
          }
        }),
      )
      if (input.agent) yield* sessions.switchAgent({ sessionID: input.sessionID, agent: Agent.ID.make(input.agent) })
      if (input.model) {
        yield* sessions.switchModel({
          sessionID: input.sessionID,
          model: modelRef({
            ...input.model,
            ...(input.variant ? { variant: Model.VariantID.make(input.variant) } : {}),
          }),
        })
      }
      const admittedAt = yield* Clock.currentTimeMillis
      yield* sessions.prompt({
        sessionID: input.sessionID,
        id: input.messageID ? currentMessageID(input.messageID) : undefined,
        text: prompt.text,
        files: [...(promptFiles(input.files) ?? []), ...(partFiles(input.parts) ?? [])],
        agents: input.agents,
        skills: input.skills,
        metadata,
        delivery: input.delivery,
        resume: wake,
      })
      return admittedAt
    })
    return SessionPrompt.of({
      prompt: (input) =>
        normalizeError(
          Effect.gen(function* () {
            const admittedAt = yield* admit(input, input.noReply !== true)
            if (input.noReply === true) return undefined
            // Core prompt admission is durable; waiting here ensures callers receive the terminal
            // assistant projection rather than a cached or fabricated transcript.
            return yield* loop({ sessionID: input.sessionID }, admittedAt)
          }),
        ),
      steer: (input) => normalizeError(admit(input, true).pipe(Effect.asVoid)),
      loop: (input) => normalizeError(loop(input)),
      join: (input) => normalizeError(join(input)),
      cancel: (sessionID, options) =>
        normalizeError(
          Effect.gen(function* () {
            yield* sessions.interrupt(sessionID, { resume: false })
            yield* jobs.cancel(sessionID)
            if (options?.shells) {
              const ref = yield* directory.ref()
              // Recovery at startup cancels from a fiber that carries no services of its own.
              yield* directory.provide(
                ref,
                cancelSessionShells(sessionID).pipe(Effect.provideService(Job.Service, jobs)),
              )
            }
          }),
        ),
      holdChildResults: (sessionIDs) =>
        Effect.forEach(sessionIDs, (sessionID) => SubagentHold.hold(sessionID), { discard: true }),
      releaseChildResults: (sessionIDs) =>
        Effect.forEach(sessionIDs, (sessionID) => SubagentHold.release(sessionID), { discard: true }),
      working: (sessionID) =>
        Effect.gen(function* () {
          if ((yield* sessions.active).has(sessionID)) return true
          const job = yield* jobs.get(sessionID)
          // Delivery removes a job that has a notification, so a finished one still has a result to
          // deliver. Foreground jobs have none, and their results are already in the tool call.
          return job !== undefined && (job.status === "running" || job.notificationID !== undefined)
        }),
      pendingShells: (sessionID) =>
        normalizeError(
          Effect.gen(function* () {
            const items = yield* jobs.backgroundJobs
            if (!items.some((item) => item.kind === "shell" && item.sessionID === sessionID)) return []
            const ref = yield* directory.ref()
            const { shells, known } = yield* directory.provide(
              ref,
              Effect.gen(function* () {
                return { shells: yield* (yield* Shell.Service).list(), known: yield* knownShells(items, sessionID) }
              }),
            )
            return pendingShellsOf(items, shells, sessionID, known)
          }),
        ),
      prepare: () => Effect.void,
      resolveCommand: (text) =>
        normalizeError(
          directory.ref().pipe(Effect.flatMap((ref) => directory.provide(ref, ArenaCommands.resolve(text)))),
        ),
      expandCommand: (input) =>
        normalizeError(
          directory.ref().pipe(Effect.flatMap((ref) => directory.provide(ref, ArenaCommands.expand(input)))),
        ),
      compact: ({ sessionID, wait }) =>
        normalizeError(
          Effect.gen(function* () {
            const admitted = yield* sessions.compact({ sessionID, delivery: "steer" })
            if (!wait) return
            yield* sessions.wait(sessionID)
            const messages = yield* sessions.messages({ sessionID, type: "compaction", order: "desc", limit: 1 })
            const compaction = messages[0]
            if (compaction?.type !== "compaction" || compaction.id !== admitted.id)
              return yield* Effect.fail(new Error("The compaction did not finish"))
            if (compaction.status === "failed") return yield* Effect.fail(new Error(compaction.error.message))
          }),
        ),
      holdGoal: (sessionID) => GoalHold.hold(sessionID),
      endGoal: (sessionID, reason) => normalizeError(ArenaGoal.end(kv, sessionID, reason)),
      rearmGoal: (sessionID) => normalizeError(ArenaGoal.rearm(kv, sessionID)),
      goal: (sessionID) => normalizeError(ArenaGoal.read(kv, sessionID)),
      restoreGoal: (sessionID, goalID, previous) =>
        normalizeError(ArenaGoal.restore(kv, sessionID, goalID, previous)),
    })
  }),
)

export const promptNode = makeGlobalNode({
  service: SessionPrompt,
  layer: promptLayer,
  deps: [CoreSession.node, sessionNode, directoryNode, Job.node, KV.node],
})

const statusLayer: Layer.Layer<SessionStatus, never, CoreSession.Service> = Layer.effect(
  SessionStatus,
  Effect.gen(function* () {
    const sessions = yield* CoreSession.Service
    return SessionStatus.of({
      get: (sessionID) =>
        normalizeError(
          Effect.gen(function* () {
            if (!(yield* sessions.active).has(sessionID)) return { type: "idle" } as const
            // Core keeps a scheduled retry on the open assistant until the next attempt starts. The
            // pane shows it as "Waiting for network", "Waiting for sign-in" or "Continuing after
            // model timeout".
            const [latest] = yield* sessions
              .messages({ sessionID, type: "assistant", order: "desc", limit: 1 })
              .pipe(Effect.orElseSucceed(() => []))
            const retry = latest?.type === "assistant" && !latest.time.completed ? latest.retry : undefined
            if (!retry) {
              // As in 1.x, the recovery attempt after a model timeout keeps its label until it ends.
              const recovery = idleRecovery(sessionID)
              if (recovery === undefined) return { type: "busy" } as const
              return {
                type: "retry",
                attempt: recovery,
                message: ArenaResponseRecovery.IDLE_RECOVERING,
                next: Date.now(),
              } as const
            }
            return {
              type: "retry",
              attempt: retry.attempt,
              message: retry.error.message,
              next: DateTime.toEpochMillis(retry.at),
            } as const
          }),
        ),
    })
  }),
)

export const statusNode = makeGlobalNode({ service: SessionStatus, layer: statusLayer, deps: [CoreSession.node] })

const permissionLayer: Layer.Layer<Permission, never, Directory> = Layer.effect(
  Permission,
  Effect.gen(function* () {
    const directory = yield* Directory
    const inLocation = <A, E>(effect: Effect.Effect<A, E, CorePermission.Service>) =>
      Effect.gen(function* () {
        const ref = yield* directory.ref()
        return yield* directory.provide(ref, effect)
      }) as Effect.Effect<A, E>
    return Permission.of({
      list: () =>
        normalizeError(
          inLocation(
            Effect.gen(function* () {
              const permissions = yield* CorePermission.Service
              const pending = yield* permissions.list()
              const wire = (request: CorePermission.Request): PermissionV1.Request => ({
                id: PermissionV1.ID.make(request.id),
                sessionID: request.sessionID as PermissionV1.Request["sessionID"],
                permission: request.action,
                patterns: [...request.resources],
                metadata: request.metadata ?? {},
                always: [...(request.save ?? [])],
                ...(request.source?.type === "tool"
                  ? { tool: { messageID: request.source.messageID, callID: request.source.id } }
                  : {}),
              })
              if (!pending.length || !pending.some((request) => getArenaAutoAccept(String(request.sessionID))))
                return pending.map(wire)
              const accepted = pending.filter(
                (request) => getArenaAutoAccept(String(request.sessionID)) && request.action !== "external_directory",
              )
              yield* Effect.forEach(
                accepted,
                (request) => permissions.reply({ requestID: request.id, reply: "once" }).pipe(Effect.ignore),
                { discard: true },
              )
              return (yield* permissions.list()).map(wire)
            }),
          ),
        ),
      reply: (input) =>
        normalizeError(
          inLocation(
            Effect.gen(function* () {
              const permissions = yield* CorePermission.Service
              const requestID = PermissionSchema.ID.make(input.requestID)
              const request = input.reply === "reject" ? yield* permissions.get(requestID) : undefined
              yield* permissions.reply({ requestID, reply: input.reply, message: input.message })
              return request?.sessionID
            }),
          ),
        ),
      setAutoAccept: (sessionID, enabled) =>
        normalizeError(
          Effect.gen(function* () {
            setArenaAutoAccept(sessionID, enabled)
          }),
        ),
    })
  }),
)

export const permissionNode = makeGlobalNode({ service: Permission, layer: permissionLayer, deps: [directoryNode] })

const questionLayer: Layer.Layer<Question, never, Directory> = Layer.effect(
  Question,
  Effect.gen(function* () {
    const directory = yield* Directory
    const inLocation = <A, E>(effect: Effect.Effect<A, E, Form.Service>) =>
      Effect.gen(function* () {
        const ref = yield* directory.ref()
        return yield* directory.provide(ref, effect)
      }) as Effect.Effect<A, E>
    return Question.of({
      list: () =>
        normalizeError(
          inLocation(
            Effect.gen(function* () {
              const forms = yield* Form.Service
              return (yield* forms.list()).map(formRequest)
            }),
          ),
        ),
      reply: (input) =>
        normalizeError(
          inLocation(
            Effect.gen(function* () {
              const forms = yield* Form.Service
              const form = yield* forms.get(FormID.make(input.requestID))
              const answer = Object.fromEntries(
                form.fields.map((field, index) => {
                  const values = input.answers[index] ?? []
                  const first = values[0] ?? ""
                  if (field.type === "number" || field.type === "integer") return [field.key, Number(first)]
                  if (field.type === "boolean") return [field.key, first === "true"]
                  if (field.type === "multiselect") return [field.key, [...values]]
                  return [field.key, first]
                }),
              )
              yield* forms.reply({ id: form.id, answer })
            }),
          ),
        ),
      reject: (requestID) =>
        normalizeError(
          inLocation(
            Effect.gen(function* () {
              const forms = yield* Form.Service
              const form = yield* forms.get(FormID.make(requestID))
              yield* forms.cancel(form.id)
              return form.sessionID
            }),
          ),
        ),
    })
  }),
)

export const questionNode = makeGlobalNode({ service: Question, layer: questionLayer, deps: [directoryNode] })

const moveLayer: Layer.Layer<MoveSessionService, never, CoreSession.Service> = Layer.effect(
  MoveSessionService,
  Effect.gen(function* () {
    const sessions = yield* CoreSession.Service
    return MoveSessionService.of({
      moveSession: (input) =>
        normalizeError(
          sessions.move({
            sessionID: input.sessionID,
            directory: AbsolutePath.make(input.directory),
            ...(input.workspaceID ? { workspaceID: WorkspaceID.make(input.workspaceID) } : {}),
          }),
        ),
    })
  }),
)

export const MoveSession = {
  Service: MoveSessionService,
  layer: moveLayer,
} as const

/**
 * The complete Arena session facade.  Hosts provide the current Core globals once and install
 * this layer alongside their routes; Directory then resolves the request's LocationServiceMap
 * through CurrentDirectory for permission and question operations.
 */
const sessionPromptLayer = Layer.provideMerge(promptLayer, layer)

export const runtimeLayer = Layer.mergeAll(
  sessionPromptLayer,
  statusLayer,
  permissionLayer,
  questionLayer,
  moveLayer,
).pipe(Layer.provide(directoryLayer))

export const arenaSessionRuntimeLayer = runtimeLayer

export const moveNode = makeGlobalNode({ service: MoveSessionService, layer: moveLayer, deps: [CoreSession.node] })

export { project }
export * as SessionRuntime from "./index"
