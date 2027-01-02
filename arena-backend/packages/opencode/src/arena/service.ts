import {
  Session,
  SessionPrompt,
  SessionStatus,
  Permission,
  Question,
  MoveSessionService,
  SteerDeliveredError,
  abandonedAttempts,
  messagesToGraft,
  type CancelOptions,
} from "./session-runtime"
import {
  contentFilterMessage,
  SESSION_REJECTED_RETRY_MESSAGE,
  TERMS_WAIT_MESSAGE,
} from "@agent-duel/arena-service/request-error"
import { ARENA_SENT_AT, unansweredLimitedReply } from "./session-runtime/projection"
import { copyKeepingReferences } from "./compaction-reference"
import { messagePieces } from "./session-runtime/message-attachments"
import { KeyedMutex } from "@opencode/core/effect/keyed-mutex"
import { awaitedShells, closeShellTurn, openShellTurn, SERVER_CHECK_INTERVAL_MS } from "./engine-runtime/shell"
import { ArenaActivity } from "./activity"
import { ChildWaitLimitError, withChildWaitLimit } from "./child-wait"
import { createPromptDeclines } from "./prompt-declines"
import { Stream } from "effect"
import { createArenaStream, type Frame as ArenaStreamFrame } from "./stream"
import { execFile as nodeExecFile } from "child_process"
import { createHash, randomBytes } from "crypto"
import { realpathSync, type BigIntStats } from "fs"
import { lstat, mkdir, readdir, readFile, realpath, rm, statfs } from "fs/promises"
import {
  basename,
  dirname,
  isAbsolute as isAbsolutePath,
  join,
  relative as relativePath,
  resolve as resolvePath,
} from "path"
import { homedir } from "os"
import { promisify } from "util"
import { Model as ModelV2 } from "@opencode/schema/model"
import { Provider as ProviderV2 } from "@opencode/schema/provider"
import { PermissionV1 } from "@opencode/schema/permission-v1"
import { SessionV1 } from "./session-shape"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect"
import { Config } from "@/config/config"
import { InstanceStore } from "@/project/instance-store"
import { Git } from "@/git"
import {
  clearPushReceipt,
  requestedWinnerPr,
  createWinnerPullRequest,
  publishWinner,
  readPushProposal,
  winnerPublishOffer,
  type PushOutcome,
} from "./winner-push"
import { blockedPublishing, type BlockedPublishing } from "./blocked-publishing"
import { Image } from "@/image/image"
import { ARENA_OFFLINE_MESSAGE, SessionRetry } from "@/session/retry"
import { ArenaResponseRecovery } from "./response-recovery"
import { withIdleCleanup } from "./engine-runtime/idle"
import { clearArenaAutoAccept } from "./engine-runtime/auto-accept"
import { MessageID, PartID, SessionID } from "@/session/schema"
import {
  clearToolExecutionEnvironment,
  gateToolExecution,
  isToolExecutionGated,
  waitForToolExecution,
} from "@/session/tool-execution-gate"
import {
  BATTLE_GOAL_ROUNDS,
  describeForJudge as describeCommandForJudge,
  expandedPrompt,
  goalControl,
  isPortable,
  parse as parseCommand,
  type ArenaCommand,
  type CommandExpansion,
} from "./command"
import { ArenaGoal } from "./goal"
import { Form } from "@opencode/schema/form"
import type { Goal } from "@opencode/schema/goal"
const QuestionID = Form.ID
import { hostRepoPath, isolatedRoot, Worktree } from "@/worktree"
import { TRASH_DIRNAME } from "@/util/discard-tree"
import { ArenaOrphanPools } from "./orphan-pools"
import { ArenaUnvotedRelease } from "./unvoted-release"
import { arenaDirectory } from "./database-upgrade"
import { ArenaDiskSpace } from "./disk-space"
import { ArenaGitCorruption } from "./git-corruption"
import { ArenaMemorySpace } from "./memory-space"
import { LOCAL_STATE_DIRNAME, localStatePath, PRIVATE_REF_PREFIXES } from "@/worktree/layout"
import { ensureLocalStateExcluded } from "@/worktree/local-state-exclude"
import { ignoreForFileProviderSync } from "@/util/file-provider-ignore"
import { isRecord } from "@/util/record"
import { generate as generateComparison, skip as skipComparison } from "./comparison"
import { expireCopiedReasoning } from "./reasoning"
import { copyRewindTrees } from "./rewind-trees"
import { canonicalizeTranscriptPaths } from "./canonical-path"
import { captureLoadedSetup, turnInstructions, withTurnInstructions } from "./loaded-setup"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import {
  arenaTurnEnvironments,
  localizeArenaPreviewUrls,
  producingArenaEnvironment,
  retargetArenaTranscriptPart,
} from "./port-retarget"
import { showedOutput } from "./comparison-activity"
import { ArenaContestant, contestantPermissions } from "./contestant"
import {
  battleAssignmentsDecided,
  checkBattleReply,
  createBattleAssignments,
  createSingleAssignment,
  invalidateBattleDecision,
  resolveAssignments,
  submittedVote,
  type CastVote,
} from "./assignment-client"
import type { BattleAssignmentDecision } from "@agent-duel/arena-service/assignment-decision"
import { BattleLimitError, confirmedBattleLimit, confirmedLimitFor, followUpTarget } from "./spending-limit"
import { ArenaAttachments } from "./attachments"
import { forkSessionInto, type ArenaFork } from "./fork"
import {
  acceptedFailedSide,
  battleNeverSetUp,
  canAcceptFailed,
  canDiscardBattle,
  canReopenInterruptedBattle,
  canResumeBattle,
  battleRetries,
  canTie,
  canVote,
  completedBeforeHalt,
  discardStage,
  chatSlug,
  generationName,
  hasCurrentResult,
  identitiesRevealed,
  INTERRUPTED_RUN_MESSAGE,
  interruptedComparisonState,
  isFinalState,
  isStoppingBattle,
  isParkedPromotion,
  isStopAbort,
  failedBeforeHalt,
  operationID,
  spareName,
  stoppedResolution,
  turnID as makeTurnID,
  voteDiscardedReason,
  voteResolution,
  runFailure,
  type AbortableState,
  type BattleState,
  type RetryAction,
  type RunFailure,
  type Side,
  type DiscardReason,
  type DiscardStage,
  RESULT_NOT_SAVED_MESSAGE,
  SIDE_FILES_DELETED_MESSAGE,
  type StopResolution,
  type Vote,
} from "./domain"
import {
  acceptWinnerConflicts,
  allocateBattleBaseRef,
  nextUnclaimedTurnIndex,
  refRoot,
  changedBetweenBases,
  compare,
  comparisonFiles,
  comparisonTrees,
  containsCommit,
  diffHostRefs,
  finalize,
  finishWinnerPromotion,
  hasOwnCheckout,
  importResultRefs,
  inspectCanonical,
  readCanonicalBranch,
  readComparisonFile,
  readResultRefs,
  removeBrokenPrivateRefs,
  mirrorCanonicalRefs,
  OperationError,
  inspectBranchTarget,
  observeWinnerRefs,
  refLabel,
  reportCheckoutMove,
  type CheckoutMove,
  type ObservedRef,
  type PublicChoice,
  promoteWinnerState,
  refBackupName,
  replayConflicts,
  repositoryOperation,
  holdWinnerRefs,
  editsFingerprint,
  type RefWrite,
  PublicEditsAtRiskError,
  recoverFailedPromotion,
  removeRef,
  repositoryKey,
  requireBattleGit,
  selectResult,
  snapshotBase,
  snapshotHostRefs,
  syncContestantState,
  TRUNK_CONFLICT_OPERATION,
  unresolvedConflictPaths,
  verifyContestantState,
  type FinalizedResult,
  type RefChange,
  type SnapshotBase,
  STAT_TRACKED,
} from "./git"
import { finalizedFile, finalizedTree, liveFile, liveTree } from "./inspection"
import type { RefOutcome } from "./ref-types"
import {
  answerFor,
  decideRef,
  mergeAnswers,
  resolveRef,
  type BranchAction,
  type PlannedRef,
  type ReviewAnswer,
  type ReviewItem,
} from "./branch-review"
import { contestant, highReasoning, medium, xhighReasoning } from "./model-profile"
import { ArenaMetrics } from "./metrics"
import { jsonValue, parseSnapshot, project } from "./public"
import { ArenaSchema } from "./schema"
import { ArenaPrivacy } from "./privacy"
import { buildIdentity, resolveBuildMetadata } from "./provenance"
import { ArenaTranscriptArtifact } from "./transcript-artifact"
import { ArenaTranscript, promptBoundary } from "./transcript"
import { archivedMessages, archivedPart, archivedSessions, archivedThread } from "./archived-run"
import { excludeFromBackup } from "./backup-exclusion"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import type {
  ApplyBaseChoice,
  ChatDocument,
  CapturedService,
  CopyOmission,
  HiddenAssignment,
  ReviewEventDocument,
  ReviewEventInput,
  ReviewIngestResult,
  RunDocument,
  RunFinalizationTimings,
  PartialApply,
  SessionArchiveDocument,
  SingleAgentVote,
  SingleAgentModelSize,
  TurnDocument,
  SlotSyncTimings,
  TurnSetupTimings,
  WarmPreparation,
  WarmWorktreeRecord,
} from "./records"
import { battleMetricsSchemaVersion, reviewFlushLimit, runTelemetryVersion } from "./records"
import {
  enabled,
  onRunFailure,
  recoverOnce,
  registry,
  setTelemetry,
  shellLedgerDirectory,
  snapshotInputs,
  store as runtimeStore,
} from "./runtime"
import { stopOrphanShells } from "./engine-runtime/shell-ledger"
import { Shell } from "@opencode/core/shell"
import { recordStoppedShells } from "./shell-restart"
import { create as createTelemetry } from "./telemetry"
import { workedMs } from "./user-wait"
import { Recorder } from "./events"
import { SleepWatch } from "./sleep-watch"
import {
  createArenaOperationTracker,
  mergeOperationProgress,
  type ArenaActiveOperation,
  type ArenaOperationProgress,
} from "./operation-tracker"
import {
  allocatePreview,
  endOwnership,
  environment as previewEnvironment,
  hostnameForAlias as previewHostnameForAlias,
  observe as observePreview,
  PORT_ALIASES,
  anyListening,
  releaseTakenBank,
  route as previewRoute,
  sequentialAllocator,
  url as previewUrl,
  type PreviewRoute,
} from "./preview"
import {
  applyIgnoredResync,
  createIgnoredContentSnapshot,
  differentlyLeftOut,
  fingerprintCopiedContent,
  ignoredRootsMismatch,
  isOSMetadata,
  listIgnoredRoots,
  matchCopiedContent,
  matchesIgnoredContentSnapshot,
  planIgnoredResync,
  treeDigest,
  type CopyManifest,
  type CopyManifestEntry,
  type RootObservation,
  type SlotRootRecord,
} from "./copy-snapshot"
import { carryWinnerDotenvFiles } from "./dotenv-carry"
import {
  assignProxyRoutes,
  captureOwnedServices,
  pauseOwnedProcessGroups,
  persistedProxyRoutes,
  resumeProcessGroups,
  sameServices,
  sharedProcessTable,
  stopOwnedServices,
  servicesInUse,
  terminalOpenUnder,
  type ServiceAdapter,
} from "./services"
import { buildEnvironmentTransition } from "./transition"
import { forgetScheduledRetry } from "./engine-runtime/request"
import { createIgnoredJournal, createSlotWatch, watcherBackendUnavailable, type JournalMark } from "./environment-watch"
import { processDirectories, type WorkingProcess } from "./process-directories"
import { FileHeldError, stillHeld, withHeldFilesReleased } from "./held-files"
import { busySlotError, heldFolderFailure, slotHolderNames, stopSlotLeftovers } from "./slot-holders"
import { causeMessage } from "./cause-message"
import type { Store } from "./mongo"
import { arenaCredentials } from "./credentials"

const encoder = new TextEncoder()
const contestantWorktreeInstruction =
  "Git is prepared at the frozen base in an isolated worktree. Work in $(pwd). Branch changes in this worktree are part of your result. Port aliases belong only to this contestant environment. Earlier turns ran in environments that are now closed. Their ports and preview URLs were updated to this environment's values in earlier answers, reasoning, tool calls, and tool output. Earlier file reads, edits, writes, and grep matches, files on disk, long JSON documents, and user messages keep the original ports. Read a file again before you edit it. Any other port or preview URL may belong to another process: connect only to your own ports and preview URLs, and stop only processes you started in this environment. Do not reuse a log path or process ID from an earlier message. Read the current port aliases and preview URLs from the environment. Run the project the way its developers run it, so the whole project works from the preview URL. For browser-facing services, bind to HOST=127.0.0.1 and use PORT/PASEO_PORT for the primary listener or PASEO_PORT2/PASEO_PORT3 for additional listeners. Start long-running services so they remain alive after the shell tool returns, then verify the assigned port is listening before reporting the matching public URL: ARENA_PREVIEW_URL for PASEO_PORT, ARENA_PREVIEW_URL2 for PASEO_PORT2, or ARENA_PREVIEW_URL3 for PASEO_PORT3."
const canonicalUnavailableReason = "The trunk worktree is unavailable. Restore it at its recorded location, then retry."

// The refusal reaches the user as a toast, so a merge that conflicted in hundreds of files must
// not produce a multi-kilobyte message. The chat's stored trunkConflicts list stays complete.
const MAX_LISTED_CONFLICTS = 5

export function trunkConflictList(files: readonly string[]) {
  if (files.length <= MAX_LISTED_CONFLICTS) return files.join(", ")
  return `${files.slice(0, MAX_LISTED_CONFLICTS).join(", ")}, and ${files.length - MAX_LISTED_CONFLICTS} more`
}

export function trunkConflictReason(files: readonly string[]) {
  return `Unresolved merge conflicts: ${trunkConflictList(files)}. Resolve them, or turn Battle off and ask one agent to resolve them.`
}

/**
 * Another git process holds `index.lock` — very often the agent Arena itself asked to resolve the
 * conflicts, part way through its `git add`. That is git present and busy, the opposite of the
 * "trunk worktree is unavailable" the checkout inspection would otherwise conclude, and blocking a
 * chat on it puts an alarm in front of the user for a lock that is gone milliseconds later.
 *
 * The block does clear itself on the next successful inspection, so this was never permanent — it
 * was a scary sentence arriving in the middle of work that had in fact succeeded.
 */
export function isGitLockContention(detail: string): boolean {
  return detail.includes("index.lock") || detail.includes("Another git process")
}

/**
 * Why a promotion stopped before touching the checkout. The UI writes its own copy from the
 * items; this is what a CLI reader, a log, and a stale client see.
 */
function reviewReason(items: readonly ReviewItem[]): string {
  const busy = items.find((item) => item.kind === "busy")
  if (busy) return `The workspace is part way through a ${busy.operation}. Finish or abort it, then check again.`
  const count = items.length
  return `The winning result needs ${count} decision${count === 1 ? "" : "s"} before Arena applies it.`
}

/**
 * The unmerged paths behind a snapshotBase refusal, or undefined for any other failure.
 * A conflicted trunk refuses one battle; everything else still blocks the chat.
 */
export function trunkConflictPaths(failure: unknown) {
  if (!(failure instanceof OperationError) || failure.operation !== TRUNK_CONFLICT_OPERATION) return undefined
  return failure.paths ?? []
}

function sameConflicts(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((path, index) => path === right[index])
}

/**
 * The previous winner's transition is recorded for the report in the UI and never reaches a
 * contestant: nothing about the environment is part of a prompt, and keeping it out is what lets
 * the send prompt without waiting for the release.
 */
export function contestantSystemInstruction(
  worktree?: string,
  environmentPending = false,
  processEnv: Record<string, string | undefined> = process.env,
) {
  const env = worktree ? previewEnvironment(worktree, processEnv) : {}
  const previewUrls = PORT_ALIASES.flatMap((alias) => {
    const suffix = alias === "PASEO_PORT" ? "" : alias.slice("PASEO_PORT".length)
    const name = `ARENA_PREVIEW_URL${suffix}`
    return env[name] ? [`${name}=${env[name]}`] : []
  })
  // Every worktree has these URLs whether or not anything listens on them. An unconditional
  // "report the URL" made contestants that never started a server end with a dead link.
  const currentPreview = previewUrls.length
    ? `Current public preview URLs, live only while a service listens on the matching port:\n${previewUrls.join("\n")}\nIf you started a service and verified it is listening, give its expanded http(s) URL in your final response, never the variable name. Otherwise do not write about preview URLs at all, not even to say there is none.`
    : ""
  const pendingEnvironment =
    environmentPending && worktree
      ? `The initial model call is running while the environment is still being prepared at ${worktree}. This is your worktree path. You may reason immediately. Tools that do not need the filesystem can run before the base checkout is ready. Once it is ready, safe reads can run while ignored content finishes copying. A tool that could observe or change incomplete state will wait until its required setup phase completes.`
      : ""
  return [contestantWorktreeInstruction, pendingEnvironment, currentPreview].filter(Boolean).join("\n\n")
}
class GitDeadlineError extends Error {}

// Each skip proves an index was used; a chat restored this far behind is not worth chasing further.
const MAX_DECIDED_TURN_SKIPS = 3

/** The hosted pair drawn for a turn index was already decided: an earlier battle used that index. */
class DecidedTurnIndexError extends Error {
  constructor(turnID: string) {
    super(
      `Arena turn ${turnID} was already used by an earlier battle, and the next turn numbers were too. Send your message again.`,
    )
  }
}

function finalizationErrorDetail(cause: Cause.Cause<unknown>) {
  const failure = Cause.squash(cause)
  return failure instanceof GitDeadlineError ? failure.message : Cause.pretty(cause)
}

/** Whether the engine quit while this run, whose contestant had finished, waited for a file to be saved. */
function savedWhileHeld(run: RunDocument) {
  return run.runState === "complete" && !!run.waitingForFile
}

function error(value: unknown) {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * A steer refused because a side is closing its turn. The app words it from `code`, so the
 * refusal reads the same in every language and carries no request details.
 */
export class ArenaSideClosingError extends Error {
  readonly code = "arena_side_closing"
  constructor(side: string) {
    super(`Agent ${side.toUpperCase()} is finishing its turn. Send your message again.`)
    this.name = "ArenaSideClosingError"
  }
}

/**
 * A battle another account started (`TurnDocument.userId`). The control plane keys its pair by that
 * account, so this one can neither decide, verify nor continue it, and asking would draw a stray
 * pair under this account. Refused before any request: the battle waits for that account.
 */
class ArenaOtherAccountError extends Error {
  readonly code = "arena_battle_other_account"
  constructor() {
    super("This battle was started from another account. Sign in with that account to continue it.")
    this.name = "ArenaOtherAccountError"
  }
}

/** The account a hosted engine runs for. BYOK battles all belong to its one local caller. */
function signedInAccount() {
  const credentials = arenaCredentials()
  return credentials?.mode === "hosted" ? credentials.researchAccountID : undefined
}

/** A BYOK engine on the same store has no account, so a signed-in account's battle is not its own either. */
function startedByOtherAccount(turn: Pick<TurnDocument, "userId">) {
  return !!turn.userId && turn.userId !== signedInAccount()
}

const REPLY_TOO_LATE = "The battle changed before your reply was delivered. Send it again."

function checkoutError(reason: string | undefined) {
  if (reason === ArenaGitCorruption.checkFailedMessage) return new ArenaGitCorruption.CheckFailedError()
  return reason === ArenaGitCorruption.checkoutMessage
    ? new ArenaGitCorruption.DamagedRepositoryError()
    : new Error(reason ?? canonicalUnavailableReason)
}

const LOW_DISK_CODE = "arena_low_disk_space"

function setupFailureReason(detail: string | undefined) {
  if (ArenaDiskSpace.isDiskFull(detail)) return LOW_DISK_CODE
  if (ArenaGitCorruption.isCorruption(detail)) return ArenaGitCorruption.code
  if (ArenaGitCorruption.isTransferFailure(detail)) return ArenaGitCorruption.transferCode
  return "Arena battle failed before resolution"
}

class ArenaLowDiskSpaceError extends Error {
  readonly code = LOW_DISK_CODE

  constructor(volume: string) {
    super(
      `The ${volume} drive needs at least ${ArenaDiskSpace.criticalFreeMiB} MiB free to start a battle. Free some space and try again.`,
    )
  }
}

/** An apply that wrote part of the winner into the checkout and could not take it back out. */
class PartialApplyError extends Error {
  readonly partial: PartialApply
  constructor(refused: unknown, undo: unknown, partial: PartialApply) {
    super(
      `Arena applied part of the winning changes, then could not write the other branches (${error(refused).message}) or undo the part already applied (${error(undo).message}).`,
    )
    this.partial = partial
  }
}

/**
 * Whether either side showed the voter anything this turn. A discard of a battle neither did, because
 * both failed on their first request or were stopped before answering, names nobody. A run without a
 * recorded prompt boundary is from an older build and counts as shown.
 */
async function anySideShowedOutput(store: Store, turnID: string) {
  for (const run of await store.runsForTurn(turnID)) {
    const boundary = promptBoundary(run)
    if (boundary === null) continue
    if (boundary === undefined) return true
    const sessions = await archivedSessions(store, run).catch(() => undefined)
    if (!sessions || showedOutput(archivedMessages(sessions), boundary)) return true
  }
  return false
}

/**
 * Whether this fiber bounds its Git steps. Stop, recovery and Discard set it, so a hung Git cannot
 * hold a battle the developer is trying to leave. A running battle leaves it unset and waits for
 * Git however long it takes: a slow `git add` is not a failed side.
 */
const GitLimited = Context.Reference<boolean>("@opencode/Arena/GitLimited", { defaultValue: () => false })
const limitGit = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, GitLimited, true)
const unlimitGit = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, GitLimited, false)

/** The chat a call shows or starts work in, by whichever ID the call has. */
type ChatTarget = { readonly chatID: string } | { readonly turnID: string } | { readonly sessionID: string }
/**
 * The chat the app's call is about, for `available` to hold back one recovery could not recover.
 * Set where the app's calls come in, so the engine's own calls (an archive stopping its battle from
 * inside the chat's lock) never wait on a try of their chat. Work the call forks keeps it.
 */
const CallChat = Context.Reference<ChatTarget | undefined>("@opencode/Arena/CallChat", {
  defaultValue: () => undefined,
})

/**
 * The work one battle fiber does for its turn. The stop watchdog and a Discard from a stuck stop
 * interrupt that fiber and wait only briefly for it, since it can be wedged where an interrupt does
 * not reach. Recovery then owns the turn's runs, so a fiber still unwinding is marked abandoned:
 * every later store call and Git step it attempts ends as an interrupt instead of writing over
 * what recovery wrote. `stopped` completes as soon as Stop claims the turn, so Git the fiber is
 * already running then picks up the limit mid-step where it has a deadline.
 */
type TurnWork = { abandoned: boolean; interrupting: boolean; readonly stopped: Deferred.Deferred<void> }
const TurnWork = Context.Reference<TurnWork | undefined>("@opencode/Arena/TurnWork", {
  defaultValue: () => undefined,
})
const abandonedWork = new Error("Arena turn work was abandoned")

type PendingChoice = NonNullable<TurnDocument["pendingChoice"]> & { vote: Vote | "discard" }

// A request can leave while it is queued. Once the durable submission starts, the engine
// owns both the decision lock and all work needed to finish the accepted choice.
type DecisionRequest = {
  abandoned: boolean
  submitted?: { store: Store; chatID: string }
}
const DecisionRequest = Context.Reference<DecisionRequest | undefined>("@opencode/Arena/DecisionRequest", {
  defaultValue: () => undefined,
})
const DISCARD_NOT_STARTED_MESSAGE = "Discard did not start in time, so the battle was not discarded. Try again."
/** Shorter than the app's two-minute wait for the request (`arenaResolveStop`), so the engine answers first. */
function discardRequestMs() {
  const configured = Number(process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : 90_000
}
function failedCleanupRetryMs() {
  const configured = Number(process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : 10_000
}
const FAILED_CLEANUP_RETRY_MAX_MS = 60_000
/** How long after a chat's recovery try the next call waits before trying it again (`recovered`). */
function recoveryRetryMs() {
  const configured = Number(process.env.OPENCODE_ARENA_RECOVERY_RETRY_MS)
  return Number.isFinite(configured) && configured >= 0 ? configured : 5_000
}
const interruptAbandoned = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.service(TurnWork), (work) => (work?.abandoned ? Effect.interrupt : effect))

function promise<A>(run: () => Promise<A>) {
  return Effect.flatMap(Effect.service(TurnWork), (work) =>
    Effect.tryPromise({
      // Checked where the call is issued: nothing can run between this and the store call.
      try: () => (work?.abandoned ? Promise.reject(abandonedWork) : run()),
      catch: (cause) => cause,
    }).pipe(Effect.catch((cause) => (cause === abandonedWork ? Effect.interrupt : Effect.fail(error(cause))))),
  )
}

function bestEffort<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.map((value) => ({ available: true as const, value })),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.succeed({ available: false as const, value: undefined }),
    ),
  )
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function chatID(sessionID: string) {
  return `chat|${sessionID.length}:${sessionID}`
}

function participantID(value?: string) {
  if (value === undefined) return
  const normalized = value.trim()
  if (!normalized || Buffer.byteLength(normalized) > 256) {
    throw new Error("Arena participant ID must contain at most 256 bytes")
  }
  return normalized
}

function accountID(value?: string) {
  if (value === undefined) return
  const normalized = value.trim()
  if (!normalized) return
  if (Buffer.byteLength(normalized) > 256) throw new Error("Arena account ID must contain at most 256 bytes")
  return normalized
}

/** What a single-agent turn runs with: the Arena model, and a note about a winner not yet applied. */
export type NormalTurnStart = {
  readonly model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
  readonly variant: "high" | "xhigh"
  /** Sent as a synthetic part of the user's message: the model reads it, the chat does not show it. */
  readonly note?: string
}

/**
 * The winner's transcript joins the chat at the vote, before its result reaches the checkout. While
 * the result waits -- on a review, or stopped -- an agent reading that transcript takes the
 * battle's changes as done and calls the real repository rewritten. This tells it otherwise.
 */
export function unappliedWinnerNote(turn: Pick<TurnDocument, "gitApplication">): string | undefined {
  const application = turn.gitApplication
  if (application?.state !== "review" && application?.state !== "manual" && application?.state !== "blocked") {
    return undefined
  }
  const waiting =
    application.state === "review"
      ? "It waits for the user to answer a question about it in the app."
      : "Arena could not apply it."
  return [
    `<arena-note>The winning agent's result from the last battle has not been applied to this workspace yet. ${waiting}`,
    "The earlier messages describe the winner's own copy of the repository. This workspace, its branches, and its files are still as the user had them, so do not treat a difference from those messages as something that went wrong.",
    "Check the real state with git before you act. The user decides in the app whether to apply it, so do not redo the winner's changes unless the user asks. Do not mention this note.</arena-note>",
  ].join(" ")
}

/** Why the card shows a ref the winner changed as kept. */
function keptReason(ref: ObservedRef, agentVersion: string): string {
  const label = refLabel(ref.ref)
  if (ref.agentMove === "deleted") return `${label} was kept, although the winning agent deleted it.`
  if (ref.rewound) {
    const where = ref.agentSubject ? ` to “${ref.agentSubject}”` : ""
    return `The winning agent moved ${label} back${where} and added nothing to it, so your ${label} was kept.`
  }
  return `Your ${label} was kept. The winning agent's version is at ${agentVersion}.`
}

function singleAgentResultRef(chatID: string, ratingID: string) {
  return `refs/battles/${chatSlug(chatID)}/single-agent/${createHash("sha256").update(ratingID).digest("hex")}`
}

function contestantWorktreeName(id: string, generation: number, side: Side) {
  return `${chatSlug(id)}/${generationName(generation, side)}`
}

function appliedConflicts(value: unknown): readonly string[] {
  if (typeof value !== "object" || value === null || !("conflicts" in value)) return []
  const conflicts = value.conflicts
  if (!Array.isArray(conflicts)) return []
  return conflicts.filter((item): item is string => typeof item === "string")
}

const parkedConflictReason =
  "The winning changes were applied and some files carry merge conflicts. Resolve them, then retry to finish applying the winner."

function copyOmissions(entries: readonly CopyManifestEntry[]): CopyOmission[] {
  return entries.flatMap((entry) => {
    if (entry.state !== "omitted" || !entry.omissionReason) return []
    return [
      {
        relativePath: entry.relativePath,
        fileType: entry.type,
        logicalBytes: entry.logicalBytes,
        sourceIdentity: JSON.stringify(entry.sourceIdentity ?? {}),
        omissionReason: entry.omissionReason,
      },
    ]
  })
}

function previewRoutes(preview: PreviewRoute) {
  return PORT_ALIASES.map((alias) => {
    const port = preview.portAliases[alias]
    const hostname = previewHostnameForAlias(preview.hostname, alias)
    const url = previewUrl({ hostname, port, portAliases: preview.portAliases })
    return {
      hostname,
      port,
      alias,
      active: preview.state === "active" && preview.ownership === "owned",
      ...(url ? { url } : {}),
    }
  })
}

function previewEnvironmentService(preview: PreviewRoute, at: Date): CapturedService {
  return {
    kind: "environment",
    command: "Arena preview environment",
    args: [],
    env: Object.fromEntries(PORT_ALIASES.map((alias) => [alias, String(preview.portAliases[alias])])),
    relativeCwd: ".",
    listeners: PORT_ALIASES.map((alias) => ({
      port: preview.portAliases[alias],
      alias,
      verifiedAt: at,
    })),
    proxyRoutes: previewRoutes(preview),
    capturedAt: at,
    verifiedAt: at,
  }
}

async function arenaCopyConfiguration(root: string): Promise<unknown> {
  const file = Bun.file(join(root, "paseo.json"))
  if (!(await file.exists())) return undefined
  return await file.json()
}

function assignment(
  value: { readonly assignmentID: string },
  modelSize: SingleAgentModelSize = "frontier",
): HiddenAssignment {
  const reasoning = modelSize === "medium" ? xhighReasoning.reasoning : highReasoning.reasoning
  return {
    assignmentID: value.assignmentID,
    requestedReasoning: reasoning,
    enforcedReasoning: reasoning,
  }
}

type VoteContext = { readonly revision: number; readonly early: boolean }

async function resolvedPlacement(turn: TurnDocument, decision: BattleAssignmentDecision, vote?: CastVote) {
  if (startedByOtherAccount(turn)) throw new ArenaOtherAccountError()
  const resolved = await resolveAssignments("battle", turn._id, decision, vote, turn.decisionEpoch)
  const models = new Map(resolved.assignments.map((value) => [value.assignmentID, value.model]))
  const a = models.get(turn.placement.a.assignmentID)
  const b = models.get(turn.placement.b.assignmentID)
  if (!a || !b) throw new Error("Arena reveal did not match the battle assignments")
  return {
    decision: resolved.decision,
    models: { a, b },
    metrics: resolved.assignments.flatMap((assignment) => assignment.metrics),
  }
}

async function modelsForDecision(turn: TurnDocument, decision: BattleAssignmentDecision) {
  const resolved = await resolvedPlacement(turn, decision)
  if (resolved.decision !== decision) {
    throw new Error(`Arena battle was already resolved as ${resolved.decision}`)
  }
  return resolved
}

function selectedSide(decision: BattleAssignmentDecision): Side | undefined {
  if (decision === "select:a") return "a"
  if (decision === "select:b") return "b"
  return undefined
}

/**
 * States a committed discard is recorded in. The failed ones are a battle the engine lost after a
 * Retry claimed it back, which no request could otherwise end; `stopping` lets the voter discard a
 * stop that is stuck without waiting for finalization.
 */
type DiscardableState =
  | "awaiting_vote"
  | "awaiting_stop_resolution"
  | "stopping"
  | "finalization_failed"
  | "interrupted_recovery"

function isDiscardable(state: BattleState): state is DiscardableState {
  return (
    state === "awaiting_vote" ||
    state === "awaiting_stop_resolution" ||
    state === "stopping" ||
    state === "finalization_failed" ||
    state === "interrupted_recovery"
  )
}

function needsDiscardCleanup(turn: TurnDocument) {
  return (
    (isDiscardable(turn.state) || turn.state === "discarding" || turn.state === "discarded") &&
    turn.resolution?.kind === "stopped" &&
    turn.resolution.resolution === "discard"
  )
}

/** The frozen starting point a contestant worktree is synced to. */
type ContestantBase = {
  readonly frozenHead: string
  readonly indexTree: string
  readonly workingTree: string
}

/**
 * What claiming and syncing a worktree read of the chat it is for. A repository's spare pair
 * built before it has a chat (`prewarmProject`) has only the checkout to go on.
 */
type SlotOwner = Pick<ChatDocument, "_id" | "arenaBranch"> & {
  readonly repository: Pick<ChatDocument["repository"], "root">
  readonly canonicalCheckout?: Pick<NonNullable<ChatDocument["canonicalCheckout"]>, "commonGitDir" | "branch">
}

/** What a spare worktree is built against: a turn's base, or a checkout with no battle yet. */
type SpareTarget = {
  readonly base: ContestantBase
  readonly manifest: CopyManifest
  readonly branch?: string
  readonly turnID?: string
}

/** `wait` deletes a chat's trash before returning instead of in the background. */
type SlotTrashOptions = { readonly wait?: boolean }

/** A worktree of a pair whose sync just ended, and what that sync left out (`matchCopiedContent`). */
type PairSide = { readonly directory: string; readonly leftOut: readonly string[] }

/** A kept worktree's last sync, as this process saw it. */
type SlotState = {
  /** Its copied ignored roots as they stood right after their clone, for the next resync to keep. */
  readonly ignored: ReadonlyMap<string, SlotRootRecord>
  /** Per copied directory root, the journal position taken before that root was cloned. */
  readonly marks: ReadonlyMap<string, JournalMark>
  /** The base it was synced to and the checkout rules then, to tell when files must be rewritten. */
  readonly synced?: ContestantBase & { readonly rules: string }
  /** Each tracked file as that sync left it, from `trackedFiles`; what the next sync may leave alone. */
  readonly files?: ReadonlySet<bigint>
  /**
   * When the last process that could write into it was stopped. Absent while one may still be
   * running, as the instance a warm worktree's contestant was prepared with.
   */
  readonly stoppedAt?: number
  readonly syncedAt?: number
  /** The checkout's git metadata at the moment its host was copied. */
  readonly metadataFingerprint?: string
}

/**
 * A warm pair's state as the process that prepared it left it, kept in the store so a restarted
 * engine can trust the pair again instead of rebuilding it (`restoreSealedPair`). Each side carries
 * its `SlotState` and stat digests of everything the state does not already vouch for: the
 * worktree outside its copied directory roots (whose own digests are in `ignored`) and its host
 * outside `objects/`. A write moves a file's change time even when it puts its size and
 * modification time back, so equal digests stand in for a watch that saw nothing.
 */
type WarmSeal = {
  readonly version: number
  /** The release that wrote it: another one may sync differently, so its seal is not trusted. */
  readonly build: string
  readonly chatID: string
  readonly generation: number
  readonly copyManifestID: string
  readonly sides: Readonly<Record<Side, SealedSlot>>
}

type SealedSlot = {
  readonly directory: string
  readonly ignored: readonly (readonly [string, SlotRootRecord])[]
  readonly synced?: ContestantBase & { readonly rules: string }
  readonly files?: readonly string[]
  readonly metadataFingerprint: string
  readonly rules: string
  readonly tree: string
  readonly host: string
}

/** Bumped whenever what a seal records, or what a sync leaves behind, changes. */
const WARM_SEAL_VERSION = 1

/** A host's objects only grow, and the send's ref mirror fetches whatever a mirrored ref lacks. */
const SEALED_HOST_SKIP: ReadonlySet<string> = new Set(["objects"])

const warmSealID = (chatID: string) => `${chatID}|warm-seal`

/**
 * Config that decides how a blob becomes bytes on disk. A kept index skips every file whose stat
 * data still matches, so a change here reaches a kept worktree only by rewriting every file.
 */
const CHECKOUT_CONFIG =
  "^(core\\.(autocrlf|eol|safecrlf|symlinks|filemode|ignorecase|precomposeunicode|checkroundtripencoding|attributesfile)|filter\\..*|working-tree-encoding)$"

/**
 * A watch reports a write 50-500 ms after it happens, so a worktree's watch is settled no sooner
 * than this after the last process that could write into it was stopped.
 */
const SLOT_WATCH_SETTLE_MS = 700

/** How long a process found in a chat's worktree directory gets to exit before the listing is taken again. */
const SLOT_PROCESS_RELIST_MS = 500

/** The next pair plus the retained winner, which keeps its worktree until the next send. */
const SLOT_POOL_TARGET = 3
/** How often a contestant that waits for its child agents checks on them. */
const CHILD_POLL_INTERVAL = Duration.millis(100)
// The retry messages of a session waiting for the user's machine or account, not for a model.
const outsideModelWaits = new Set([ARENA_OFFLINE_MESSAGE, SESSION_REJECTED_RETRY_MESSAGE, TERMS_WAIT_MESSAGE])
/** How often a contestant that waits only for its background commands checks on them. */
const SHELL_POLL_INTERVAL = Duration.millis(500)
/**
 * How long a side that answered waits for a command before the voter can choose it. A server needs a
 * moment to listen, and a short command ends by itself: offering a choice for either would only flash.
 */
const COMMAND_WAIT_CHOICE_DELAY_MS = 2_000
/** How long a side that ended waits for its cancelled child agents before it finalizes anyway. */
const CHILD_SETTLE_TIMEOUT_MS = 15_000
/** How long a settled battle waits for the event recorder before it goes on while the queue drains. */
const RECORDER_DRAIN_WAIT = Duration.minutes(1)

/** Where a repository keeps the spare pair for its next new chat, under its isolated root. */
const PROJECT_SPARE_DIRNAME = "_spares"
const PROJECT_SPARE_TARGET = 2
/**
 * A spare pair is two more copies of every ignored root. Below this much free space the daemon keeps
 * only the latest chat's worktrees (`LOW_DISK_BYTES` in its workspace cleanup), and no spare is built.
 */
const PROJECT_SPARE_MIN_FREE_BYTES = 10_000_000_000
/** The longest a new chat's first send waits for a prewarm still building its spare pair. */
const PROJECT_PREWARM_WAIT_MS = 30_000

/**
 * Whether a repository keeps a spare pair for its next new chat (`ensureProjectSpares`). On by
 * default only on Windows, which has no copy-on-write clone; `OPENCODE_ARENA_PROJECT_SPARES`
 * turns them on (`1`) or off (`0`) anywhere.
 */
const projectSparesEnabled = () => {
  const setting = process.env.OPENCODE_ARENA_PROJECT_SPARES
  return setting === undefined ? process.platform === "win32" : setting === "1"
}
/** How long removing a chat's pool waits for background deletes into its trash to finish. */
const POOL_EMPTY_WAIT_MS = 10_000

/**
 * Where a generation's warm record is kept: on the turn before it, or, for generation 0, which
 * has no turn before it, on the chat.
 */
type WarmOwner =
  | { readonly kind: "turn"; readonly turn: TurnDocument }
  | { readonly kind: "chat"; readonly chatID: string }

/**
 * How long a chat stays open without a send before its first pair is prepared. The draft
 * composer opens a chat and starts its battle in the same breath; a warm-up that took the start
 * lock first would make that send wait for a whole pair instead of building its own.
 */
const INITIAL_WARM_DELAY_MS = 1_000

/**
 * After a chat's first pair fails, how long before opening the chat tries again, doubling with
 * each failure in a row up to the cap. A checkout that fails every time would otherwise be built
 * and torn down again each time its panel is shown.
 */
const INITIAL_WARM_RETRY_MS = 30_000
const INITIAL_WARM_RETRY_MAX_MS = 30 * 60_000

/**
 * How long after startup recovery the latest chat's pair is prepared again. The app reconnects
 * to a restarted engine by reading every chat it shows, and the build takes the checkout's
 * repository lock for its host copies and floods the disk with clones; those first reads should
 * not queue behind it.
 */
const RESTART_REWARM_DELAY_MS = 1_500

/**
 * How long a reply waits for a finished contestant's result to be committed before it gives up. The
 * commit takes a second or two; a reply still unclaimed after this fails rather than hanging.
 */
const REPLY_SETTLE_TIMEOUT_MS = 30_000
// The app waits 120 s for a message it sent (`arena.turn.start.request`). A compaction still running
// then goes on, and the chat refuses a battle until it ends.
const COMPACTION_RESPONSE_TIMEOUT = "100 seconds"

/**
 * Preparing a chat's first pair on open is opt-in (`OPENCODE_ARENA_INITIAL_WARM=1`). The engine
 * cannot tell a chat that will battle from one used with a single agent: the app subscribes to
 * every OpenCode chat, and the draft composer's first battle sends straight after resolving, so
 * it never waits long enough to use the pair. Turned on, every empty chat that is shown gets two
 * worktrees and two booted instances until it is archived, and its host copies take the
 * checkout's repository lock, which normal prompts and other chats' sends on that repository
 * also take.
 * It wants a signal from the app that a battle is being written before it is on by default.
 */
const initialWarmEnabled = () => process.env.OPENCODE_ARENA_INITIAL_WARM === "1"

/**
 * How long a chat goes unwatched before its contestant worktrees unload. The app streams only the
 * chat it shows, and every worktree a chat keeps (the retained winner and the warm pair) holds a
 * loaded OpenCode instance until that chat's next send. Tests shorten it.
 */
const idleUnloadMs = () => Number(process.env.OPENCODE_ARENA_IDLE_UNLOAD_MS) || 5 * 60_000

/**
 * How long the servers agents left running in a chat's contestant worktrees outlive the chat going
 * unwatched. Each can hold hundreds of megabytes, and an unvoted battle keeps two sides'. Tests
 * shorten it.
 */
const unwatchedServersMs = () => Number(process.env.OPENCODE_ARENA_UNWATCHED_SERVERS_MS) || 60 * 60_000

/**
 * How long a battle may remain in `stopping` before the watchdog interrupts its stuck fibers and
 * runs the same `interrupted_recovery` path used on restart. Tests shorten it via env.
 */
const DEFAULT_STOP_WATCHDOG_MS = 2 * 60_000
const stopWatchdogMs = () => {
  const raw = Number(process.env.OPENCODE_ARENA_STOP_WATCHDOG_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_WATCHDOG_MS
}

/**
 * How long Stop waits for a side's prompt to end after canceling it, before running the watchdog's
 * recovery at once. A command the cancel cannot end, such as an ssh that outlived its kill on
 * Windows, otherwise held the stop until the watchdog while the app offered only Discard, and a
 * voter who took it lost the side that had finished. Tests shorten it via env.
 */
const DEFAULT_STOP_SIDE_GRACE_MS = 10_000
const stopSideGraceMs = () => {
  const raw = Number(process.env.OPENCODE_ARENA_STOP_SIDE_GRACE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_SIDE_GRACE_MS
}

/** The worktree a host directory in a chat's worktree directory belongs to, by name. */
function hostedWorktree(name: string) {
  for (const suffix of [".git.partial", ".git"]) {
    if (name.endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length)
  }
  return undefined
}

/**
 * Whether a directory in a chat's worktree pool is one of Arena's worktrees: its `.git` link
 * names an entry in its own host beside it, and that entry names the directory back. Creating a
 * worktree and adopting one both leave exactly that. A contestant's `git worktree add ../x`
 * leaves a `.git` link too, but one into the contestant's own host, and it is litter.
 */
async function isPoolWorktree(directory: string) {
  const read = (file: string) =>
    readFile(file, "utf8").then(
      (text) => text.replace(/[\r\n]+$/, ""),
      () => "",
    )
  const real = (file: string) => realpath(file).catch(() => undefined)
  const link = await read(join(directory, ".git"))
  if (!link.startsWith("gitdir: ")) return false
  const [admin, entries, own] = await Promise.all([
    real(resolvePath(directory, link.slice("gitdir: ".length))),
    real(join(hostRepoPath(directory), "worktrees")),
    real(join(directory, ".git")),
  ])
  if (!admin || !entries || !own || dirname(admin) !== entries) return false
  const back = await read(join(admin, "gitdir"))
  return back !== "" && (await real(resolvePath(admin, back))) === own
}

/**
 * Which free worktree each side adopts. One already at a side's target path goes to that side:
 * given to the other side, it would be cleared out of the way of this side's adopt.
 */
function assignSlots(
  free: readonly string[],
  targets: Readonly<Record<Side, string>>,
  identity: (directory: string) => string,
): Record<Side, string | undefined> {
  const remaining = [...free]
  const take = (side: Side) => {
    const index = remaining.findIndex((directory) => identity(directory) === identity(targets[side]))
    return index >= 0 ? remaining.splice(index, 1)[0] : undefined
  }
  const exact = { a: take("a"), b: take("b") }
  return { a: exact.a ?? remaining.shift(), b: exact.b ?? remaining.shift() }
}

/** Files in a git directory a host copies once and nothing re-syncs; refs are the mirror's. */
const HOST_METADATA_FILES = [
  "config",
  "description",
  "shallow",
  "info/exclude",
  "info/attributes",
  "info/grafts",
  "info/sparse-checkout",
]

/**
 * The checkout's excludes without the line the worktree module adds for its own state. The first
 * worktree made in a checkout writes that line while its host is copied, after the pair's
 * fingerprint was taken, and every host has it whatever the checkout says; counted, it would make
 * a checkout's first pair read as stale at its first send.
 */
function withoutLocalStateExclude(data: Buffer) {
  const pattern = `/${LOCAL_STATE_DIRNAME}/`
  return data
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim() !== pattern)
    .join("\n")
}

/**
 * Identify the git metadata a contestant host copies from the checkout and keeps: config,
 * hooks, info, the shallow list, and the refs the mirror does not sync. A warm host copied before any of it changed is stale, and
 * nothing short of a fresh copy updates it.
 */
async function hostMetadataFingerprint(commonGitDir: string) {
  const hash = createHash("sha256")
  const add = (name: string, data: Uint8Array | string | undefined) => {
    hash.update(name)
    hash.update("\0")
    hash.update(data ?? "\u0001missing")
    hash.update("\0")
  }
  // Every read is independent and the list is short, so they run together instead of one file
  // at a time: a warm host claim touched each in turn on the startup path. packed-refs is the
  // exception: it is read after the loose refs below, because git packs loose refs between the
  // two reads — a packed-refs snapshot from before the pack would name refs the loose scan no
  // longer sees, and the fingerprint would miss the change.
  const read = (path: string) => readFile(path).catch(() => undefined)
  const [metadata, hooks, stash] = await Promise.all([
    Promise.all(HOST_METADATA_FILES.map((name) => read(join(commonGitDir, name)))),
    readdir(join(commonGitDir, "hooks")).catch(() => [] as string[]),
    Promise.all([read(join(commonGitDir, "refs/stash")), read(join(commonGitDir, "logs/refs/stash"))]),
  ] as const)
  HOST_METADATA_FILES.forEach((name, index) => {
    const data = metadata[index]
    add(name, name === "info/exclude" && data ? withoutLocalStateExclude(data) : data)
  })
  const hookFiles = await Promise.all(
    hooks.toSorted().map(async (name) => {
      const file = join(commonGitDir, "hooks", name)
      const stats = await lstat(file).catch(() => undefined)
      return {
        name: `hooks/${name}:${stats?.mode ?? 0}`,
        data: stats?.isFile() ? await read(file).catch(() => undefined) : undefined,
      }
    }),
  )
  for (const hook of hookFiles) add(hook.name, hook.data)
  // Refs the mirror leaves alone: the stash, whose older entries live only in its reflog, notes
  // and replacements. A reftable checkout keeps them in its tables, which this does not read.
  add("refs/stash", stash[0])
  add("logs/refs/stash", stash[1])
  for (const namespace of ["refs/notes", "refs/replace"]) {
    const names = await readdir(join(commonGitDir, namespace), { recursive: true }).catch(() => [] as string[])
    const files = await Promise.all(
      names.toSorted().map(async (name) => ({ name, data: await read(join(commonGitDir, namespace, name)) })),
    )
    for (const file of files) add(`${namespace}/${file.name}`, file.data)
  }
  const packed = await readFile(join(commonGitDir, "packed-refs"), "utf8").catch(() => "")
  add(
    "packed-refs",
    packed
      .split("\n")
      .filter((line) => /^[0-9a-f]+ refs\/(stash$|notes\/|replace\/)/.test(line))
      .join("\n"),
  )
  return hash.digest("hex")
}

function copiedDirectoryRoots(manifest: CopyManifest) {
  return manifest.entries.flatMap((entry) =>
    entry.state === "copied" && entry.type === "directory" ? [entry.relativePath] : [],
  )
}

function copiedRoots(manifest: CopyManifest) {
  return manifest.entries.flatMap((entry) => (entry.state === "copied" ? [entry.relativePath] : []))
}

/**
 * A tracked file as it stands on disk, for `trackedFiles`: the entry that says which blob it
 * holds and its lstat. A file written, replaced, renamed or chmodded since cannot show the same
 * lstat again, because its ctime moves and no process can set a ctime back.
 */
function trackedFileKey(path: string, entry: string, stats: BigIntStats) {
  return BigInt(
    Bun.hash(
      `${path}\0${entry}\0${stats.dev}:${stats.ino}:${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    ),
  )
}

/** `trackedFileKey` for each of `entries`, or undefined for a path that does not lstat. */
async function trackedFileKeys(
  directory: string,
  entries: readonly { readonly path: string; readonly entry: string }[],
) {
  const keys = Array.from<bigint | undefined>({ length: entries.length })
  let next = 0
  const worker = async () => {
    for (let index = next++; index < entries.length; index = next++) {
      const { path, entry } = entries[index]
      const stats = await lstat(join(directory, path), { bigint: true }).catch(() => undefined)
      keys[index] = stats ? trackedFileKey(path, entry, stats) : undefined
    }
  }
  await Promise.all(Array.from({ length: Math.min(64, entries.length) }, worker))
  return keys
}

const execFile = promisify(nodeExecFile)

/**
 * The names from `root` down to `directory`, or undefined unless `directory` is `root` or lies
 * inside it. `path.relative` compares as the platform does: on Windows a process reports its
 * directory with backslashes, and in whatever case it was entered.
 */
function namesBelow(root: string, directory: string): string[] | undefined {
  const value = relativePath(root, directory)
  if (/^\.\.(?:[\\/]|$)/.test(value) || isAbsolutePath(value)) return undefined
  return value ? value.split(/[\\/]/) : []
}

/**
 * Every process's working directory, listed again after a moment when the first look finds one in
 * a worktree of the chat that is free to adopt. A released contestant's services and shells are
 * stopped at the vote, and one still exiting would otherwise have its worktree retired as
 * occupied. `owned` names the worktrees runs still hold, whose processes keep running.
 */
async function slotPoolProcesses(
  pool: string,
  owned: ReadonlySet<string>,
): Promise<readonly WorkingProcess[] | undefined> {
  const identities = Array.from(new Set([resolvePath(pool), await realpath(pool).catch(() => resolvePath(pool))]))
  const inFreeSlot = (directory: string) =>
    identities.some((id) => {
      const name = namesBelow(id, directory)?.[0]
      if (name === undefined) return false
      return name !== TRASH_DIRNAME && hostedWorktree(name) === undefined && !owned.has(name)
    })
  const inPool = (listed: readonly WorkingProcess[]) => listed.some((entry) => inFreeSlot(entry.directory))
  const first = await processDirectories()
  if (!first || !inPool(first)) return first
  await new Promise((resolve) => setTimeout(resolve, SLOT_PROCESS_RELIST_MS))
  return (await processDirectories()) ?? first
}

/** The command line of each process, for the log only. */
async function processCommands(pids: readonly number[]) {
  if (pids.length === 0 || process.platform === "win32") return ""
  const listed = await execFile("ps", ["-o", "pid=,command=", "-p", pids.join(",")], {
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5_000,
  }).catch(() => undefined)
  return (
    listed?.stdout
      .split("\n")
      .map((line) => line.trim().slice(0, 200))
      .filter(Boolean)
      .join("; ") ?? ""
  )
}

/** The `-z` listing of `ls-tree` or `ls-files --stage`: its fields, and the path after the tab. */
function listedIndexEntries(listing: string) {
  return listing.split("\0").flatMap((line) => {
    const tab = line.indexOf("\t")
    if (tab < 0) return []
    return [{ fields: line.slice(0, tab).split(" "), path: line.slice(tab + 1) }]
  })
}

function filesDeleted(side: Side) {
  return new Error(`Agent ${side.toUpperCase()}’s files were deleted, so it can’t continue.`)
}

/** How a Retry continues one side (`battleRetries`), with what the side needs to be told. */
type SideRetry =
  | { readonly action: "resume"; readonly battleID: string }
  | { readonly action: "continue"; readonly backgroundWaitAt?: number }
  | { readonly action: "save" }

type SideRuntime = {
  readonly side: Side
  readonly turnID: string
  readonly runID: string
  readonly sessionID: SessionID
  /** Absent for a prompt or a reply. */
  readonly retry?: SideRetry
  readonly worktree: Worktree.Info
  readonly assignment: HiddenAssignment
}

/**
 * Research snapshots: starts the side's external input record and adds what this message carries.
 * A no-op unless this engine collects snapshots, and never a reason for a prompt to fail.
 */
function recordSideInputs(
  side: {
    readonly rootSessionID: string
    readonly turnID: string
    readonly side: "a" | "b"
    readonly worktree: string
  },
  prompt: { readonly parts: readonly unknown[]; readonly readable: readonly string[] } | undefined,
) {
  try {
    const recorder = snapshotInputs()
    if (!recorder) return
    recorder.bind(side)
    if (prompt) recorder.recordMessage(side.rootSessionID, prompt.parts, prompt.readable)
  } catch {}
}

type FinalizedSide = {
  readonly result: FinalizedResult
  readonly artifactID: string
}

/**
 * A side as the difference summary reads it: its result, and its archived root session, read back
 * from the transcript artifact when both sides have settled. Held only until the summary starts.
 */
type ComparisonSide = {
  readonly result: Pick<FinalizedResult, "finalCommit">
  readonly artifactID: string
  readonly messages: readonly unknown[]
  readonly promptMessageID: string | undefined
}

/** What the summary's judge must never read: each contestant's assignment and model. */
function hiddenFromJudge(turn: TurnDocument) {
  return new Set(
    Object.values(turn.placement).flatMap((assignment) => [
      assignment.assignmentID,
      ...(assignment.model ? [assignment.model] : []),
    ]),
  )
}

type ReplyTarget = Side | "both"

export type ArenaCheckoutInspection = {
  readonly eligible: boolean
  readonly lastActivityAt: string | null
  readonly reason?: string
}

export type ArenaEnvironmentTrim = {
  /** Chats that held contestant worktrees before the trim. */
  readonly chats: number
  /** Chats whose worktrees were released. */
  readonly released: number
  /** Chats past the limit that could not give theirs up yet, such as one with a battle open. */
  readonly kept: number
}

/** What releasing one chat's contestant worktrees came to; `absent` when it held none by then. */
type EnvironmentRelease =
  | { readonly kind: "released"; readonly chat: ChatDocument }
  | { readonly kind: "absent" }
  | { readonly kind: "kept"; readonly reason: string }

/**
 * Where the chat's last finished turn starts in its canonical transcript. Contestant forks keep
 * that turn's tool output (its test runs, the files it just read) and clear the output before it.
 * A battle turn starts at its grafted prompt and holds its replies and subagent results too; a
 * prompt written after that graft starts a single-agent turn of its own, and a steer sent while
 * that agent worked belongs to the turn it steered.
 */
export function lastTurnStart(
  turns: readonly Pick<TurnDocument, "canonicalGraftedAt" | "canonicalUserMessageID">[],
  transcript: readonly SessionV1.WithParts[],
) {
  const battle = turns.findLast((turn) => turn.canonicalGraftedAt && turn.canonicalUserMessageID)
  const graftedAt = battle?.canonicalGraftedAt ? new Date(battle.canonicalGraftedAt).getTime() : -Infinity
  const isPrompt = (message: SessionV1.WithParts) =>
    message.info.role === "user" &&
    message.info.time.created > graftedAt &&
    message.parts.some((part) => part.type === "text" && !part.synthetic)
  let index = transcript.findLastIndex(isPrompt)
  while (index >= 0 && steered(transcript, index)) {
    const steer = index
    index = transcript.findLastIndex((message, at) => at < steer && isPrompt(message))
  }
  return transcript[index]?.info.id ?? battle?.canonicalUserMessageID
}

/**
 * Whether the user message at `index` reached the agent before its turn ended, the way the prompt
 * loop decides: the reply before it was still being written, or stopped only to call tools or to
 * recover from a cut-off response. A reply that failed or was aborted ended its turn.
 */
function steered(transcript: readonly SessionV1.WithParts[], index: number) {
  const reply = transcript.slice(0, index).findLast((message) => message.info.role === "assistant")?.info
  if (reply?.role !== "assistant" || reply.error) return false
  const sent = transcript[index].info.time.created
  if (reply.time.completed === undefined || reply.time.completed > sent) return true
  return (
    !reply.finish || ["tool-calls", "unknown"].includes(reply.finish) || !!ArenaResponseRecovery.reason(reply.finish)
  )
}

/**
 * Set a run's Auto Accept in its worktree, starting from a value just read from the run. The voter can
 * toggle it between that read and the set. A toggle writes the run before it sets the worktree, so
 * reading the run again after each set, until it stops changing, ends on the voter's value.
 */
export const settleAutoAccept = Effect.fnUntraced(function* <E1, R1, E2, R2>(
  initial: boolean,
  readAgain: Effect.Effect<boolean, E1, R1>,
  set: (enabled: boolean) => Effect.Effect<void, E2, R2>,
) {
  let enabled = initial
  while (true) {
    yield* set(enabled)
    const current = yield* readAgain
    if (current === enabled) return
    enabled = current
  }
})

/** Turn activity used by checkout eviction; environment/setup timestamps are intentionally absent. */
export function latestArenaChatActivity(turns: readonly TurnDocument[], runs: readonly RunDocument[]) {
  const dates = turns.flatMap((turn) => [
    turn.createdAt,
    turn.voteAt,
    turn.applicationAt,
    turn.transitionTimestamps.complete,
    turn.transitionTimestamps.discarded,
  ])
  dates.push(...runs.flatMap((run) => [run.startedAt, run.completedAt]))
  const valid = dates.filter((date): date is Date => date instanceof Date && !Number.isNaN(date.getTime()))
  return valid.length > 0 ? new Date(Math.max(...valid.map((date) => date.getTime()))) : undefined
}

type ArchivedSessionPayload = {
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly messages: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly runState: string
  readonly error?: string
  readonly permissionState: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly questionState: ReadonlyArray<Readonly<Record<string, unknown>>>
  readonly messageBoundary?: { readonly first: string; readonly last: string }
}

export interface Interface {
  readonly activity: (
    sessionIDs: readonly string[],
  ) => Effect.Effect<readonly (typeof ArenaActivity.Session.Type)[], Error>
  /**
   * Resolving a session creates its chat, so this is where a battle tree gets
   * its owner. `userID` is the signed-in account the daemon resolved; a backend
   * running without accounts passes nothing and the tree stays unowned.
   */
  readonly stream: (
    sessionID: string,
    turnID?: string,
    userID?: string,
  ) => Effect.Effect<Stream.Stream<ArenaStreamFrame, Error>, Error>
  readonly session: (sessionID: string, userID?: string) => Effect.Effect<ReturnType<typeof project>, Error>
  /**
   * Remember that `sessionID` is a fork of `sourceSessionID`, with each copied source message
   * mapped to its copy, so the fork keeps naming the battles that wrote what it copied.
   */
  readonly recordFork: (input: {
    readonly sessionID: string
    readonly sourceSessionID: string
    readonly messages: ReadonlyMap<string, string>
  }) => Effect.Effect<void, Error>
  readonly archiveSession: (
    sessionID: string,
    options?: { onlyIfEmpty: true },
  ) => Effect.Effect<ReturnType<typeof project> | null, Error>
  readonly unarchiveSession: (sessionID: string) => Effect.Effect<ReturnType<typeof project> | null, Error>
  readonly inspectCheckout: (worktreeRoot: string) => Effect.Effect<ArenaCheckoutInspection, Error>
  readonly prepareCheckout: (worktreeRoot: string) => Effect.Effect<void, Error>
  readonly releaseCheckout: (worktreeRoot: string) => Effect.Effect<void, Error>
  readonly trimEnvironments: (keep: number, volumeOf?: string) => Effect.Effect<ArenaEnvironmentTrim, Error>
  /** Delete worktree pools no Arena home owns under these checkouts; see `removeOrphanPools`. */
  readonly removeOrphanPools: (checkouts: readonly string[]) => Effect.Effect<{ readonly removed: number }, Error>
  /** Build a repository's spare pair for its first battle in the background; see `prewarmProject`. */
  readonly prewarmProject: (directory: string) => Effect.Effect<void, Error>
  readonly snapshot: (chatID: string, afterSequence?: number) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly turn: (turnID: string, afterSequence?: number) => Effect.Effect<ReturnType<typeof project>, Error>
  /** One of a run's parts whole; a snapshot sends its large fields shortened (`withPartPreviews`). */
  readonly runPart: (
    runID: string,
    partID: string,
    location?: { readonly sessionID?: string; readonly messageID?: string },
  ) => Effect.Effect<{ readonly part: unknown }, Error>
  readonly diff: (turnID: string) => Effect.Effect<ArenaSchema.ComparisonDiff, Error>
  readonly fileDiff: (turnID: string, file: string) => Effect.Effect<ArenaSchema.ComparisonFileDiff, Error>
  readonly inspect: (chatID: string, turnID: string, side: Side) => Effect.Effect<ArenaSchema.Snapshot, Error>
  readonly inspectTree: (chatID: string, turnID: string, side: Side) => Effect.Effect<ArenaSchema.InspectTree, Error>
  readonly inspectFile: (
    chatID: string,
    turnID: string,
    side: Side,
    path: string,
  ) => Effect.Effect<ArenaSchema.InspectFile, Error>
  readonly replyPermission: (
    runID: string,
    requestID: string,
    response: PermissionV1.Reply,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly replyQuestion: (
    runID: string,
    requestID: string,
    answers: ReadonlyArray<ReadonlyArray<string>>,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly rejectQuestion: (runID: string, requestID: string) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly beginNormalTurn: (input: {
    sessionID: SessionID
    messageID: MessageID
    /** The sender's own ID for the prompt (`paseoClientMessageId`), recorded on its turn. */
    clientMessageID?: string
    model?: { readonly providerID: ProviderV2.ID; readonly modelID: ModelV2.ID }
  }) => Effect.Effect<NormalTurnStart | undefined, Error>
  readonly recordNormalTurn: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<void>
  /**
   * Stop for a session outside a battle (Battle off), before the engine interrupts it: ends its
   * child agents, and holds their results and those of its background commands, which would
   * otherwise wake it again.
   */
  readonly stopNormalTurn: (sessionID: SessionID) => Effect.Effect<void>
  /** Lifts that hold. A prompt lifts it on its own; a command or a compaction is not an Arena turn. */
  readonly releaseStoppedWork: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * Fails while the session's chat has not recovered from the last restart, as a prompt does
   * (`beginNormalTurn`): a command, a shell or a compaction would start the agent in a chat whose
   * next recovery try takes that work for a battle the quit interrupted.
   */
  readonly requireRecovered: (sessionID: SessionID) => Effect.Effect<void, Error>
  /** What the command that starts a Battle off prompt sends. Nothing for text that names none. */
  readonly expandPrompt: (
    sessionID: SessionID,
    text: string,
  ) => Effect.Effect<
    | (CommandExpansion & {
        readonly name: string
        /** Undoes `commit`, for a message the session then refused. */
        readonly revert: Effect.Effect<void, Error>
      })
    | undefined,
    Error
  >
  /** Gives an idle Battle off session the assignment its compaction is answered with. */
  readonly beginCompaction: (sessionID: SessionID) => Effect.Effect<void, Error>
  /** A rewind of a chat's canonical session committed; its removed battle turns leave the chat. */
  readonly recordRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly singleAgentVote: (
    sessionID: string,
    ratingID: string,
    vote: SingleAgentVote,
    participantID?: string,
    token?: string,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly startTurn: (
    chatID: string,
    prompt: string,
    participantID?: string,
    autoAccept?: boolean,
    attachments?: readonly ArenaAttachments.Input[],
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly setAutoAccept: (sessionID: string, enabled: boolean) => Effect.Effect<void, Error>
  readonly reply: (
    turnID: string,
    prompt: string,
    target: ReplyTarget,
    attachments?: readonly ArenaAttachments.Input[],
    replyID?: string,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly interruptSteer: (
    runID: string,
    expectedMessageID: string,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly discardSteer: (
    runID: string,
    expectedMessageIDs: readonly string[],
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  /** Continue every side of the battle that can go on, together; see `battleRetries`. */
  readonly retryBattle: (turnID: string) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly vote: (
    turnID: string,
    vote: Vote,
    participantID?: string,
    /** The voter is taking a failed side's work on purpose; see `canAcceptFailed`. */
    acceptFailed?: boolean,
    token?: string,
    context?: VoteContext,
    pushChoiceId?: string,
    dismissPush?: boolean,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly recordReview: (
    turnID: string,
    events: readonly ReviewEventInput[],
    participantID?: string,
    ipAddress?: string,
  ) => Effect.Effect<ReviewIngestResult, Error>
  readonly retryResolution: (
    turnID: string,
    /** `restore_workspace` puts back a checkout an apply left half written, and does nothing else. */
    mode?: ApplyBaseChoice | "restore_workspace",
    answers?: readonly ReviewAnswer[],
  ) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly retryComparison: (turnID: string) => Effect.Effect<ReturnType<typeof project>, Error>
  readonly stop: (turnID: string) => Effect.Effect<ReturnType<typeof project>, Error>
  /** Keep a side after a stop, or discard the battle; see `canDiscardBattle`. */
  readonly resolveStop: (
    turnID: string,
    resolution: StopResolution,
    revision: number,
    options?: ResolveStopOptions,
  ) => Effect.Effect<ReturnType<typeof project>, Error>
}

export interface ResolveStopOptions {
  readonly discardReason?: DiscardReason
  /** Free text that only accompanies `discardReason: "other"`. */
  readonly discardReasonText?: string
  readonly token?: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Arena") {}

export function normalTurnReservations() {
  const counts = new Map<string, number>()
  return {
    reserve(sessionID: string) {
      counts.set(sessionID, (counts.get(sessionID) ?? 0) + 1)
    },
    release(sessionID: string) {
      const count = counts.get(sessionID) ?? 0
      if (count <= 1) return counts.delete(sessionID)
      counts.set(sessionID, count - 1)
    },
    active(sessionID: string) {
      return (counts.get(sessionID) ?? 0) > 0
    },
  }
}

function promptBlocked(result: Exit.Exit<SessionV1.WithParts | void, unknown>) {
  const answer = Exit.isSuccess(result) ? result.value?.info : undefined
  return answer?.role === "assistant" && answer.error?.name === "ContentFilterError"
}

type AssistantError = NonNullable<SessionV1.Assistant["error"]>

/**
 * What ended a failed run, for its Retry (`RunFailure`). Only an error in the model's own answer can
 * be the model's; a prompt that ended without one failed in the engine. Spent credits, a stalled or
 * unanswered request and an unavailable model pass without any change to the request.
 */
function settledFailure(
  promptExit: Exit.Exit<SessionV1.WithParts | void, unknown>,
  error: AssistantError | undefined,
): RunFailure {
  if (Exit.isFailure(promptExit) && Cause.squash(promptExit.cause) instanceof ChildWaitLimitError) {
    return "background_wait"
  }
  if (!error) return "external"
  if (error.name === "ContentFilterError") return "content_filter"
  if (SessionRetry.retryable(error, "arena") !== undefined) return "external"
  if (error.name === "APIError" && error.data.statusCode === 402) return "external"
  if (error.name === "MessageOutputLengthError") return "model"
  const external = [ArenaResponseRecovery.IDLE_EXHAUSTED, ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED]
  if (external.includes(error.data.message) || error.data.message.startsWith("Model unavailable:")) {
    return "external"
  }
  return "model"
}

/** Whether a contestant prompt ended in a failure of its own: an error or defect, or an errored answer. */
function promptFailed(promptExit: Exit.Exit<SessionV1.WithParts | void, unknown>) {
  if (Exit.isFailure(promptExit)) return !Cause.hasInterruptsOnly(promptExit.cause)
  const answer = promptExit.value?.info
  return answer?.role === "assistant" && answer.error !== undefined && answer.error.name !== "MessageAbortedError"
}

/** Whether a contestant prompt finished with a clean terminal assistant answer before a halt. */
function promptCompleted(promptExit: Exit.Exit<SessionV1.WithParts | void, unknown>) {
  if (!Exit.isSuccess(promptExit)) return false
  const answer = promptExit.value?.info
  return (
    answer?.role === "assistant" &&
    answer.error === undefined &&
    answer.time.completed !== undefined &&
    Boolean(answer.finish) &&
    !["error", "tool-calls", "tool_calls", "unknown"].includes(answer.finish!) &&
    !ArenaResponseRecovery.reason(answer.finish!)
  )
}

// The turn's last answer. Replies to messages delivered mid-turn (a background result, a steer)
// belong to it too, so the answer is the last assistant message after the prompt.
function singleAgentResponse(transcript: readonly SessionV1.WithParts[], messageID: string) {
  const start = transcript.findIndex((message) => message.info.id === messageID)
  const last = (
    start < 0
      ? transcript.findLast((message) => message.info.role === "assistant" && message.info.parentID === messageID)
      : transcript.slice(start + 1).findLast((message) => message.info.role === "assistant")
  )?.info
  if (last?.role !== "assistant") return "failed"
  if (last.error?.name === "MessageAbortedError") return "stopped"
  if (
    last.error ||
    last.time.completed === undefined ||
    !last.finish ||
    ["error", "tool-calls", "tool_calls", "unknown"].includes(last.finish) ||
    ArenaResponseRecovery.reason(last.finish)
  )
    return "failed"
  return "complete"
}

export const layer: Layer.Layer<
  Service,
  never,
  | Config.Service
  | InstanceStore.Service
  | Git.Service
  | Session
  | SessionPrompt
  | Image.Service
  | SessionStatus
  | Permission
  | Question
  | Worktree.Service
  | MoveSessionService
  | LocationServiceMap.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const underlyingGit = yield* Git.Service
    // Request English diagnostics without changing sorting or text encoding for filters and hooks.
    // Path-only queries keep the layout cache.
    const git: Git.Interface = {
      ...underlyingGit,
      run: (args, options) =>
        underlyingGit.run(
          args,
          Git.layoutQuery(args) ? options : { ...options, env: { ...options.env, LANGUAGE: "C", LC_MESSAGES: "C" } },
        ),
    }
    const instances = yield* InstanceStore.Service
    const sessions = yield* Session
    const prompts = yield* SessionPrompt
    const image = yield* Image.Service
    const statuses = yield* SessionStatus
    const permissions = yield* Permission
    const questions = yield* Question
    const worktrees = yield* Worktree.Service
    const mover = yield* MoveSessionService
    const locations = yield* LocationServiceMap.Service
    const scope = yield* Scope.Scope
    const operationTrackers = new WeakMap<Store, ReturnType<typeof createArenaOperationTracker>>()
    const operationTrackerFor = (store: Store) => {
      const existing = operationTrackers.get(store)
      if (existing) return existing
      const created = createArenaOperationTracker({
        publish: (turnID, activeOperations, progress) =>
          promise(async () => {
            const patch: {
              activeOperations: readonly ArenaActiveOperation[]
              operationProgress?: readonly ArenaOperationProgress[]
            } = { activeOperations: [...activeOperations] }
            if (progress) {
              const current = await store.turn(turnID)
              patch.operationProgress = mergeOperationProgress(current?.operationProgress ?? [], progress)
            }
            await store.updateTurn(turnID, patch)
          }).pipe(Effect.asVoid),
        log: ({ turnID, operation, durationMs }) =>
          Effect.logDebug("Arena transition operation completed", { turnID, operation, durationMs }),
      })
      operationTrackers.set(store, created)
      return created
    }
    const trackOperation = <A, E, R>(
      store: Store,
      turnID: string,
      operation: ArenaActiveOperation,
      effect: Effect.Effect<A, E, R>,
    ) => operationTrackerFor(store).track(turnID, operation, effect)
    let telemetryStore: Store | undefined
    let telemetry: ReturnType<typeof createTelemetry> | undefined
    let recorder: Recorder | undefined
    let sleepWatch: SleepWatch | undefined
    /**
     * A turn's queued events still being written after its battle went on without them. Battle
     * metrics read the tool count those events add, so they wait for this before reading.
     */
    const recorderDrains = new Map<string, Promise<void>>()
    /**
     * Waits for a turn's queued events, at most RECORDER_DRAIN_WAIT. Neither the vote, the report
     * nor cleanup reads them, so a queue that runs behind drains in the background instead of
     * holding the battle. `drained` runs once the queue is empty, whether in time or later.
     */
    const awaitRecorder = Effect.fnUntraced(function* (turnID: string, drained?: () => void) {
      const current = recorder
      if (!current) return drained?.()
      const flushing = current.flush(turnID)
      // Awaited below or in the background; this only keeps a late failure from going unhandled.
      flushing.catch(() => undefined)
      const flushed = yield* promise(() => flushing).pipe(Effect.timeoutOption(RECORDER_DRAIN_WAIT))
      if (Option.isSome(flushed)) return drained?.()
      yield* Effect.logWarning("Arena event recorder is behind; the battle goes on while it drains", { turnID })
      const drain = flushing.then(
        () => undefined,
        () => undefined,
      )
      recorderDrains.set(turnID, drain)
      void drain.then(() => {
        if (recorderDrains.get(turnID) === drain) recorderDrains.delete(turnID)
      })
      yield* Effect.tryPromise({ try: () => flushing, catch: (cause) => cause }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Arena event recorder failed after the battle went on", { turnID, cause }),
        ),
        Effect.ensuring(Effect.sync(() => drained?.())),
        Effect.forkIn(scope),
      )
    })
    const activeNormalTurns = normalTurnReservations()
    const activatingBattles = new Set<string>()
    const chatCreationLocks = new Map<string, Semaphore.Semaphore>()
    const turnStartLocks = new Map<string, Semaphore.Semaphore>()
    const repositoryMutationLocks = new Map<string, Semaphore.Semaphore>()
    const checkoutCleanupLocks = new Map<string, Semaphore.Semaphore>()
    const turnCopyManifests = new Map<string, CopyManifest>()
    // A queued steer can be promoted by interrupting the current request. Keep this marker in
    // memory so the prompt fiber that owns finalization resumes the persisted user message after
    // its runner is cancelled. A separate reply fiber must not call prompts.loop: doing so would
    // let the original settleSide finalize the run while the replacement is still starting.
    const interruptingSteers = new Map<string, { readonly messageID: string }>()
    const discardingSteers = new Set<string>()
    // A run's prompt fiber closes its turn under the run's gate once no steer waits and its runner is
    // idle; a steer is admitted under the same gate. A closing run takes no steer, so none is left in
    // Core's inbox after the run's last delivery. The mark lasts until the run is finalized.
    const steerGates = KeyedMutex.makeUnsafe<string>()
    const closingRuns = new Set<string>()
    // Runs that answered and only wait for a background command. A vote for one ends its wait.
    const commandWaits = new Map<string, { ended: boolean }>()
    // Runs being cancelled while their turn still reads as running, as when the other side's
    // environment setup failed. A cancelled child's result must not count as new work for them.
    const haltingRuns = new Set<string>()
    const promptDeclines = createPromptDeclines()
    const withSteerGates = <A, E, R>(runIDs: readonly string[], effect: Effect.Effect<A, E, R>) =>
      [...new Set(runIDs)].sort().reduceRight((inner, runID) => steerGates.withLock(runID)(inner), effect)
    // Aborted by Stop, so a stopped battle resolves without waiting for the rest of its copy.
    const environmentCopyStops = new Map<string, AbortController>()
    // Core's interrupt acknowledges before its runner settles. Follow the Arena prompt through
    // child cleanup, but not the environment check or Git finalization that follows it.
    const activePrompts = new Map<string, Deferred.Deferred<void>>()
    // Active execution/continuation fibers per turn, so the stop watchdog or a stuck-stopping
    // discard can interrupt a hung side without waiting for an engine restart.
    const activeTurnFibers = new Map<string, Map<Fiber.Fiber<unknown, unknown>, TurnWork>>()
    const trackTurnFiber = (turnID: string, fiber: Fiber.Fiber<unknown, unknown>, work: TurnWork) => {
      let fibers = activeTurnFibers.get(turnID)
      if (!fibers) {
        fibers = new Map()
        activeTurnFibers.set(turnID, fibers)
      }
      fibers.set(fiber, work)
      fiber.addObserver(() => {
        const current = activeTurnFibers.get(turnID)
        if (!current) return
        current.delete(fiber)
        if (current.size === 0) activeTurnFibers.delete(turnID)
      })
    }
    /**
     * Fork a turn's battle work where the watchdog and Discard can interrupt it. The fiber waits
     * for Git like any battle, whatever started it: a restart's recovery resumes battles too.
     */
    const forkTurnWork = <A, E, R>(turnID: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const work: TurnWork = { abandoned: false, interrupting: false, stopped: Deferred.makeUnsafe<void>() }
        return effect.pipe(
          Effect.provideService(TurnWork, work),
          unlimitGit,
          Effect.forkIn(scope),
          Effect.tap((fiber) => Effect.sync(() => trackTurnFiber(turnID, fiber, work))),
        )
      })
    const signalTurnStopped = (turnID: string) =>
      Effect.sync(() => {
        for (const work of activeTurnFibers.get(turnID)?.values() ?? []) {
          Deferred.doneUnsafe(work.stopped, Effect.void)
        }
      })
    const interruptTurnFibers = Effect.fnUntraced(function* (store: Store, turnID: string, protectSaves = false) {
      const own = yield* Effect.service(TurnWork)
      if (protectSaves && sideResultSaves.has(turnID)) return false
      const fibers = [...(activeTurnFibers.get(turnID) ?? [])]
      if (fibers.length === 0) return true
      // A save cannot enter between the watchdog's check and the interrupt reaching its fiber.
      for (const [, work] of fibers) work.interrupting = true
      // Request interrupt on every active fiber for this turn, waiting briefly for interruptible
      // fibers to unwind without blocking forever if one is wedged in an uninterruptible promise.
      const interrupt = Effect.forEach(
        fibers,
        ([fiber]) =>
          Fiber.interrupt(fiber).pipe(
            Effect.forkIn(scope),
            Effect.flatMap((interrupter) => Fiber.await(interrupter).pipe(Effect.timeoutOption(Duration.seconds(2)))),
          ),
        { concurrency: "unbounded", discard: true },
      )
      // The cancel worker itself is among the fibers being interrupted. Keep the cancel step
      // visible through the bounded wait for the other fibers, but don't relabel stuck Git as cancel.
      const canceling = operationTrackerFor(store).snapshot(turnID).includes("stopping_agents")
      yield* canceling ? trackOperation(store, turnID, "stopping_agents", interrupt) : interrupt
      // The caller writes the turn's runs next. A fiber that outlived the wait is still unwinding
      // and may be past the point an interrupt reaches, so it loses the store and Git from here.
      // Marked in the same step as the check, before the caller runs again.
      const remaining = activeTurnFibers.get(turnID)
      for (const [fiber, work] of fibers) {
        if (work !== own && remaining?.has(fiber)) work.abandoned = true
      }
      return true
    })
    // Per-turn watchdog timers started on `Arena.stop`, and a per-turn lock that keeps the
    // watchdog's interrupted recovery from racing a manual Discard from stuck `stopping`.
    const stopWatchdogs = new Map<string, Fiber.Fiber<void, never>>()
    const stopRecoveryLocks = KeyedMutex.makeUnsafe<string>()
    // Per-chat retry loops for worktrees left behind by a failed removal, and a per-run lock so a
    // send's service stop and a background retry never work on the same run at once.
    const failedCleanupRetries = new Map<string, Fiber.Fiber<void, never>>()
    const runCleanupLocks = KeyedMutex.makeUnsafe<string>()
    const cancelStopWatchdog = Effect.fnUntraced(function* (turnID: string) {
      const fiber = stopWatchdogs.get(turnID)
      if (!fiber) return
      stopWatchdogs.delete(turnID)
      yield* Fiber.interrupt(fiber)
    })
    // Track saves so the stop watchdog does not interrupt Git while saving a result.
    const sideResultSaves = new Map<string, number>()
    const savingSideResult = <A, E, R>(turnID: string, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.map(Effect.service(TurnWork), (work) => {
          if (work?.interrupting) return false
          sideResultSaves.set(turnID, (sideResultSaves.get(turnID) ?? 0) + 1)
          return true
        }),
        (registered) => (registered ? effect : Effect.interrupt),
        (registered) =>
          Effect.sync(() => {
            if (!registered) return
            const held = (sideResultSaves.get(turnID) ?? 1) - 1
            if (held > 0) sideResultSaves.set(turnID, held)
            else sideResultSaves.delete(turnID)
          }),
      )
    const trustedWarmPairs = new WeakMap<Store, Set<string>>()
    // Pairs trusted again from their seal after a restart. Their forks were localized against a
    // port bank an earlier process reserved, so a send forks again rather than reuse them.
    const restoredWarmPairs = new WeakMap<Store, Set<string>>()
    // Raised each time a chat's seal is discarded, so a seal being written for a pair the chat has
    // since let go of is dropped instead of stored.
    const sealEpochs = new Map<string, number>()
    // The checkout's ignored directory roots, one journal per chat for its whole life. A mark is
    // a moment in it, so "has this root been written since that clone" is one lookup.
    const journal = createIgnoredJournal()
    // Each kept worktree's copied roots, from the end of its sync to the start of its next one.
    const slotWatch = createSlotWatch()
    const watcherUnavailable = watcherBackendUnavailable()
    if (watcherUnavailable) {
      yield* Effect.logError("Arena filesystem watcher unavailable; every send scans both sides' copied roots", {
        reason: watcherUnavailable,
        platform: process.platform,
        arch: process.arch,
      })
    }
    // What this process knows about a kept worktree's ignored content, by resolved directory. A
    // worktree without an entry has unknown history, so its roots are cloned again, which is
    // always exact. Moved with the worktree when it is adopted into a new path.
    const slotStates = new Map<string, SlotState>()
    const gitCorruption = new ArenaGitCorruption.Guard()
    // Linked worktrees have separate checkout roots but share one object store.
    const objectStoreKey = (chat: Pick<SlotOwner, "repository" | "canonicalCheckout">) =>
      chat.canonicalCheckout?.commonGitDir ?? chat.repository.root
    // The journal position taken before a warm pair's first clone, by `warmPairKey`.
    const warmMarks = new Map<string, JournalMark>()
    // Open streams per chat, and when each chat last stopped being watched. Process-local: a
    // restarted engine has loaded nothing.
    const watchedChats = new Map<string, number>()
    const unwatchedSince = new Map<string, number>()
    /** The unwatched spell in which a chat's left-over servers were stopped, so each is looked for once. */
    const serversStopped = new Map<string, number>()
    // Sends waiting for a chat's start lock, so an environment release holding it can stand down.
    const waitingStarts = new Map<string, number>()
    let idleUnloadStarted = false
    const reconciledComparisonStores = new WeakSet<Store>()
    let recoverInterrupted: (store: Store, only?: ChatDocument) => Effect.Effect<void, Error> = () => Effect.void

    // On stderr, which the daemon keeps in its log: a process stopped at startup needs a trace.
    const orphanShells = promise(() => stopOrphanShells(shellLedgerDirectory())).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result.stopped.length === 0 && result.ownerRunning.length === 0) return
          console.warn("Arena checked the shells of earlier engines", {
            stopped: result.stopped.map((shell) => shell.pid),
            killed: result.killed.map((shell) => shell.pid),
            ownerRunning: result.ownerRunning.map((shell) => shell.pid),
          })
        }),
      ),
      Effect.map((result) => ({ ...result, stoppedAt: Date.now() })),
      // The ledger stays for the next start. Recovery goes on: a battle must still open.
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          console.warn("Arena could not stop the shells of an earlier engine", Cause.pretty(cause))
          return { stopped: [], killed: [], ownerRunning: [], stoppedAt: Date.now() }
        }),
      ),
    )
    const stopOrphanShellsOnce = yield* Effect.cached(orphanShells)
    if (enabled()) yield* stopOrphanShellsOnce.pipe(Effect.forkIn(scope))

    const getStore = promise(() => runtimeStore()).pipe(
      Effect.tap((store) =>
        Effect.sync(() => {
          if (telemetryStore === store) return
          recorder?.close()
          telemetryStore = store
          telemetry = createTelemetry(store)
          setTelemetry(telemetry)
          recorder = new Recorder(store)
          sleepWatch?.close()
          sleepWatch = new SleepWatch((sleep) =>
            store.recordSleep(sleep).catch((cause) => {
              console.warn("Arena could not record a sleep of the machine; its runs count it as worked", cause)
            }),
          )
        }),
      ),
    )

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        recorder?.close()
        sleepWatch?.close()
        telemetry = undefined
        setTelemetry(undefined)
      }),
    )

    // Recovery goes on past a chat it cannot recover, so one broken chat no longer takes every chat's
    // battles with it. The app's calls that show that chat or start work in it (`CallChat`) fail, as
    // every call did before, until it recovers, and try it again, alone, first. Nothing starts in the
    // chat meanwhile, so a later try never finds live work it would take for interrupted.
    const unrecovered = new Set<string>()
    // The app asks about a chat several times at once, and each try reads its runs and its checkout,
    // so one try runs per chat, the calls meanwhile join it, and those soon after take its outcome.
    // Each chat is tried on its own: one whose Git hangs keeps no other chat waiting.
    const recoveryTries = new Map<string, Promise<void>>()
    const recoveryTriedAt = new Map<string, number>()
    // Block retries from the start of archiveSession. A reconnect can arrive before archiveChat reads the active turn.
    const archiving = new Set<string>()
    const recovered = Effect.fn("Arena.recovered")(function* (store: Store, target: ChatTarget) {
      if (unrecovered.size === 0) return
      const chatID =
        "chatID" in target
          ? target.chatID
          : "turnID" in target
            ? (yield* promise(() => store.turn(target.turnID)))?.chatID
            : (yield* promise(() => store.chatForSession(target.sessionID)))?._id
      if (chatID === undefined || !unrecovered.has(chatID)) return
      let attempt = recoveryTries.get(chatID)
      if (!attempt && !archiving.has(chatID) && Date.now() - (recoveryTriedAt.get(chatID) ?? 0) >= recoveryRetryMs()) {
        recoveryTriedAt.set(chatID, Date.now())
        const tried = Effect.gen(function* () {
          const chat = yield* promise(() => store.chat(chatID))
          if (!chat) return void unrecovered.delete(chatID)
          yield* recoverInterrupted(store, chat)
        }).pipe(limitGit)
        // Not the caller's fiber: a call that gives up leaves the try to the others that joined it.
        attempt = Effect.runPromise(tried).finally(() => recoveryTries.delete(chatID))
        recoveryTries.set(chatID, attempt)
      }
      const joined = attempt
      if (joined) yield* promise(() => joined)
      if (unrecovered.has(chatID))
        return yield* Effect.fail(new Error(`Arena startup recovery failed for chat ${chatID}`))
    })

    const available = Effect.fn("Arena.available")(function* () {
      if (!enabled()) return yield* Effect.fail(new Error("Arena mode is disabled"))
      const store = yield* getStore
      yield* promise(() => recoverOnce(() => Effect.runPromise(recoverInterrupted(store).pipe(limitGit))))
      const target = yield* Effect.service(CallChat)
      if (target) yield* recovered(store, target)
      return store
    })
    const forChat = <A, E, R>(target: ChatTarget, effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, CallChat, target)
    const requireRecovered = (sessionID: SessionID) =>
      Effect.suspend(() => (enabled() ? forChat({ sessionID }, available()).pipe(Effect.asVoid) : Effect.void))

    const revealTelemetry = (turn: TurnDocument, metrics: Awaited<ReturnType<typeof resolvedPlacement>>["metrics"]) =>
      promise(() => telemetry?.reveal?.({ runIDs: Object.values(turn.runIDs), metrics }) ?? Promise.resolve())
    /** For a battle that ends unrevealed: its generations' usage stays blind and is not held for a reveal. */
    const releaseTelemetry = (turn: TurnDocument) =>
      promise(() => telemetry?.release?.({ runIDs: Object.values(turn.runIDs) }) ?? Promise.resolve())

    const withGit = <A, E, R>(effect: Effect.Effect<A, E, R | Git.Service>) =>
      interruptAbandoned(effect.pipe(Effect.provideService(Git.Service, git)))
    const gitTimeoutMs = () => {
      const configured = Number(process.env.OPENCODE_ARENA_FINALIZATION_GIT_TIMEOUT_MS)
      return Number.isFinite(configured) && configured > 0 ? configured : 45_000
    }
    // Bound Stop operations, recovery probes, and cleanup that use this deadline. The snapshot
    // and ref import run separately so slow Git cannot lose a contestant result.
    const gitDeadline =
      (step: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const limited = yield* Effect.service(GitLimited)
          const work = yield* Effect.service(TurnWork)
          if (limited) {
            return yield* effect.pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(gitTimeoutMs()),
                orElse: () => Effect.fail(new GitDeadlineError(`Git timed out while ${step}`)),
              }),
            )
          }
          if (!work) return yield* effect
          const deadline = Deferred.await(work.stopped).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(gitTimeoutMs()))),
            Effect.andThen(Effect.fail(new GitDeadlineError(`Git timed out while ${step}`))),
          )
          return yield* Effect.raceFirst(effect, deadline)
        })
    // Opening a folder reads its Git layout. Where the fiber is `GitLimited` (or its turn has been
    // stopped) that read is bounded too; the load itself is left running, so a later battle joins
    // it and waits for Git's answer instead of the folder being recorded as anything it is not.
    const inDirectory = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const limited = yield* Effect.service(GitLimited)
        const work = yield* Effect.service(TurnWork)
        if (limited || (work !== undefined && Deferred.isDoneUnsafe(work.stopped))) {
          yield* instances.load({ directory }).pipe(gitDeadline("opening the folder"))
        }
        return yield* instances.provide({ directory }, effect)
      })
    /**
     * What a contestant session may not change or reach outside its worktree: it reads the main
     * checkout but does not write to it, and does not reach the checkout's `.agent-duel`, which holds
     * the other side's worktree and every earlier turn's, except for its own worktree and host
     * repository. Each path is listed under both its spelling and its real path, so a contestant
     * cannot reach the checkout through `/private/tmp` when it lives under `/tmp`.
     */
    const contestantSandbox = (repositoryRoot: string, sessionID: string, worktree: string) => {
      const spellings = ArenaContestant.spellings
      return {
        tmp: ArenaContestant.tmpDirectory(sessionID),
        readOnly: spellings(repositoryRoot),
        blocked: spellings(localStatePath(repositoryRoot)),
        own: [...spellings(worktree), ...spellings(hostRepoPath(worktree))],
      } satisfies ArenaContestant.Sandbox
    }
    const forkInto = (input: ArenaFork.Input) =>
      forkSessionInto({ ...input, expireReasoning: true }).pipe(
        Effect.provideService(Session, sessions),
        Effect.provideService(MoveSessionService, mover),
        Effect.provideService(InstanceStore.Service, instances),
        Effect.provideService(Git.Service, git),
      )
    /** `lastTurnStart` for a chat. A failed read only leaves the history whole. */
    const contestantPruneBoundary = Effect.fn("Arena.contestantPruneBoundary")(function* (
      store: Store,
      chatID: string,
      transcript: readonly SessionV1.WithParts[],
    ) {
      const turns = yield* promise(() => store.turnsForChat(chatID)).pipe(Effect.catch(() => Effect.succeed(undefined)))
      const start = turns ? lastTurnStart(turns, transcript) : undefined
      return start ? MessageID.make(start) : undefined
    })
    const repositoryMutationLock = (commonGitDir: string) => {
      const existing = repositoryMutationLocks.get(commonGitDir)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      repositoryMutationLocks.set(commonGitDir, created)
      return created
    }
    // Requests for a repository's lock that someone is waiting on, by repository, from the moment
    // they ask until they let go: a send, a vote, a chat being opened.
    const repositoryForeground = new Map<string, number>()
    const repositoryBackgroundLocks = new Map<string, Semaphore.Semaphore>()
    const countForeground = (commonGitDir: string, by: number) => {
      const count = (repositoryForeground.get(commonGitDir) ?? 0) + by
      if (count > 0) repositoryForeground.set(commonGitDir, count)
      else repositoryForeground.delete(commonGitDir)
    }
    const withRepositoryMutation = <A, E, R>(commonGitDir: string, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => countForeground(commonGitDir, 1)),
        () => repositoryMutationLock(commonGitDir).withPermits(1)(effect),
        () => Effect.sync(() => countForeground(commonGitDir, -1)),
      )
    /**
     * The repository lock for work nobody waits on: spare builds and warm preparation. Their host
     * copies hold the lock for seconds on Windows, and the lock is first come first served, so a
     * send or a vote arriving behind a few of them waited for all of them. This waits until no
     * foreground request is pending and lets one background holder at a time queue, so a
     * foreground request waits for at most the one hold already under way.
     */
    const withBackgroundRepositoryMutation = <A, E, R>(commonGitDir: string, effect: Effect.Effect<A, E, R>) => {
      const existing = repositoryBackgroundLocks.get(commonGitDir)
      const background = existing ?? Semaphore.makeUnsafe(1)
      if (!existing) repositoryBackgroundLocks.set(commonGitDir, background)
      return background.withPermits(1)(
        Effect.gen(function* () {
          while (repositoryForeground.has(commonGitDir)) yield* Effect.sleep(Duration.millis(25))
          return yield* repositoryMutationLock(commonGitDir).withPermits(1)(effect)
        }),
      )
    }
    const checkoutCleanupLock = (root: string) => {
      const existing = checkoutCleanupLocks.get(root)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      checkoutCleanupLocks.set(root, created)
      return created
    }
    const preparationPhase =
      (phase: string, context: { chatID?: string; turnID?: string; side?: Side; directory?: string }) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const startedAt = new Date().toISOString()
          const started = performance.now()
          return yield* effect.pipe(
            Effect.onExit((exit) =>
              Effect.logInfo("Arena preparation phase", {
                ...context,
                phase,
                startedAt,
                durationMs: Math.round(performance.now() - started),
                outcome: Exit.isSuccess(exit) ? "success" : "failure",
                ...(Exit.isFailure(exit) ? { error: Cause.pretty(exit.cause) } : {}),
              }),
            ),
          )
        })
    // Process-local, like what it records: a restarted engine prepares again.
    const preparedContestants = new Set<string>()
    // The preparation still running in a directory, so a worktree about to be synced, moved or
    // released can stop it first: it loads the directory's instance, which writes into it.
    const preparations = new Map<string, Fiber.Fiber<void>>()
    /**
     * Start what a contestant's first prompt would otherwise start once the battle is running:
     * its directory's location services and its snapshot baseline. Detached so no setup waits on
     * it; a prompt that arrives first joins the build already in flight.
     */
    const prepareContestant = (directory: string, context: { chatID?: string; turnID?: string; side?: Side }) =>
      Effect.gen(function* () {
        const key = resolvePath(directory)
        // The directory's instance writes into it from here until it is disposed.
        const slot = slotStates.get(key)
        if (slot?.stoppedAt !== undefined) {
          const { stoppedAt: _stoppedAt, ...running } = slot
          slotStates.set(key, running)
        }
        const fiber = yield* inDirectory(directory, prompts.prepare()).pipe(
          preparationPhase("prepare-contestant", { ...context, directory }),
          Effect.tap(() => Effect.sync(() => preparedContestants.add(directory))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena contestant preparation failed", { ...context, directory, cause }),
          ),
          Effect.forkIn(scope),
        )
        preparations.set(key, fiber)
        fiber.addObserver(() => {
          if (preparations.get(key) === fiber) preparations.delete(key)
        })
      })
    /** Stop the directory's preparation and forget that it ran; whatever runs there next prepares again. */
    const stopPreparation = Effect.fnUntraced(function* (directory: string) {
      const key = resolvePath(directory)
      const fiber = preparations.get(key)
      preparations.delete(key)
      preparedContestants.delete(directory)
      if (fiber) yield* Fiber.interrupt(fiber)
    })
    const warmPairKey = (chatID: string, generation: number) => `${chatID}:${generation}`
    const trustWarmPair = (store: Store, chatID: string, generation: number) => {
      const trusted = trustedWarmPairs.get(store) ?? new Set<string>()
      trusted.add(warmPairKey(chatID, generation))
      trustedWarmPairs.set(store, trusted)
    }
    const distrustWarmPair = (store: Store, chatID: string, generation: number) => {
      restoredWarmPairs.get(store)?.delete(warmPairKey(chatID, generation))
      return trustedWarmPairs.get(store)?.delete(warmPairKey(chatID, generation))
    }
    const isWarmPairTrusted = (store: Store, chatID: string, generation: number) =>
      trustedWarmPairs.get(store)?.has(warmPairKey(chatID, generation)) === true
    /** Trusted because this process prepared the pair, not because a seal vouched for it. */
    const isWarmPairPreparedHere = (store: Store, chatID: string, generation: number) =>
      isWarmPairTrusted(store, chatID, generation) &&
      restoredWarmPairs.get(store)?.has(warmPairKey(chatID, generation)) !== true

    /**
     * The warm record for the chat's next turn, in whatever state, and where it is kept. Every
     * reader of the next pair comes through here, so the first turn's, which the chat holds, is
     * found like any other. It is read from the store as a turn's is: the chat a caller holds can
     * predate the record.
     */
    const warmRecordFor = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      if (chat.turnCount === 0) {
        const latest = yield* promise(() => store.chat(chat._id))
        const preparation = latest?.turnCount === 0 ? latest.initialWarmPreparation : undefined
        if (preparation?.generation !== 0) return undefined
        const owner: WarmOwner = { kind: "chat", chatID: chat._id }
        return { owner, preparation }
      }
      const turn = yield* promise(() =>
        store.turns.findOne({ chatID: chat._id, "warmPreparation.generation": chat.turnCount }),
      )
      if (!turn?.warmPreparation) return undefined
      const owner: WarmOwner = { kind: "turn", turn }
      return { owner, preparation: turn.warmPreparation }
    })

    /**
     * Drop the chat's seal: its pair is no longer the one it describes, or is about to be written
     * into. A seal being written meanwhile is dropped too (`sealEpochs`).
     */
    const discardWarmSeal = (store: Store, chatID: string) =>
      Effect.sync(() => sealEpochs.set(chatID, (sealEpochs.get(chatID) ?? 0) + 1)).pipe(
        Effect.andThen(promise(() => store.artifacts.deleteOne({ _id: warmSealID(chatID) }))),
        Effect.ignore,
      )

    /**
     * Record a warm pair's progress where `warmRecordFor` finds it; `undefined` removes the record.
     * Any record written replaces the pair a seal could describe, so the chat's seal goes first.
     */
    const writeWarmRecord = (store: Store, owner: WarmOwner, preparation: WarmPreparation | undefined) =>
      discardWarmSeal(store, owner.kind === "turn" ? owner.turn.chatID : owner.chatID).pipe(
        Effect.andThen(writeWarmRecordNow(store, owner, preparation)),
      )
    const writeWarmRecordNow = (store: Store, owner: WarmOwner, preparation: WarmPreparation | undefined) =>
      promise(async () => {
        if (owner.kind === "turn") {
          if (preparation) await store.updateTurn(owner.turn._id, { warmPreparation: preparation })
          else await store.turns.updateOne({ _id: owner.turn._id }, { $unset: { warmPreparation: "" } })
          return
        }
        await store.updateChat(
          { _id: owner.chatID },
          preparation
            ? { $set: { initialWarmPreparation: preparation, updatedAt: new Date() } }
            : { $set: { updatedAt: new Date() }, $unset: { initialWarmPreparation: "" } },
        )
      })

    /** Every warm record a chat holds, its turns' and its own, for archive and eviction to clear. */
    const warmRecordsOf = (chat: ChatDocument, turns: readonly TurnDocument[]) =>
      [...turns.map((turn) => turn.warmPreparation), chat.initialWarmPreparation].filter(
        (preparation): preparation is WarmPreparation => preparation !== undefined,
      )

    /**
     * Trust is coverage, not a flag. A pair marked trusted in this process is only usable while
     * the watches can also account for every moment since it was synced: the checkout's journal
     * since the mark taken before the pair's first clone, and each worktree's own watch since its
     * sync ended. Any one of them failing sends the turn down the refresh path.
     */
    const warmPairIsUsable = (
      store: Store,
      chatID: string,
      generation: number,
      directories: readonly string[],
      roots: readonly string[],
    ) => {
      if (!isWarmPairTrusted(store, chatID, generation)) {
        return { usable: false as const, reason: "warm pair is not trusted in this process" }
      }
      const canonical = journal.changedSince(chatID, warmMarks.get(warmPairKey(chatID, generation)), roots)
      if (!canonical.complete) {
        return { usable: false as const, reason: canonical.reason ?? "the checkout's ignored content was not observed" }
      }
      if (canonical.changed.size > 0) {
        const changed = Array.from(canonical.changed).sort().join(", ")
        return { usable: false as const, reason: `ignored content changed in the checkout: ${changed}` }
      }
      for (const directory of directories) {
        const slot = slotWatch.settle(directory, roots)
        if (!slot.complete) {
          return {
            usable: false as const,
            reason: `${basename(directory)} was not watched: ${slot.reason ?? "unknown"}`,
          }
        }
        if (slot.changed.size > 0) {
          const changed = Array.from(slot.changed).sort().join(", ")
          return { usable: false as const, reason: `ignored content changed in ${basename(directory)}: ${changed}` }
        }
      }
      return { usable: true as const }
    }

    /**
     * Without a watcher backend (Windows) nothing observed the moments since the pair was synced,
     * but a sync taken with `scan` recorded each copied directory root's digest on both sides of
     * the copy (`treeDigest`). The checkout's roots and both worktrees' copies still digesting as
     * they did account for what the watches would have.
     */
    const scannedPairIsUsable = Effect.fnUntraced(function* (
      store: Store,
      chatID: string,
      generation: number,
      canonical: string,
      directories: readonly string[],
      roots: readonly string[],
    ) {
      if (!isWarmPairTrusted(store, chatID, generation)) {
        return { usable: false as const, reason: "warm pair is not trusted in this process" }
      }
      const records = directories.map((directory) => slotStates.get(slotKey(directory))?.ignored)
      const unscanned = directories.find((_, index) =>
        roots.some((root) => !records[index]?.get(root)?.sourceTree || !records[index]?.get(root)?.targetTree),
      )
      if (unscanned) return { usable: false as const, reason: `${basename(unscanned)} has no scan of its copied roots` }
      // Every tree at once; a root that cannot be read digests as nothing, which matches no record.
      const digestAll = (base: string) => Promise.all(roots.map((root) => treeDigest(join(base, root)).catch(() => "")))
      const [checkout, ...slots] = yield* Effect.promise(() => Promise.all([canonical, ...directories].map(digestAll)))
      for (const [index, directory] of directories.entries()) {
        for (const [position, root] of roots.entries()) {
          const record = records[index]?.get(root)
          if (record?.sourceTree !== checkout?.[position]) {
            return { usable: false as const, reason: `ignored content changed in the checkout: ${root}` }
          }
          if (record?.targetTree !== slots[index]?.[position]) {
            return { usable: false as const, reason: `ignored content changed in ${basename(directory)}: ${root}` }
          }
        }
      }
      return { usable: true as const }
    })

    const discoverRunServices = Effect.fn("Arena.discoverRunServices")(function* (
      run: RunDocument,
      adapter?: ServiceAdapter,
    ) {
      const preview = previewRoute(run.worktree)
      const routes = preview ? previewRoutes(preview) : persistedProxyRoutes(run.services)
      const captured = yield* promise(() =>
        captureOwnedServices({
          worktree: run.worktree,
          portAliases: run.portAliases,
          proxyRoutes: routes,
          ...(adapter ? { adapter } : {}),
        }),
      )
      const owned = assignProxyRoutes(captured, routes)
      observePreview(
        run.worktree,
        owned.flatMap((service) =>
          service.listeners.map((listener) => ({
            port: listener.port,
            ...(listener.alias ? { alias: listener.alias } : {}),
            command: service.command,
          })),
        ),
      )
      return [...(preview ? [previewEnvironmentService(preview, new Date())] : []), ...owned]
    })

    // A live submission is still working. Only offer Retry resolution once it needs help.
    const submittingChoices = new Set<string>()
    const projectCurrent = (snapshot: Parameters<typeof project>[0]) => {
      const turn = snapshot.turn
      if (turn && submittingChoices.has(turn._id)) return project(snapshot, "submitting")
      if (
        turn &&
        snapshot.chat.status === "battle_active" &&
        snapshot.chat.activeTurnID === turn._id &&
        needsDiscardCleanup(turn) &&
        !discardsInFlight.has(turn._id)
      )
        return project(snapshot, "retry_discard")
      return project(snapshot)
    }

    const projectSnapshot = Effect.fn("Arena.projectSnapshot")(function* (
      snapshot: Awaited<ReturnType<Store["snapshot"]>>,
      afterSequence: number,
      options: { controlsOnly?: boolean; discoverServices?: boolean } = {},
    ) {
      const controlsOnly = options.controlsOnly === true
      const store = yield* getStore
      const turn = snapshot.turn
      if (afterSequence < 0 && turn && !turn.resolution && turn.spendingLimit && !confirmedBattleLimit(turn)) {
        yield* promise(async () => {
          // A turn from before the per-battle check counted follow-ups only; the one-contestant check stands in.
          const limit = await checkBattleReply(turn._id, "one")
          return store.recheckLegacyBattleLimit(turn._id, limit === "battle_follow_up_both_limit" ? undefined : limit)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not recheck a saved battle limit", { turnID: turn._id, cause }),
          ),
          Effect.forkIn(scope),
        )
      }
      if (options.discoverServices !== false && afterSequence < 0 && snapshot.chat.status === "battle_active") {
        const adapter = sharedProcessTable()
        yield* Effect.forEach(
          snapshot.runs.filter((run) => !run.worktreeRemovedAt),
          (run) =>
            discoverRunServices(run, adapter).pipe(
              Effect.tap((services) =>
                sameServices(services, run.services)
                  ? Effect.void
                  : promise(() => store.updateRun(run._id, { services })).pipe(
                      Effect.tap(() => Effect.sync(() => (run.services = services))),
                    ),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Arena live service discovery failed", { runID: run._id, cause }),
              ),
            ),
          { concurrency: 2, discard: true },
        )
      }
      const projected = projectCurrent(snapshot)
      if (afterSequence >= 0 && !controlsOnly) return projected
      return yield* hydrateRuns(projected, snapshot, controlsOnly)
    })

    /**
     * Fill each contestant's thread in, from its archive or from the live session.
     *
     * Split out of `projectSnapshot` because every mutation answers with a snapshot too (`respond`).
     *
     * Service discovery stays in `projectSnapshot`: a mutation should not wait for discovery, and
     * a mutation has no reason to probe services it is often about to stop.
     */
    // A steer waits in Core's inbox until a step boundary delivers it, so the transcript alone
    // never holds a queued one. Pending input follows the delivered messages, as it will on delivery.
    // `from` is the run's prompt boundary (`promptBoundary`). The root is a fork of the whole chat,
    // so the read starts at the prompt instead of decoding every earlier turn and its images; until
    // the prompt is written (`null`) the thread is empty. An older run without a boundary and the
    // archive, which keeps the whole chat, pass `undefined` and read it all.
    // `queued` names the messages still in the inbox, read in the same pass: a delivered steer has no
    // answer until the model streams one, so the transcript cannot tell the app it left the queue.
    const queuedTranscript = Effect.fnUntraced(function* (sessionID: SessionID, from: string | undefined | null) {
      if (from === null) return { messages: [], queued: [] }
      const [messages, pending] = yield* Effect.all([
        sessions.messages({ sessionID, ...(from === undefined ? {} : { from: MessageID.make(from) }) }),
        sessions.pending({ sessionID }),
      ])
      return { messages: [...messages, ...pending], queued: pending.map((message) => message.info.id) }
    })
    const steerTranscript = (sessionID: SessionID, from: string | undefined | null) =>
      queuedTranscript(sessionID, from).pipe(Effect.map((transcript) => transcript.messages))

    const hydrateRuns = Effect.fn("Arena.hydrateRuns")(function* (
      projected: ReturnType<typeof project>,
      snapshot: Awaited<ReturnType<Store["snapshot"]>>,
      controlsOnly = false,
    ) {
      const store = yield* getStore
      const hydrated = yield* Effect.forEach(
        snapshot.runs,
        (run) =>
          Effect.gen(function* () {
            const sessionID = SessionID.make(run.rootSessionID)
            const sessionIDs = new Set([run.rootSessionID, ...run.descendantSessionIDs])
            const safeRequest = (type: string, request: unknown) => {
              const envelope = ArenaPrivacy.event({ type, properties: request }) as {
                readonly properties?: unknown
              }
              return envelope.properties ?? {}
            }
            if (run.archiveComplete && controlsOnly)
              return { key: run._id, value: { permissions: [], questions: [], status: { type: "idle" } } }
            if (run.archiveComplete) {
              const archived = yield* bestEffort(
                promise(async () => {
                  const { thread, permissionState, questionState } = await archivedThread(store, run)
                  return {
                    ...thread,
                    permissions: permissionState.map((request) => safeRequest("permission.asked", request)),
                    questions: questionState.map((request) => safeRequest("question.asked", request)),
                  }
                }),
              )
              return {
                key: run._id,
                value: archived.available ? archived.value : {},
              }
            }
            if (snapshot.chat.status !== "battle_active") return { key: run._id, value: {} }
            // Before `readyAt` the side's worktree is still being made and its session has not moved
            // there, so it has nothing live to show. Reading it would open the folder's services early,
            // and with them the user's MCP servers, in a folder staging may still remove.
            if (!run.readyAt) return { key: run._id, value: {} }
            const live = yield* inDirectory(
              run.worktree,
              Effect.all({
                messages: controlsOnly
                  ? Effect.succeed({ available: false as const })
                  : bestEffort(
                      Effect.forEach(
                        [...sessionIDs],
                        // The root's queued steers show at the end of its thread.
                        (id) =>
                          id === run.rootSessionID
                            ? queuedTranscript(sessionID, promptBoundary(run))
                            : sessions
                                .messages({ sessionID: SessionID.make(id) })
                                .pipe(Effect.map((messages) => ({ messages, queued: [] as string[] }))),
                        { concurrency: 4 },
                      ).pipe(
                        Effect.map((transcripts) => ({
                          // `fromPrompt` stays as the guard: an older run reads the whole root, and a
                          // row written after the prompt can still sort before it.
                          ...ArenaTranscript.withinBudget(
                            ArenaTranscript.fromPrompt(
                              ArenaTranscript.project(transcripts.flatMap((transcript) => transcript.messages)),
                              run.rootSessionID,
                              promptBoundary(run),
                            ),
                            run.rootSessionID,
                            promptBoundary(run),
                          ),
                          queuedMessageIDs: transcripts.flatMap((transcript) => transcript.queued),
                        })),
                        Effect.mapError(error),
                      ),
                    ),
                // The stream sends the thread as live changes and the rest of the run as controls-only
                // reads, so a steer leaving the inbox reaches the app through this list.
                queued:
                  controlsOnly && run.runState === "pending" && promptBoundary(run) !== null
                    ? bestEffort(
                        sessions
                          .pending({ sessionID })
                          .pipe(Effect.map((pending) => pending.map((message) => message.info.id))),
                      )
                    : Effect.succeed({ available: false as const }),
                status: bestEffort(
                  inDirectory(run.worktree, statuses.get(sessionID)).pipe(Effect.map(ArenaPrivacy.status)),
                ),
                permissions: bestEffort(
                  permissions
                    .list()
                    .pipe(
                      Effect.map((requests) =>
                        requests
                          .filter((request) => sessionIDs.has(request.sessionID))
                          .map((request) => safeRequest("permission.asked", request)),
                      ),
                    ),
                ),
                questions: bestEffort(
                  questions
                    .list()
                    .pipe(
                      Effect.map((requests) =>
                        requests
                          .filter((request) => sessionIDs.has(request.sessionID))
                          .map((request) => safeRequest("question.asked", request)),
                      ),
                    ),
                ),
              }),
            )
            return {
              key: run._id,
              value: {
                ...(live.messages.available ? live.messages.value : {}),
                ...(live.queued.available ? { queuedMessageIDs: live.queued.value } : {}),
                ...(live.status.available ? { status: live.status.value } : {}),
                ...(live.permissions.available ? { permissions: live.permissions.value } : {}),
                ...(live.questions.available ? { questions: live.questions.value } : {}),
              },
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(undefined),
            ),
          ),
        { concurrency: 2 },
      )
      return parseSnapshot(
        jsonValue({
          ...projected,
          runs: projected.runs.map((run) => {
            const live = hydrated.find((item) => item?.key === run.id)
            return live ? { ...run, ...live.value } : run
          }),
        }),
      )
    })

    /**
     * The snapshot a mutation answers with: the battle's controls, without the contestants' threads.
     * The app keeps the threads it shows (`mergeArenaAnswer`) and resubscribes after every action,
     * and that snapshot brings them; building them here as well read both whole forked chats, or
     * decoded both archives, a second time per click. `threads` is for an action whose change is in
     * a thread, a steer or a retry, which would otherwise show the old thread until then.
     */
    const respond = Effect.fn("Arena.respond")(function* (store: Store, chatID: string, threads = false) {
      const current = yield* promise(() => store.snapshot(chatID))
      return yield* hydrateRuns(projectCurrent(current), current, !threads)
    })

    const configuration = Effect.fn("Arena.configuration")(function* () {
      const value = yield* config.get()
      const whole = digest(value)
      const part = (key: string) => digest((value as Record<string, unknown>)[key] ?? null)
      return {
        modelPool: digest(sampleProfiles()),
        agent: part("agent"),
        plugins: part("plugin"),
        mcp: part("mcp"),
        skills: part("skills"),
        tools: part("tools"),
        system: digest({ instructions: (value as Record<string, unknown>).instructions, whole }),
      }
    })

    /**
     * The diff between a chat's own two anchors, remembered until one of them moves.
     *
     * Activity is polled every second while a battle runs, and this is a real git call, so it is
     * kept per chat and recomputed only when a result anchor moves. A failed read is remembered too:
     * the sidebar falls back to the checkout's number, and retrying it every poll would not help.
     */
    const chatDiffs = new Map<
      string,
      { span: string; value: { files: number; additions: number; deletions: number } | undefined }
    >()

    const chatDiff = Effect.fn("Arena.chatDiff")(function* (record: ArenaActivity.Record) {
      const span = record.contribution
      if (!span) return undefined
      const key = `${span.base}..${span.result}`
      const remembered = chatDiffs.get(record.chat._id)
      if (remembered?.span === key) return remembered.value
      const output = yield* git
        .run(["diff", "--numstat", "--no-ext-diff", "--no-renames", span.base, span.result], {
          cwd: record.chat.repository.root,
          maxOutputBytes: 2 * 1024 * 1024,
        })
        .pipe(
          Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
        )
      const value = output
        ? parseNumstat(output.text()).reduce(
            (total, item) => ({
              files: total.files + 1,
              additions: total.additions + item.additions,
              deletions: total.deletions + item.deletions,
            }),
            { files: 0, additions: 0, deletions: 0 },
          )
        : undefined
      chatDiffs.set(record.chat._id, { span: key, value })
      return value
    })

    const activity = Effect.fn("Arena.activity")(function* (sessionIDs: readonly string[]) {
      // Observing must not initialize chats or run recovery/application mutations.
      if (!enabled()) return []
      const store = yield* getStore
      const records = yield* promise(() => store.activity(sessionIDs))
      return yield* Effect.forEach(
        records,
        (record) =>
          Effect.gen(function* () {
            const inputRequests = new Map<string, string[]>()
            if (record.chat.status === "battle_active" && !record.turn?.resolution) {
              for (const run of record.runs) {
                // A side that is not ready yet has asked nothing, and reading it would start its folder's
                // services (see `projectSnapshot`).
                if (run.runState !== "pending" || !run.readyAt) continue
                const sessionIDs = new Set([run.rootSessionID, ...run.descendantSessionIDs])
                const waiting = yield* inDirectory(
                  run.worktree,
                  Effect.all({
                    permissions: permissions.list(),
                    questions: questions.list(),
                  }),
                )
                const requests = [...waiting.permissions, ...waiting.questions].filter((request) =>
                  sessionIDs.has(request.sessionID),
                )
                if (requests.length > 0)
                  inputRequests.set(
                    run._id,
                    requests.map((request) => request.id),
                  )
              }
            }
            return ArenaActivity.project(record, inputRequests, yield* chatDiff(record))
          }),
        { concurrency: 4 },
      )
    })

    const snapshot = Effect.fn("Arena.snapshot")(function* (id: string, afterSequence = -1) {
      const store = yield* available()
      const chat = yield* promise(() => store.chat(id))
      if (chat) yield* recoverInterruptedSingleAgentRating(store, chat.canonicalSessionID)
      yield* reconcileRewoundTurns(store, id)
      const current = yield* promise(() => store.snapshot(id))
      return yield* projectSnapshot(current, afterSequence)
    })

    const turnSnapshot = Effect.fn("Arena.turnSnapshot")(function* (id: string, afterSequence = -1) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (turn) {
        const chat = yield* promise(() => store.chat(turn.chatID))
        if (chat) yield* recoverInterruptedSingleAgentRating(store, chat.canonicalSessionID)
        yield* reconcileRewoundTurns(store, turn.chatID)
      }
      const current = yield* promise(() => store.snapshotTurn(id))
      return yield* projectSnapshot(current, afterSequence)
    })

    const runPart = Effect.fn("Arena.runPart")(function* (
      runID: string,
      partID: string,
      location?: { readonly sessionID?: string; readonly messageID?: string },
    ) {
      const store = yield* available()
      const run = yield* promise(() => store.run(runID))
      if (!run) return yield* Effect.fail(new Error(`Arena run not found: ${runID}`))
      if (run.archiveComplete) {
        const part = yield* promise(() => archivedPart(store, run, partID))
        if (part === undefined) return { part: null }
        // An archive names its images by their content; the whole part carries the image itself.
        const whole = yield* promise(() => ArenaTranscriptArtifact.withImages(store, run._id, part))
        return { part: jsonValue(whole) }
      }
      // A live part is one row when the window names its message. Reading the run instead loads the
      // whole forked chat, every earlier image inline, once for each photo a pane shows.
      const sessionID = location?.sessionID
      if (
        sessionID &&
        location.messageID &&
        (sessionID === run.rootSessionID || run.descendantSessionIDs.includes(sessionID))
      ) {
        const part = yield* inDirectory(
          run.worktree,
          sessions.getPart({
            sessionID: SessionID.make(sessionID),
            messageID: MessageID.make(location.messageID),
            partID: PartID.make(partID),
          }),
        )
        if (part) return { part: jsonValue(ArenaTranscript.windowPart(part)) }
      }
      const transcript: unknown[] = yield* inDirectory(
        run.worktree,
        Effect.forEach(
          [run.rootSessionID, ...run.descendantSessionIDs],
          (id) => sessions.messages({ sessionID: SessionID.make(id) }),
          { concurrency: 4 },
        ),
      ).pipe(
        Effect.map((transcripts) => transcripts.flat()),
        Effect.mapError(error),
      )
      return { part: jsonValue(ArenaTranscript.wholePart(transcript, partID)) }
    })

    // The commits a battle's review compares, and the checkout holding them.
    const comparedCommits = Effect.fn("Arena.comparedCommits")(function* (id: string) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const a = runs.find((run) => run.side === "a")
      const b = runs.find((run) => run.side === "b")
      const stopped =
        turn.state === "stopping" ||
        turn.state === "awaiting_stop_resolution" ||
        turn.state === "discarding" ||
        turn.state === "discarded" ||
        turn.resolution?.kind === "stopped"
      // A side working again after a reply keeps its last result's commit until it finishes, so
      // only a settled side's result counts while the battle runs.
      const result = (run: RunDocument | undefined) =>
        run?.finalCommit && run.runState !== "pending" ? run.finalCommit : undefined
      const partial = turn.state === "running" && Boolean(result(a) || result(b))
      if (!(result(a) && result(b)) && !stopped && !partial) {
        return yield* Effect.fail(new Error("Arena comparison is not finalized"))
      }
      // A stopped battle deliberately permits partial and failed contestants, and a running one
      // has a result to review as soon as one side finishes. Keep the diff inspectable by
      // representing a side without a result as the frozen base revision; the public run still
      // reports that the side has no result.
      const aCommit = (stopped ? a?.finalCommit : result(a)) ?? turn.frozenBaseSHA
      const bCommit = (stopped ? b?.finalCommit : result(b)) ?? turn.frozenBaseSHA
      return {
        turn,
        a,
        b,
        input: {
          canonical: chat.repository.root,
          baseCommit: turn.frozenBaseSHA,
          aCommit,
          bCommit,
          ...(a?.changesFrom && aCommit === a.finalCommit ? { aFrom: a.changesFrom } : {}),
          ...(b?.changesFrom && bCommit === b.finalCommit ? { bFrom: b.changesFrom } : {}),
        },
      }
    })

    const comparisonDiff = Effect.fn("Arena.comparisonDiff")(function* (id: string) {
      const { turn, a, b, input } = yield* comparedCommits(id)
      const listed = yield* withGit(comparisonFiles(input)).pipe(Effect.mapError(error))
      return Schema.decodeUnknownSync(ArenaSchema.ComparisonDiff)({
        turnID: turn._id,
        baseCommit: turn.frozenBaseSHA,
        a: {
          commit: input.aCommit,
          tree: listed.aTree,
          ...(input.aCommit === a?.finalCommit && a.permanentRef ? { ref: a.permanentRef } : {}),
        },
        b: {
          commit: input.bCommit,
          tree: listed.bTree,
          ...(input.bCommit === b?.finalCommit && b.permanentRef ? { ref: b.permanentRef } : {}),
        },
        treesEqual: listed.aTree === listed.bTree,
        files: listed.files,
      })
    })

    const comparisonFileDiff = Effect.fn("Arena.comparisonFileDiff")(function* (id: string, file: string) {
      const { turn, input } = yield* comparedCommits(id)
      const contents = yield* withGit(readComparisonFile({ ...input, file })).pipe(Effect.mapError(error))
      return Schema.decodeUnknownSync(ArenaSchema.ComparisonFileDiff)({ turnID: turn._id, ...contents })
    })

    const inspect = Effect.fn("Arena.inspect")(function* (requestedChatID: string, id: string, side: Side) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn || turn.chatID !== requestedChatID) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const run = runs.find((item) => item.side === side)
      if (!run) return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} is not ready`))

      let status = ""
      let patch = ""
      let patchTruncated = false
      const maxSummaryBytes = 2 * 1024 * 1024
      const maxSummaryEntries = 5_000
      const maxPatchBytes = 5 * 1024 * 1024
      let files: ReadonlyArray<{
        path: string
        status?: string
        additions?: number
        deletions?: number
        binary?: boolean
      }> = []
      if (run.finalCommit) {
        const from = run.changesFrom ?? turn.frozenBaseSHA
        const [statusResult, patchResult, statsResult] = yield* Effect.all([
          git.run(["show", "--no-patch", "--format=%h %s", run.finalCommit], {
            cwd: chat.repository.root,
            maxOutputBytes: 64 * 1024,
          }),
          git.run(["diff", "--patch", "--no-ext-diff", "--no-renames", from, run.finalCommit, "--", "."], {
            cwd: chat.repository.root,
            maxOutputBytes: 5 * 1024 * 1024,
          }),
          git.run(["diff", "--numstat", "--no-ext-diff", "--no-renames", from, run.finalCommit, "--", "."], {
            cwd: chat.repository.root,
            maxOutputBytes: maxSummaryBytes,
          }),
        ])
        status = statusResult.text().trim()
        patch = patchResult.text()
        const parsed = parseNumstat(statsResult.text())
        patchTruncated = patchResult.truncated || statsResult.truncated || parsed.length > maxSummaryEntries
        files = parsed.slice(0, maxSummaryEntries)
      } else {
        const [statusResult, statsResult, trackedPatch] = yield* Effect.all([
          git.run(["status", "--porcelain=v1", "--untracked-files=all", "--no-renames", "-z", "--", "."], {
            cwd: run.worktree,
            maxOutputBytes: maxSummaryBytes,
          }),
          git.run(["diff", "--numstat", "--no-ext-diff", "--no-renames", turn.frozenBaseSHA, "--", "."], {
            cwd: run.worktree,
            maxOutputBytes: maxSummaryBytes,
          }),
          git.patchAll(run.worktree, turn.frozenBaseSHA, { maxOutputBytes: 5 * 1024 * 1024 }),
        ])
        const parsedItems = parseStatus(statusResult.text())
        const items = parsedItems.slice(0, maxSummaryEntries)
        const trackedStats = parseNumstat(statsResult.text()).slice(0, maxSummaryEntries)
        status = items.map((item) => `${item.code} ${item.file}`).join("\n")
        const stats = new Map(trackedStats.map((item) => [item.path, item]))
        const chunks = [trackedPatch.text]
        let patchBytes = Buffer.byteLength(trackedPatch.text)
        patchTruncated =
          trackedPatch.truncated ||
          statusResult.truncated ||
          statsResult.truncated ||
          parsedItems.length > maxSummaryEntries
        const untrackedItems = items.filter((item) => item.code === "??")
        for (const [index, item] of untrackedItems.entries()) {
          const remaining = maxPatchBytes - patchBytes
          if (index >= 100 || remaining <= 0) {
            patchTruncated = true
            break
          }
          const [stat, untracked] = yield* Effect.all([
            git.statUntracked(run.worktree, item.file),
            git.patchUntracked(run.worktree, item.file, {
              maxOutputBytes: Math.min(256 * 1024, remaining),
            }),
          ])
          if (stat) {
            stats.set(item.file, {
              path: stat.file,
              additions: stat.additions,
              deletions: stat.deletions,
              binary: false,
            })
          }
          if (untracked.text) {
            chunks.push(untracked.text)
            patchBytes += Buffer.byteLength(untracked.text)
          }
          patchTruncated ||= untracked.truncated
        }
        patch = chunks.filter(Boolean).join("\n")
        files = items.map((item) => ({
          path: item.file,
          status: item.status,
          additions: stats.get(item.file)?.additions,
          deletions: stats.get(item.file)?.deletions,
        }))
      }
      const projected = projectCurrent(yield* promise(() => store.snapshotTurn(turn._id)))
      return parseSnapshot(
        jsonValue({
          ...projected,
          runs: projected.runs.map((item) =>
            item.id === run._id
              ? {
                  ...item,
                  inspection: {
                    status,
                    patch,
                    patchTruncated,
                    finalRef: run.permanentRef,
                    finalCommit: run.finalCommit,
                    files,
                    commands: run.testCommands.slice(0, 500).map((command) => ({ command: command.slice(0, 4_096) })),
                    commandsTruncated:
                      run.testCommands.length > 500 || run.testCommands.some((command) => command.length > 4_096),
                  },
                }
              : item,
          ),
        }),
      )
    })

    const inspectionTarget = Effect.fn("Arena.inspectionTarget")(function* (
      requestedChatID: string,
      id: string,
      side: Side,
    ) {
      if (side !== "a" && side !== "b") return yield* Effect.fail(new Error("Arena side must be A or B"))
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn || turn.chatID !== requestedChatID) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      const chat = yield* promise(() => store.chat(requestedChatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${requestedChatID}`))
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const run = runs.find((item) => item.side === side)
      if (!run) return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} is not ready`))
      if (run.finalCommit && (!run.finalTree || !run.permanentRef)) {
        return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} has incomplete retained Git evidence`))
      }
      if (!run.finalCommit && run.worktreeRemovedAt) {
        return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} has no retained result`))
      }
      return {
        chat,
        run,
        finalized:
          run.finalCommit && run.finalTree && run.permanentRef
            ? { commit: run.finalCommit, tree: run.finalTree, ref: run.permanentRef }
            : undefined,
      }
    })

    const inspectTree = Effect.fn("Arena.inspectTree")(function* (chatID: string, turnID: string, side: Side) {
      const target = yield* inspectionTarget(chatID, turnID, side)
      const tree = target.finalized
        ? yield* withGit(
            finalizedTree({
              repository: target.chat.repository.root,
              ...target.finalized,
            }),
          ).pipe(Effect.mapError(error))
        : yield* promise(() => liveTree(target.run.worktree))
      return Schema.decodeUnknownSync(ArenaSchema.InspectTree)({ chatID, turnID, side, ...tree })
    })

    const inspectFile = Effect.fn("Arena.inspectFile")(function* (
      chatID: string,
      turnID: string,
      side: Side,
      path: string,
    ) {
      const target = yield* inspectionTarget(chatID, turnID, side)
      const file = target.finalized
        ? yield* withGit(
            finalizedFile({
              repository: target.chat.repository.root,
              ...target.finalized,
              path,
            }),
          ).pipe(Effect.mapError(error))
        : yield* promise(() => liveFile(target.run.worktree, path))
      return Schema.decodeUnknownSync(ArenaSchema.InspectFile)({ chatID, turnID, side, ...file })
    })

    const runForReply = Effect.fn("Arena.runForReply")(function* (store: Store, runID: string) {
      const run = yield* promise(() => store.run(runID))
      if (!run) return yield* Effect.fail(new Error(`Arena run not found: ${runID}`))
      return run
    })

    // Controls only, like `respond`: the answer clears the card, and the resubscribe brings the threads.
    const replySnapshot = Effect.fn("Arena.replySnapshot")(function* (store: Store, turnID: string) {
      return yield* projectSnapshot(yield* promise(() => store.snapshotTurn(turnID)), -1, { controlsOnly: true })
    })

    const replyPermission = Effect.fn("Arena.replyPermission")(function* (
      runID: string,
      requestID: string,
      response: PermissionV1.Reply,
    ) {
      const store = yield* available()
      const run = yield* runForReply(store, runID)
      const reply = permissions.reply({ requestID: PermissionV1.ID.make(requestID), reply: response })
      yield* inDirectory(
        run.worktree,
        response === "reject" ? promptDeclines.reply(run, reply) : Effect.asVoid(reply),
      ).pipe(Effect.mapError(error))
      yield* promise(() =>
        store.writeRun(
          { _id: runID },
          {
            $push: { permissionOutcomes: { requestID, response, at: new Date() } },
            $set: { updatedAt: new Date() },
          },
        ),
      )
      return yield* replySnapshot(store, run.turnID)
    })

    const setAutoAccept = Effect.fn("Arena.setAutoAccept")(function* (sessionID: string, enabled: boolean) {
      const store = yield* available()
      const chat = yield* promise(() => store.chat(chatID(sessionID)))
      const turnID = chat?.activeTurnID
      if (!turnID) return
      yield* promise(() => store.updateTurn(turnID, { autoAccept: enabled }))
      const runs = yield* promise(() => store.runsForTurn(turnID))
      yield* Effect.forEach(
        runs,
        (run) =>
          Effect.gen(function* () {
            yield* promise(() => store.updateRun(run._id, { autoAccept: enabled }))
            yield* inDirectory(run.worktree, permissions.setAutoAccept(run.rootSessionID, enabled))
          }),
        { concurrency: 2, discard: true },
      )
    })

    const replyQuestion = Effect.fn("Arena.replyQuestion")(function* (
      runID: string,
      requestID: string,
      answers: ReadonlyArray<ReadonlyArray<string>>,
    ) {
      const store = yield* available()
      const run = yield* runForReply(store, runID)
      yield* inDirectory(run.worktree, questions.reply({ requestID: QuestionID.make(requestID), answers })).pipe(
        Effect.mapError(error),
      )
      yield* promise(() =>
        store.writeRun(
          { _id: runID },
          {
            $push: { questionOutcomes: { requestID, answers, at: new Date() } },
            $set: { updatedAt: new Date() },
          },
        ),
      )
      return yield* replySnapshot(store, run.turnID)
    })

    const rejectQuestion = Effect.fn("Arena.rejectQuestion")(function* (runID: string, requestID: string) {
      const store = yield* available()
      const run = yield* runForReply(store, runID)
      yield* inDirectory(run.worktree, promptDeclines.reply(run, questions.reject(QuestionID.make(requestID)))).pipe(
        Effect.mapError(error),
      )
      yield* promise(() =>
        store.writeRun(
          { _id: runID },
          {
            $push: { questionOutcomes: { requestID, rejected: true, at: new Date() } },
            $set: { updatedAt: new Date() },
          },
        ),
      )
      return yield* replySnapshot(store, run.turnID)
    })

    const chatCreationLock = (sessionID: string) => {
      const existing = chatCreationLocks.get(sessionID)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      chatCreationLocks.set(sessionID, created)
      return created
    }

    const ensureSingleAgentRating = Effect.fn("Arena.ensureSingleAgentRating")(function* (
      rawSessionID: string,
      messageID: MessageID,
      modelSize: SingleAgentModelSize,
      clientMessageID?: string,
    ) {
      const store = yield* available()
      const existing = yield* promise(() => store.singleAgentRating(rawSessionID, messageID))
      if (existing) {
        registry.replaceSingle(rawSessionID, {
          runID: existing._id,
          rootSessionID: rawSessionID,
          scopeID: existing._id,
          reasoningFromMessageID: existing.messageID,
          assignmentID: existing.assignment.assignmentID,
          ...(existing.modelSize ? { modelSize: existing.modelSize } : { modelSize: "frontier" as const }),
          telemetry: false,
        })
        return existing
      }
      const owner = yield* promise(() => store.chatForSession(rawSessionID))
      const now = new Date()
      const id = `single-agent|${rawSessionID.length}:${rawSessionID}|${messageID.length}:${messageID}`
      const selected = yield* promise(() => createSingleAssignment(id, modelSize))
      const rating = (yield* promise(() =>
        store.claimSingleAgentRating({
          _id: id,
          ...(owner?.userId ? { userId: owner.userId } : {}),
          sessionID: rawSessionID,
          messageID,
          ...(clientMessageID ? { clientMessageID } : {}),
          modelSize,
          assignment: assignment(selected, modelSize),
          createdAt: now,
          updatedAt: now,
        }),
      )).value
      registry.replaceSingle(rawSessionID, {
        runID: rating._id,
        rootSessionID: rawSessionID,
        scopeID: rating._id,
        reasoningFromMessageID: rating.messageID,
        assignmentID: rating.assignment.assignmentID,
        ...(rating.modelSize ? { modelSize: rating.modelSize } : { modelSize: "frontier" as const }),
        telemetry: false,
      })
      return rating
    })

    const recoverInterruptedSingleAgentRating = Effect.fn("Arena.recoverInterruptedSingleAgentRating")(function* (
      store: Store,
      sessionID: string,
    ) {
      const pending = yield* promise(() => store.pendingSingleAgentRating(sessionID))
      if (!pending || activeNormalTurns.active(sessionID)) return pending
      const transcript = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const response = singleAgentResponse(transcript, pending.messageID)
      if (response === "failed") {
        // Older engines also completed ratings for failed responses. Recheck them before gating.
        yield* promise(() => store.abandonSingleAgentRating({ sessionID, messageID: pending.messageID }))
      } else if (!pending.completedAt) {
        yield* promise(() =>
          store.completeSingleAgentRating({ sessionID, messageID: pending.messageID, stopped: response === "stopped" }),
        )
      }
      return yield* promise(() => store.pendingSingleAgentRating(sessionID))
    })

    const turnStartLock = (chatID: string) => {
      const existing = turnStartLocks.get(chatID)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      turnStartLocks.set(chatID, created)
      return created
    }

    const reconcileRewoundTurns = (store: Store, chatID: string) =>
      turnStartLock(chatID)
        .withPermits(1)(
          Effect.gen(function* () {
            const chat = yield* promise(() => store.chat(chatID))
            // A graft can temporarily remove its prompt before copying it again. The start lock
            // keeps a new battle out; an already active turn owns reconciliation until it settles.
            if (!chat || chat.activeTurnID || chat.status === "battle_active") return
            yield* withRepositoryMutation(
              chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
              Effect.gen(function* () {
                const messages = yield* sessions.canonicalMessages(SessionID.make(chat.canonicalSessionID))
                const removed = yield* promise(() =>
                  store.markRewoundTurns(chatID, new Set(messages.map((message) => String(message.id)))),
                )
                if (removed.length > 0) yield* Effect.logInfo("Arena rewind removed battle turns", { chatID, removed })
              }),
            )
          }),
        )
        .pipe(Effect.catchCause((cause) => Effect.logError("Arena rewind reconciliation failed", { chatID, cause })))

    const blockCanonicalCheckout = Effect.fn("Arena.blockCanonicalCheckout")(function* (
      store: Store,
      chat: ChatDocument,
      detail: string,
    ) {
      const damaged = ArenaGitCorruption.isCorruption(detail)
      const blockedReason = damaged
        ? ArenaGitCorruption.checkoutMessage
        : ArenaGitCorruption.accessFailed(detail)
          ? ArenaGitCorruption.checkFailedMessage
          : canonicalUnavailableReason
      if (damaged) gitCorruption.remember(objectStoreKey(chat), detail)
      if (chat.status === "blocked" && chat.blockedReason === blockedReason) return chat
      yield* Effect.logWarning("Arena could not inspect the trunk worktree", {
        chatID: chat._id,
        detail,
      })
      const updated = yield* promise(() =>
        store.updateChatReturning(
          {
            _id: chat._id,
            status: { $in: ["ready", "blocked"] },
            activeTurnID: { $exists: false },
            checkoutEvicted: { $ne: true },
          },
          {
            $set: {
              status: "blocked",
              blockedReason,
              updatedAt: new Date(),
            },
          },
        ),
      )
      return updated ?? chat
    })

    // Records what the last inspection saw of the trunk on a chat that stays ready: its
    // unresolved merge conflicts, and the branch when `rename` says the developer renamed the
    // trunk or cut a new one at the same commit. Guarded like the other ready-chat updates so it
    // never fights an active turn.
    const recordTrunkState = Effect.fn("Arena.recordTrunkState")(function* (
      store: Store,
      chatID: string,
      trunk: {
        readonly conflicts: readonly string[]
        readonly rename?: { readonly branch?: string; readonly detached: boolean }
      },
    ) {
      const { conflicts, rename } = trunk
      const clearConflicts = conflicts.length === 0
      const clearBranch = rename !== undefined && rename.branch === undefined
      // Through the Store, not the collection: a raw write notifies no one, and a subscribed app
      // would keep rendering the branch and the conflicts the last frame carried.
      return yield* promise(() =>
        store.updateChatReturning(
          {
            _id: chatID,
            status: "ready",
            activeTurnID: { $exists: false },
          },
          {
            $set: {
              ...(conflicts.length > 0 ? { trunkConflicts: conflicts } : {}),
              ...(rename ? { "canonicalCheckout.detached": rename.detached } : {}),
              ...(rename?.branch
                ? {
                    arenaBranch: rename.branch,
                    "repository.branch": rename.branch,
                    "canonicalCheckout.branch": rename.branch,
                  }
                : {}),
              updatedAt: new Date(),
            },
            ...(clearConflicts || clearBranch
              ? {
                  $unset: {
                    ...(clearConflicts ? { trunkConflicts: "" } : {}),
                    ...(clearBranch
                      ? { arenaBranch: "", "repository.branch": "", "canonicalCheckout.branch": "" }
                      : {}),
                  },
                }
              : {}),
          },
        ),
      )
    })

    const reconcileCanonicalAvailability = Effect.fn("Arena.reconcileCanonicalAvailability")(function* (
      store: Store,
      chat: ChatDocument,
      options?: {
        /**
         * Record the branch git answers with even if the head moved too. Unarchive passes it: Restore
         * can bring the worktree back detached, or on a branch that moved meanwhile, and a header
         * still naming the old branch would have the developer commit on the wrong belief.
         */
        readonly recordBranch?: boolean
      },
    ) {
      if (chat.checkoutEvicted || (chat.status !== "ready" && chat.status !== "blocked")) return chat
      if (yield* promise(() => store.checkoutEviction(chat.canonicalCheckout?.root ?? chat.repository.root)))
        return chat
      const inspection = yield* Effect.exit(
        Effect.gen(function* () {
          const state = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
          if (state.root !== chat.repository.root) {
            return yield* Effect.fail(new Error("Canonical checkout root changed outside Arena"))
          }
          const commonGitDir = yield* withGit(repositoryKey(state.root)).pipe(Effect.mapError(error))
          const recordedGitDir = chat.canonicalCheckout?.commonGitDir
          if (recordedGitDir && commonGitDir !== recordedGitDir) {
            return yield* Effect.fail(new Error("Canonical checkout repository identity changed outside Arena"))
          }
          const hasInitialCommit = yield* withGit(
            containsCommit({ repository: state.root, commit: chat.initialCanonicalSHA }),
          ).pipe(Effect.mapError(error))
          if (!hasInitialCommit) {
            return yield* Effect.fail(new Error("Canonical checkout no longer belongs to the recorded repository"))
          }
          return { state, commonGitDir }
        }).pipe(gitDeadline("inspecting the canonical checkout")),
      )
      if (Exit.isFailure(inspection)) {
        const detail = Cause.pretty(inspection.cause)
        // Git was busy, not missing — a lock or a hung subprocess. Skip this pass and let the
        // next poll read it, rather than blocking a checkout that may be fine.
        if (isGitLockContention(detail) || Cause.squash(inspection.cause) instanceof GitDeadlineError) {
          yield* Effect.logDebug("Arena skipped a canonical inspection while git was locked", {
            chatID: chat._id,
          })
          return chat
        }
        // Without a git that runs, the checkout was never read: the trunk may be fine. The chat is
        // left as it is, so a send reaches the battle's git check and says what to install. That
        // check runs here outside the trunk, which may really be gone.
        if (
          Exit.isFailure(yield* Effect.exit(withGit(requireBattleGit(process.cwd())).pipe(gitDeadline("probing git"))))
        ) {
          yield* Effect.logWarning("Arena skipped a canonical inspection because git does not run", {
            chatID: chat._id,
          })
          return chat
        }
        return yield* blockCanonicalCheckout(store, chat, detail)
      }
      const { state, commonGitDir } = inspection.value
      if (chat.status !== "blocked") {
        // A ready chat still records the trunk's unresolved merge conflicts so the battle guard
        // and the app read the same list the last inspection saw.
        //
        // It records the branch on the same pass. Between turns the developer can rename the
        // trunk or cut a new branch at the same commit, and the next turn hosts contestants on
        // whatever name git answers with — so a chat that kept the name it was attached with
        // would show one branch and battle on another. Only the name moves here: a head that
        // moved is a different checkout than the chat's history was built on, and completeTurn
        // and the blocked-restore path below own that transition.
        const renamed =
          (options?.recordBranch || state.head === chat.canonicalCheckout?.head) &&
          state.branch !== chat.canonicalCheckout?.branch
        if (!renamed && sameConflicts(chat.trunkConflicts ?? [], state.conflicts)) return chat
        const refreshed = yield* recordTrunkState(store, chat._id, {
          conflicts: state.conflicts,
          ...(renamed ? { rename: { branch: state.branch, detached: state.detached } } : {}),
        })
        // The write is guarded, so a miss means the chat moved on. Report the inspected list
        // anyway: startTurnUnlocked reads it straight from here and must not see a stale one.
        return refreshed ?? { ...chat, trunkConflicts: state.conflicts }
      }

      const restored = yield* promise(() =>
        store.updateChatReturning(
          {
            _id: chat._id,
            status: "blocked",
            activeTurnID: { $exists: false },
          },
          {
            $set: {
              status: "ready",
              currentCanonicalSHA: state.head,
              "canonicalCheckout.root": state.root,
              "canonicalCheckout.commonGitDir": commonGitDir,
              "canonicalCheckout.head": state.head,
              ...(state.indexTree ? { "canonicalCheckout.indexTree": state.indexTree } : {}),
              "canonicalCheckout.detached": state.detached,
              ...(state.conflicts.length > 0 ? { trunkConflicts: state.conflicts } : {}),
              ...(state.branch
                ? {
                    arenaBranch: state.branch,
                    "repository.branch": state.branch,
                    "canonicalCheckout.branch": state.branch,
                  }
                : {}),
              updatedAt: new Date(),
            },
            $unset: {
              blockedReason: "",
              ...(state.conflicts.length > 0 ? {} : { trunkConflicts: "" }),
              ...(state.branch
                ? {}
                : {
                    arenaBranch: "",
                    "repository.branch": "",
                    "canonicalCheckout.branch": "",
                  }),
            },
          },
        ),
      )
      return restored ?? (yield* promise(() => store.chat(chat._id))) ?? chat
    })

    /**
     * Ownership is claimed once and never transferred: a chat written before
     * accounts existed takes the owner of whoever resolves it next, and after
     * that the field is immutable.
     */
    const claimOwnership = Effect.fn("Arena.claimOwnership")(function* (
      store: Store,
      chat: ChatDocument,
      sessionID: string,
      userId?: string,
    ) {
      if (!userId || chat.userId) return
      yield* promise(() =>
        store.chats.updateOne(
          { _id: chat._id, userId: { $exists: false } },
          { $set: { userId, updatedAt: new Date() } },
        ),
      )
      // Ratings are keyed by the session the caller named, which is not always
      // the chat's current canonical one after a battle promoted a winner.
      const sessions = new Set([sessionID, chat.canonicalSessionID])
      for (const session of sessions) yield* promise(() => store.adoptSessionRatings(session, userId))
    })

    /**
     * Finish a promotion the moment its conflicts are gone.
     *
     * The voter already chose this winner and asked for it to be applied; the conflict only
     * interrupted that. So there is no button to press afterwards — resolving the files *is* the
     * instruction, and staging them is the deliberate act that says "done". This is not the
     * "nothing drains on its own" rule in reverse: that rule stops Arena *starting* work nobody
     * asked for, and this finishes work already asked for.
     *
     * Runs on the snapshot read the app already polls at 750ms while a battle is active, because
     * a resolution in a terminal emits no event. Forked: a read must not wait on a promotion.
     * Concurrent polls are harmless -- `retryResolution` claims the state transition, so the
     * second caller finds it already claimed and does nothing.
     */
    const resumeResolvedPromotion = Effect.fn("Arena.resumeResolvedPromotion")(function* (
      store: Store,
      chat: ChatDocument,
    ) {
      const turn = yield* parkedPromotionTurn(store, chat)
      // A divergence parks on a question. Its checkout is clean by definition, so resuming on
      // "no unmerged paths" would apply the winner without the answer the callout is asking for.
      if (turn?.gitApplication?.state !== "conflicted") return
      // The agent asked to resolve is still working; a file part way through an edit is not an
      // answer, so the resume waits for the turn to end before reading the markers at all.
      if (activeNormalTurns.active(chat.canonicalSessionID)) return
      const unresolved = yield* withGit(
        unresolvedConflictPaths({
          canonical: chat.repository.root,
          paths: turn.gitApplication.conflicts ?? [],
        }),
      ).pipe(Effect.mapError(error))
      if (unresolved.length > 0) return
      yield* retryResolution(turn._id).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Arena could not resume a resolved promotion", { turnID: turn._id, cause }),
        ),
        Effect.forkIn(scope),
      )
    })

    const ensureChat = Effect.fn("Arena.ensureChat")((rawSessionID: string, rawUserID?: string) =>
      chatCreationLock(rawSessionID).withPermits(1)(
        Effect.gen(function* () {
          const store = yield* available()
          const userId = accountID(rawUserID)
          const existing = yield* promise(() => store.chatForSession(rawSessionID))
          if (existing) {
            yield* claimOwnership(store, existing, rawSessionID, userId)
            // An evicted checkout has no worktree to inspect or resume; restore brings it back.
            if (!existing.checkoutEvicted) {
              yield* reconcileCanonicalAvailability(store, existing)
              yield* resumeResolvedPromotion(store, existing)
            }
            yield* reconcileRewoundTurns(store, existing._id)
            const current = yield* promise(() => store.snapshot(existing._id))
            yield* warmInitialPair(store, current.chat)
            // Its callers, a send above all, read the chat and its battles; the stream brings the threads.
            return yield* projectSnapshot(current, -1, { controlsOnly: true })
          }

          const sessionID = SessionID.make(rawSessionID)
          const info = yield* sessions.get(sessionID).pipe(Effect.mapError(error))
          const id = chatID(sessionID)
          const state = yield* withGit(inspectCanonical(info.directory)).pipe(Effect.mapError(error))
          const commonGitDir = yield* withGit(repositoryKey(state.root)).pipe(Effect.mapError(error))
          if (yield* promise(() => store.checkoutEviction(state.root))) {
            return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
          }
          const messages = yield* sessions.messages({ sessionID }).pipe(Effect.mapError(error))
          const now = new Date()
          const chatConfiguration = yield* configuration()
          const build = yield* promise(() => resolveBuildMetadata())
          yield* withRepositoryMutation(
            commonGitDir,
            promise(() =>
              store.createChat({
                _id: id,
                ...(userId ? { userId } : {}),
                source: {
                  root: state.root,
                  ...(state.branch ? { branch: state.branch } : {}),
                },
                repository: {
                  projectID: info.projectID,
                  root: state.root,
                  ...(state.branch ? { branch: state.branch } : {}),
                },
                ...(state.branch ? { arenaBranch: state.branch } : {}),
                canonicalCheckout: {
                  root: state.root,
                  commonGitDir,
                  ...(state.branch ? { branch: state.branch } : {}),
                  detached: !state.branch,
                  head: state.head,
                  ...(state.indexTree ? { indexTree: state.indexTree } : {}),
                  transcriptHash: digest(messages),
                },
                initialCanonicalSHA: state.head,
                currentCanonicalSHA: state.head,
                canonicalSessionID: sessionID,
                canonicalTranscriptVersion: 1,
                canonicalTranscriptHash: digest(messages),
                turnCount: 0,
                status: "ready",
                ...(state.conflicts.length > 0 ? { trunkConflicts: state.conflicts } : {}),
                ...build,
                configuration: chatConfiguration,
                utilityPromptVersion: "arena-comparison-v1",
                createdAt: now,
                updatedAt: now,
              }),
            ),
          )
          if (userId) yield* promise(() => store.adoptSessionRatings(sessionID, userId))
          const current = yield* promise(() => store.snapshot(id))
          yield* warmInitialPair(store, current.chat)
          return yield* projectSnapshot(current, -1)
        }),
      ),
    )

    /** Where a chat keeps its contestant worktrees and their hosts: every generation's pair and the spare. */
    const slotPool = (chat: Pick<SlotOwner, "_id" | "repository">) =>
      join(isolatedRoot(chat.repository.root), chatSlug(chat._id))
    const slotKey = (directory: string) => resolvePath(directory)
    /** One answer for every spelling of a directory, so an owned worktree is never taken for a free one. */
    const directoryIdentity = (directory: string) => {
      try {
        return realpathSync.native(directory)
      } catch {
        return resolvePath(directory)
      }
    }
    const canonicalCommonDir = Effect.fnUntraced(function* (chat: SlotOwner) {
      if (chat.canonicalCheckout?.commonGitDir) return chat.canonicalCheckout.commonGitDir
      const located = yield* git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: chat.repository.root,
      })
      return located.exitCode === 0 ? located.text().trim() : join(chat.repository.root, ".git")
    })

    /**
     * The last process able to write into a worktree is gone; its watch can be settled from here.
     * An earlier stamp stands: whatever starts writing again (`prepareContestant`) clears it, so a
     * stamp still present means nothing has written since.
     */
    const markSlotStopped = (directory: string, at = Date.now()) => {
      const key = slotKey(directory)
      const state = slotStates.get(key)
      if (state?.stoppedAt !== undefined) return
      slotStates.set(key, { ...(state ?? { ignored: new Map(), marks: new Map() }), stoppedAt: at })
    }

    /** Stop following a worktree and forget what this process knew of it: it is leaving. */
    const forgetSlot = Effect.fnUntraced(function* (directory: string) {
      yield* stopPreparation(directory)
      yield* promise(() => slotWatch.stop(directory)).pipe(Effect.ignore)
      slotStates.delete(slotKey(directory))
    })

    /** Put a worktree nothing vouches for in the trash with its host, without asking git about either. */
    const retireSlot = Effect.fnUntraced(function* (chat: SlotOwner, directory: string) {
      yield* forgetSlot(directory)
      yield* releaseSlot(directory)
      yield* inDirectory(chat.repository.root, worktrees.retire(directory)).pipe(
        Effect.mapError(error),
        Effect.catch(explainBusySlot(directory)),
      )
    })

    /**
     * Stop what runs in a slot about to be cleared: Windows cannot remove a directory a live process
     * works in. Its MCP servers go first, then anything a contestant left running there
     * (`stopSlotLeftovers`). Best effort, so a failed stop never keeps the clear from running.
     */
    const releaseSlot = Effect.fnUntraced(function* (directory: string) {
      yield* instances
        .disposeDirectory(directory)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not close a retired worktree's services", { directory, cause }),
          ),
        )
      const stopped = yield* Effect.tryPromise(() => stopSlotLeftovers(directory)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not stop what was left running in a worktree", { directory, cause }).pipe(
            Effect.as([] as string[]),
          ),
        ),
      )
      if (stopped.length > 0) {
        yield* Effect.logInfo("Arena stopped processes left running in a worktree", {
          directory,
          processes: stopped.join(", "),
        })
      }
    })

    /**
     * A slot that could not be cleared because it was busy fails naming the programs working in it,
     * if any. Any other failure stands as it is.
     */
    const explainBusySlot = (directory: string) => (failure: Error) =>
      heldFolderFailure(failure)
        ? Effect.promise(() => slotHolderNames(directory)).pipe(
            Effect.flatMap((holders) => Effect.fail(busySlotError(failure, holders))),
          )
        : Effect.fail(failure)

    /**
     * Empty the trash a chat's worktrees, their hosts and discarded ignored roots are moved into.
     * Only after the adopts that could still be moving an index out of it, and only when it is a
     * directory of its own: from inside a contestant worktree it is `../.trash`, and a sweep
     * through a symlink left there would delete whatever the link points at.
     */
    const sweepSlotTrash = Effect.fnUntraced(function* (chat: ChatDocument, options?: SlotTrashOptions) {
      for (const root of [slotPool(chat), isolatedRoot(chat.repository.root)]) {
        const trash = yield* Effect.promise(() => lstat(join(root, TRASH_DIRNAME)).catch(() => undefined))
        if (trash?.isDirectory()) yield* options?.wait ? worktrees.drainTrash(root) : worktrees.sweepTrash(root)
      }
    })

    /**
     * Take everything out of a chat's worktree directory and delete it, for archive and eviction
     * once their own removals are done (`vacateSlotPool`). Environment release vacates the pool
     * under the chat's start lock and deletes it after (`drainReleasedPool`).
     */
    const retireSlotPool = Effect.fn("Arena.retireSlotPool")(function* (
      store: Store,
      chat: ChatDocument,
      options?: SlotTrashOptions,
    ) {
      const pool = slotPool(chat)
      yield* vacateSlotPool(chat)
      yield* sweepSlotTrash(chat, options)
      yield* discardSnapshotRepositories(store, chat._id)
      if (!options?.wait) {
        // Startup recovery of an archive and an eviction do not wait for the background sweep, so the
        // empty pool is deleted once it ends and the chat's start lock is free. An eviction holds
        // every start lock while it runs, so the delete waits for them instead of skipping the pool.
        yield* removeEmptyPool(chat, { waitForLock: true }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not delete a retired chat's empty worktree directory", {
              chatID: chat._id,
              cause,
            }),
          ),
          Effect.forkIn(scope),
        )
        return
      }
      // A drain logs what it cannot delete and goes on, and skips a tree a removal above is still
      // deleting in the background, so wait for the trash to empty and check that nothing is
      // left. An empty pool goes, so the chat no longer holds one; startup retries what remains.
      const deadline = Date.now() + POOL_EMPTY_WAIT_MS
      while (true) {
        const { entries, trash } = yield* poolContents(pool)
        if (entries.length === 0 && trash === 0) {
          yield* Effect.promise(() => rm(pool, { recursive: true, force: true }))
          return
        }
        if (entries.length > 0 || Date.now() >= deadline) {
          yield* Effect.logWarning("Arena could not empty a chat's worktree directory", {
            chatID: chat._id,
            entries: entries.join(", "),
            trash,
          })
          return
        }
        yield* Effect.sleep(Duration.millis(100))
      }
    })

    /**
     * Delete a released chat's worktrees once its start lock is free again: a pool can take long
     * enough to delete that a send to the chat would feel it. That send builds its pair beside the
     * trash. The empty pool goes only while no send holds the lock, so a pair being built keeps it.
     */
    const drainReleasedPool = Effect.fn("Arena.drainReleasedPool")(function* (store: Store, chat: ChatDocument) {
      yield* sweepSlotTrash(chat, { wait: true })
      yield* discardSnapshotRepositories(store, chat._id)
      yield* removeEmptyPool(chat)
    })

    /**
     * Delete a chat's worktree directory once its background deletes are done and nothing else is
     * in it. A send holding the chat's start lock is building a pair beside the trash, so the pool
     * stays: the delete skips a taken lock, or waits for it with `waitForLock` and looks again then.
     */
    const removeEmptyPool = Effect.fn("Arena.removeEmptyPool")(function* (
      chat: ChatDocument,
      options?: { waitForLock?: boolean },
    ) {
      const pool = slotPool(chat)
      // A removal may still be deleting a tree of the chat's trash in the background.
      const deadline = Date.now() + POOL_EMPTY_WAIT_MS
      while ((yield* poolContents(pool)).trash > 0) {
        if (Date.now() >= deadline) {
          yield* Effect.logWarning("Arena could not empty a chat's trash", { chatID: chat._id })
          return
        }
        yield* Effect.sleep(Duration.millis(100))
      }
      const lock = turnStartLock(chat._id)
      const remove = Effect.gen(function* () {
        const { entries, trash } = yield* poolContents(pool)
        if (entries.length === 0 && trash === 0) yield* Effect.promise(() => rm(pool, { recursive: true, force: true }))
      })
      yield* options?.waitForLock ? lock.withPermits(1)(remove) : lock.withPermitsIfAvailable(1)(remove)
    })

    /** A pool's entries besides its trash, and how many trees its trash still holds. */
    const poolContents = (pool: string) =>
      Effect.promise(async () => {
        const left = await readdir(pool).catch(() => [] as string[])
        const trash = left.includes(TRASH_DIRNAME)
          ? await readdir(join(pool, TRASH_DIRNAME)).catch(() => [] as string[])
          : []
        return { entries: left.filter((name) => name !== TRASH_DIRNAME), trash: trash.length }
      })

    /**
     * Move everything in a chat's worktree directory to its trash and forget what this process
     * knew of it: free worktrees, the spare, anything left behind, and their hosts. The chat's
     * watches stop with it.
     */
    const vacateSlotPool = Effect.fnUntraced(function* (chat: ChatDocument) {
      const pool = slotPool(chat)
      const entries = yield* Effect.promise(() => readdir(pool).catch(() => [] as string[]))
      const directories = new Set(
        entries.flatMap((name) => (name === TRASH_DIRNAME ? [] : [join(pool, hostedWorktree(name) ?? name)])),
      )
      yield* Effect.forEach(
        directories,
        (directory) =>
          retireSlot(chat, directory).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not retire a chat worktree", { chatID: chat._id, directory, cause }),
            ),
          ),
        { concurrency: 4, discard: true },
      )
      const prefix = `${slotKey(pool)}/`
      yield* Effect.forEach(
        Array.from(slotStates.keys()).filter((key) => key.startsWith(prefix)),
        (key) => forgetSlot(key),
        { discard: true },
      )
      for (const key of Array.from(warmMarks.keys())) {
        if (key.startsWith(`${chat._id}:`)) warmMarks.delete(key)
      }
      yield* promise(() => journal.stop(chat._id)).pipe(Effect.ignore)
    })

    /**
     * Sort a chat's worktree directory into the worktrees no run owns and litter. A worktree is
     * owned while a run that has not released it, or `reserved`, names it. A host whose worktree
     * is gone, and anything that is not one of Arena's worktrees (`isPoolWorktree`), is litter:
     * whatever a contestant left beside its worktree, such as `git worktree add ../x`, which
     * every later contestant would otherwise find there.
     */
    const sortSlotPool = Effect.fnUntraced(function* (store: Store, chat: ChatDocument, reserved: ReadonlySet<string>) {
      const pool = slotPool(chat)
      const entries = yield* Effect.promise(() => readdir(pool, { withFileTypes: true }).catch(() => []))
      const runs = yield* promise(() => store.runsForChat(chat._id))
      const owned = new Set(
        [...runs.flatMap((run) => (run.worktreeRemovedAt ? [] : [run.worktree])), ...reserved].map(directoryIdentity),
      )
      const names = new Set(entries.map((entry) => entry.name))
      const unowned: string[] = []
      const litter = new Set<string>()
      for (const entry of entries) {
        if (entry.name === TRASH_DIRNAME) continue
        const hosted = hostedWorktree(entry.name)
        if (hosted !== undefined) {
          const directory = join(pool, hosted)
          if (!names.has(hosted) && !owned.has(directoryIdentity(directory))) litter.add(directory)
          continue
        }
        const directory = join(pool, entry.name)
        if (owned.has(directoryIdentity(directory))) continue
        if (entry.isDirectory() && (yield* Effect.promise(() => isPoolWorktree(directory)))) unowned.push(directory)
        else litter.add(directory)
      }
      return { unowned, litter }
    })

    const retireLitter = (chat: ChatDocument, litter: Iterable<string>, message: string) =>
      Effect.forEach(
        litter,
        (directory) =>
          retireSlot(chat, directory).pipe(
            Effect.catchCause((cause) => Effect.logWarning(message, { chatID: chat._id, directory, cause })),
          ),
        { concurrency: 4, discard: true },
      )

    /**
     * Retire the litter in a chat's worktree directory before a turn's contestants start. The pool
     * is sorted when a pair is prepared after a vote, but a retained winner answering a follow-up,
     * or a terminal opened in a worktree, can leave something there after that. Taken under the
     * repository lock, so a spare being claimed is never caught half made.
     */
    const sweepSlotPool = Effect.fnUntraced(function* (
      store: Store,
      chat: ChatDocument,
      reserved: ReadonlySet<string>,
    ) {
      const { litter } = yield* withRepositoryMutation(
        chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
        sortSlotPool(store, chat, reserved),
      )
      if (litter.size === 0) return
      yield* Effect.logInfo("Arena retires litter from a chat's worktree directory", {
        chatID: chat._id,
        entries: Array.from(litter, (directory) => basename(directory)).join(", "),
      })
      yield* retireLitter(chat, litter, "Arena could not retire litter from a chat's worktree directory")
    })

    /**
     * Sort a chat's worktree directory (`sortSlotPool`) and retire the litter. An unowned worktree
     * is free unless one of the `working` directories is in it. Free worktrees this process has a
     * record of come first, since their ignored content can be kept, then the most recently used.
     */
    const scanSlotPool = Effect.fn("Arena.scanSlotPool")(function* (
      store: Store,
      chat: ChatDocument,
      reserved: ReadonlySet<string>,
      working: readonly WorkingProcess[] | undefined,
    ) {
      const { unowned, litter } = yield* sortSlotPool(store, chat, reserved)
      const free: { readonly directory: string; readonly known: boolean; readonly usedAt: number }[] = []
      const occupied: string[] = []
      const occupiers = new Map<number, string>()
      for (const directory of unowned) {
        // A process working in a free worktree, a terminal's shell the user left open above all,
        // would follow it into the next pair and write there. In the trash it writes into a tree
        // that is being deleted, as it did when released worktrees were removed.
        const identities = [resolvePath(directory), directoryIdentity(directory)]
        const inside = working?.filter((entry) =>
          identities.some((id) => namesBelow(id, entry.directory) !== undefined),
        )
        if (!inside || inside.length > 0) {
          for (const entry of inside ?? []) occupiers.set(entry.pid, entry.directory)
          occupied.push(directory)
          litter.add(directory)
          continue
        }
        const stats = yield* Effect.promise(() => lstat(directory).catch(() => undefined))
        free.push({ directory, known: slotStates.has(slotKey(directory)), usedAt: stats?.mtimeMs ?? 0 })
      }
      if (occupied.length > 0) {
        const commands = yield* Effect.promise(() => processCommands(Array.from(occupiers.keys())))
        yield* Effect.logInfo("Arena retires worktrees a process may still work in", {
          chatID: chat._id,
          directories: occupied.join(", "),
          ...(commands ? { processes: commands } : {}),
          ...(working ? {} : { reason: "the processes' working directories could not be listed" }),
        })
      }
      yield* retireLitter(chat, litter, "Arena could not retire a stray worktree")
      return free
        .toSorted((left, right) => Number(right.known) - Number(left.known) || right.usedAt - left.usedAt)
        .map((slot) => slot.directory)
    })

    /**
     * What the checkout's journal saw of each copied directory root since the mark taken before
     * that root was last cloned into this worktree. A root without a mark counts as changed.
     */
    const observeCanonical = (
      chatID: string,
      marks: ReadonlyMap<string, JournalMark> | undefined,
      roots: readonly string[],
    ): RootObservation => {
      if (!journal.mark(chatID)) {
        return { complete: false, changed: new Set(roots), reason: "the checkout is not being watched" }
      }
      const changed = new Set<string>()
      const unwatched = new Map<string, string>()
      const paths = new Map<string, ReadonlySet<string>>()
      for (const root of roots) {
        const seen = journal.changedSince(chatID, marks?.get(root), [root])
        if (!seen.complete) {
          changed.add(root)
          unwatched.set(root, seen.reason ?? "not watched")
          continue
        }
        if (!seen.changed.has(root)) continue
        changed.add(root)
        const why = seen.unwatched?.get(root)
        if (why !== undefined) unwatched.set(root, why)
        const written = seen.paths?.get(root)
        if (written) paths.set(root, written)
      }
      return {
        complete: true,
        changed,
        ...(unwatched.size > 0 ? { unwatched } : {}),
        ...(paths.size > 0 ? { paths } : {}),
      }
    }

    /** The config and attributes that decide how blobs become files, as the worktree's host has them. */
    const checkoutRules = Effect.fnUntraced(function* (directory: string) {
      const [config, attributes] = yield* Effect.all(
        [
          git.run(["config", "--get-regexp", CHECKOUT_CONFIG], { cwd: directory }),
          Effect.promise(() => readFile(join(hostRepoPath(directory), "info", "attributes"), "utf8").catch(() => "")),
        ],
        { concurrency: 2 },
      )
      return digest([config.exitCode === 0 ? config.text() : "", attributes])
    })

    /**
     * Whether what turns blobs into files differs from the worktree's last sync: the attributes
     * files the base carries, or the config and attributes its host has. The files that sync left
     * untouched hold its conversion, and git skips them while their stat data matches, so such a
     * change reaches them only when all of them are written again. Nothing after the sync would
     * catch it: verification stages the tree through the same stat data.
     */
    const checkoutRulesChanged = Effect.fnUntraced(function* (
      directory: string,
      previous: SlotState["synced"],
      base: ContestantBase,
      rules: string,
    ) {
      if (!previous) return false
      if (previous.rules !== rules) return true
      const moved = (
        [
          [previous.frozenHead, base.frozenHead],
          [previous.indexTree, base.indexTree],
          [previous.workingTree, base.workingTree],
        ] as const
      ).filter(([from, to]) => from !== to)
      const diffs = yield* Effect.forEach(
        moved,
        ([from, to]) =>
          git.run(["diff", "--quiet", "--no-renames", from, to, "--", ":(glob,icase)**/.gitattributes"], {
            cwd: directory,
          }),
        { concurrency: "unbounded" },
      )
      return diffs.some((diff) => diff.exitCode !== 0)
    })

    /**
     * Every tracked file of `workingTree` as it stands in `directory`, keyed by `trackedFileKey`.
     * Taken once a sync has written and verified them, so a file whose key is unchanged at the
     * next sync still holds exactly what this one wrote.
     */
    const trackedFiles = Effect.fnUntraced(function* (directory: string, workingTree: string) {
      const listed = yield* git.run(["ls-tree", "-r", "-z", "--full-tree", workingTree], { cwd: directory })
      if (listed.exitCode !== 0) return undefined
      const entries = listedIndexEntries(listed.text()).flatMap(({ fields: [mode, type, oid], path }) =>
        type === "blob" && mode && oid ? [{ path, entry: `${mode} ${oid}` }] : [],
      )
      const keys = yield* Effect.promise(() => trackedFileKeys(directory, entries))
      return new Set(keys.filter((key): key is bigint => key !== undefined))
    })

    /**
     * Take back the stat data a kept index holds for every file not exactly as the last sync left
     * it, so the sync writes those files from their blobs instead of trusting them.
     *
     * The index came from the worktree's previous occupant, who could leave any stat data in it:
     * git records a file's stat against its blob under whatever config and attributes were in
     * force, and a contestant can write the index itself. An entry is trusted only when it names
     * the blob the last sync wrote to that path and the file's lstat is unchanged since. Every
     * other entry is written back with no stat data, which git reads as a changed file. Returns
     * `rewrite` when nothing can be trusted, since then rebuilding the index is cheaper.
     */
    const distrustChangedFiles = Effect.fnUntraced(function* (
      directory: string,
      files: ReadonlySet<bigint> | undefined,
    ) {
      const listed = yield* git.run(["ls-files", "--stage", "-z"], { cwd: directory })
      if (listed.exitCode !== 0) return { rewrite: true, distrusted: 0 }
      const entries = listedIndexEntries(listed.text()).flatMap(({ fields: [mode, oid, stage], path }) =>
        mode && oid && stage ? [{ path, mode, oid, stage }] : [],
      )
      if (entries.length === 0) return { rewrite: false, distrusted: 0 }
      if (!files || entries.some((entry) => entry.stage !== "0")) return { rewrite: true, distrusted: entries.length }
      // A gitlink's directory is not a file the checkout writes.
      const candidates = entries.filter((entry) => entry.mode !== "160000")
      const keys = yield* Effect.promise(() =>
        trackedFileKeys(
          directory,
          candidates.map((entry) => ({ path: entry.path, entry: `${entry.mode} ${entry.oid}` })),
        ),
      )
      const distrusted = candidates.filter((_, index) => {
        const key = keys[index]
        return key === undefined || !files.has(key)
      })
      if (distrusted.length === 0) return { rewrite: false, distrusted: 0 }
      // Under `core.ignoreStat` these entries would come back assume-unchanged, and the sync would
      // take the flags for a contestant's and rebuild the whole index.
      const written = yield* git.run(["update-index", "-z", "--index-info"], {
        cwd: directory,
        env: STAT_TRACKED,
        stdin: Stream.make(
          encoder.encode(distrusted.map((entry) => `${entry.mode} ${entry.oid} 0\t${entry.path}\0`).join("")),
        ),
      })
      if (written.exitCode !== 0) return { rewrite: true, distrusted: entries.length }
      return { rewrite: false, distrusted: distrusted.length }
    })

    /**
     * Bring a contestant worktree whose git metadata is in place, adopted behind a fresh host or
     * just created, to exactly `base` plus the manifest's ignored content, then prove it. Every
     * path runs this one routine, so a worktree an earlier contestant used and one checked out a
     * moment ago are prepared, and checked, the same way.
     *
     * `observeSlot` reads what the worktree's own watch saw since its last sync. It runs after the
     * git sync, which writes nothing under an ignored root, so a refresh in place settles its watch
     * while git works.
     */
    const prepareSlotContent = Effect.fn("Arena.prepareSlotContent")(function* (input: {
      readonly chat: SlotOwner
      readonly directory: string
      readonly branch?: string
      readonly base: ContestantBase
      readonly manifest: CopyManifest
      readonly observeSlot: Effect.Effect<RootObservation>
      /** The index was rebuilt without stat data, so every file is written anyway. */
      readonly indexRebuilt?: boolean
      readonly signal?: AbortSignal
    }) {
      const key = slotKey(input.directory)
      const previous = slotStates.get(key)
      const expected = {
        worktree: input.directory,
        frozenHead: input.base.frozenHead,
        indexTree: input.base.indexTree,
        workingTree: input.base.workingTree,
        ...(input.branch ? { branch: input.branch } : {}),
      }

      const gitStarted = performance.now()
      const rules = yield* checkoutRules(input.directory)
      const rulesChanged =
        input.indexRebuilt === true ||
        (yield* checkoutRulesChanged(input.directory, previous?.synced, input.base, rules))
      const trust = rulesChanged
        ? { rewrite: true, distrusted: 0 }
        : yield* distrustChangedFiles(input.directory, previous?.files)
      const rewrite = rulesChanged || trust.rewrite
      yield* withGit(syncContestantState({ ...expected, forceCheckout: rewrite })).pipe(
        Effect.tapError((failure) =>
          Effect.sync(() => gitCorruption.remember(objectStoreKey(input.chat), failure.message)),
        ),
        Effect.mapError(error),
      )
      // A fresh host leaves Arena's private refs out by filtering loose and packed refs, which a
      // reftable host does not have: its copy carries every battle ref the checkout has, and
      // verification refuses them.
      const privateRefs = yield* git.run(["for-each-ref", "--format=%(refname)", ...PRIVATE_REF_PREFIXES], {
        cwd: input.directory,
      })
      const stale = privateRefs
        .text()
        .split("\n")
        .filter((ref) => ref.length > 0 && ref !== `refs/heads/${input.branch}`)
      if (stale.length > 0) {
        const deleted = yield* git.run(["update-ref", "--stdin"], {
          cwd: input.directory,
          stdin: Stream.make(encoder.encode(stale.map((ref) => `delete ${ref}\n`).join(""))),
        })
        if (deleted.exitCode !== 0) {
          return yield* Effect.fail(
            new Error(
              `Could not remove Arena's refs from ${input.directory}: ${deleted.stderr.toString("utf8").trim()}`,
            ),
          )
        }
      }
      const gitMs = Math.round(performance.now() - gitStarted)

      const slot = yield* input.observeSlot
      const ignoredStarted = performance.now()
      const roots = copiedDirectoryRoots(input.manifest)
      // Covered before the mark below, so a write any clone could have missed lands after it.
      yield* promise(() => journal.begin(input.chat._id, input.chat.repository.root, roots))
      // Taken before the checkout is read for the plan, not before the apply: a patch brings over
      // only the paths the journal named by then, so a write the journal delivers between the
      // plan and the apply has to fall after the mark to be brought over at the next sync. A
      // clone after the mark only makes that next sync look at what it already copied.
      yield* promise(() => journal.renew(input.chat._id))
      const mark = journal.mark(input.chat._id)
      // Exact names: a trimmed listing would fold a contestant's `.env ` into the copied `.env`.
      const slotRoots = yield* promise(() => listIgnoredRoots(input.directory))
      const plan = yield* promise(() =>
        planIgnoredResync({
          targetRoot: input.directory,
          manifest: input.manifest,
          slotRoots,
          ...(previous ? { records: previous.ignored } : {}),
          canonical: observeCanonical(input.chat._id, previous?.marks, roots),
          slot,
        }),
      )
      const complete = Effect.gen(function* () {
        const applied = yield* promise(() =>
          applyIgnoredResync({ targetRoot: input.directory, manifest: input.manifest, plan, signal: input.signal }),
        ).pipe(
          // A stopped copy leaves some roots discarded and others half cloned. With no record, the
          // next sync of this worktree checks out and clones everything again.
          Effect.tapError(() => Effect.sync(() => input.signal?.aborted && slotStates.delete(key))),
        )
        // A kept root is still vouched for since its earlier clone; a patched or cloned one since this mark.
        const marks = new Map<string, JournalMark>()
        for (const root of roots) {
          const record = applied.records.get(root)
          const since = record !== undefined && record === plan.records.get(root) ? previous?.marks.get(root) : mark
          if (since) marks.set(root, since)
        }
        const ignoredMs = Math.round(performance.now() - ignoredStarted)

        const verifyStarted = performance.now()
        yield* withGit(verifyContestantState(expected)).pipe(Effect.mapError(error))
        const mismatch = ignoredRootsMismatch(yield* promise(() => listIgnoredRoots(input.directory)), input.manifest)
        const extra = mismatch.extra
        // A root the copy left out is missing here for that reason, whatever the checkout holds now.
        const leftOut = new Set(applied.leftOut)
        const missing = mismatch.missing.filter((root) => !leftOut.has(root))
        if (extra.length > 0 || missing.length > 0) {
          return yield* Effect.fail(
            new Error(
              `Contestant worktree ${input.directory} does not hold the checkout's ignored content: extra ${extra.slice(0, 20).join(", ") || "none"}; missing ${missing.slice(0, 20).join(", ") || "none"}`,
            ),
          )
        }
        const files = yield* trackedFiles(input.directory, input.base.workingTree)
        const verifyMs = Math.round(performance.now() - verifyStarted)

        // From the end of this sync's own writes until the worktree's next sync.
        yield* promise(() => slotWatch.begin(input.directory, roots))
        const syncedAt = Date.now()
        slotStates.set(key, {
          ignored: applied.records,
          marks,
          synced: { ...input.base, rules },
          ...(files ? { files } : {}),
          syncedAt,
          // The sync was the last writer; whatever runs here next clears this until it is stopped.
          stoppedAt: syncedAt,
          ...(previous?.metadataFingerprint ? { metadataFingerprint: previous.metadataFingerprint } : {}),
        })
        return {
          timings: {
            gitMs,
            ignoredMs,
            verifyMs,
            recloned: applied.recloned,
            kept: applied.kept,
            patched: applied.patched,
            patchedPaths: applied.patchedPaths,
            discarded: applied.discarded,
            distrusted: trust.distrusted,
            rewroteAll: rewrite,
          },
          reasons: { ...plan.reasons, ...applied.unpatched },
          leftOut: applied.leftOut,
        }
      })
      return { removedPaths: plan.discard, complete }
    })

    const syncSlotContent = Effect.fn("Arena.syncSlotContent")(function* (
      input: Parameters<typeof prepareSlotContent>[0],
    ) {
      const pending = yield* prepareSlotContent(input)
      return yield* pending.complete
    })

    /**
     * Whether an idle warm worktree still holds the ignored content its sync left: the same roots
     * git lists, and every file root the very file that was cloned. Directory roots are the slot
     * watch's to answer. A process that wrote into the idle worktree outside its copied roots, a
     * cache file say, shows up here as a root the checkout does not have.
     */
    const slotHoldsManifest = Effect.fnUntraced(function* (directory: string, manifest: CopyManifest) {
      const state = slotStates.get(slotKey(directory))
      if (!state) return `${basename(directory)} has no record of its ignored content in this process`
      const listed = yield* Effect.promise(() => listIgnoredRoots(directory).catch(() => undefined))
      const mismatch = listed && ignoredRootsMismatch(listed, manifest)
      if (!mismatch || mismatch.extra.length > 0 || mismatch.missing.length > 0) {
        return `${basename(directory)} holds ignored content the checkout does not`
      }
      const files = manifest.entries.filter(
        (entry) => entry.state === "copied" && entry.type !== "directory" && !isOSMetadata(entry.relativePath),
      )
      const moved = yield* Effect.forEach(
        files,
        (entry) =>
          Effect.promise(() => lstat(join(directory, entry.relativePath)).catch(() => undefined)).pipe(
            Effect.map((stats) => {
              const record = state.ignored.get(entry.relativePath)?.targetIdentity
              return (
                !stats ||
                !record ||
                stats.ino !== record.inode ||
                stats.dev !== record.device ||
                stats.size !== record.size ||
                stats.mtimeMs !== record.mtimeMs ||
                stats.ctimeMs !== record.ctimeMs ||
                stats.mode !== record.mode
              )
            }),
          ),
        { concurrency: "unbounded" },
      )
      return moved.some(Boolean) ? `an ignored file in ${basename(directory)} changed since warm-up` : undefined
    })

    /**
     * Prove both worktrees of a freshly synced pair hold the same copied content, evening out
     * whatever a write to the checkout between their two syncs left different, and return the
     * fingerprint they share. Runs before anything opens either worktree.
     */
    const matchPairContent = Effect.fnUntraced(function* (input: {
      readonly context: { readonly chatID: string; readonly turnID?: string }
      readonly sides: readonly [PairSide, PairSide]
      readonly manifest: CopyManifest
      readonly signal?: AbortSignal
    }) {
      const keys = input.sides.map((side) => slotKey(side.directory))
      const synced = (index: 0 | 1) => ({
        targetRoot: input.sides[index].directory,
        records: slotStates.get(keys[index]!)?.ignored ?? new Map(),
        leftOut: input.sides[index].leftOut,
      })
      const matched = yield* promise(() =>
        matchCopiedContent({
          manifest: input.manifest,
          sides: [synced(0), synced(1)],
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      ).pipe(
        // As a stopped sync does: with no record, the next one clones everything again.
        Effect.tapError(() =>
          Effect.sync(() => {
            if (input.signal?.aborted) for (const key of keys) slotStates.delete(key)
          }),
        ),
      )
      if (matched.recopied.size === 0) return matched.fingerprint
      for (const [index, key] of keys.entries()) {
        const state = slotStates.get(key)
        if (!state) continue
        const ignored = new Map(state.ignored)
        for (const [root, { to, record }] of matched.recopied) {
          if (to !== index) continue
          if (record) ignored.set(root, record)
          else ignored.delete(root)
        }
        slotStates.set(key, { ...state, ignored })
      }
      yield* Effect.logInfo("Arena pair content differed between sides and was evened out", {
        ...input.context,
        paths: matched.paths.slice(0, 20).join(", "),
      })
      return matched.fingerprint
    })

    /** The parts of a kept worktree a seal digests, besides the records its `SlotState` holds. */
    const sealDigests = (directory: string, skip: ReadonlySet<string>) =>
      Effect.all(
        [
          checkoutRules(directory),
          promise(() => treeDigest(directory, skip)),
          promise(() => treeDigest(hostRepoPath(directory), SEALED_HOST_SKIP)),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.map(([rules, tree, host]) => ({ rules, tree, host })))

    /**
     * Write the seal of a pair this process just prepared and trusts, once the instances booting
     * in it, the last writers there, are ready. Only a scanned pair is sealed: elsewhere a watch,
     * which ends with the process, vouches for its copied roots. Nothing waits on it; a pair
     * without a seal is refreshed after a restart, as every pair was before.
     */
    const sealWarmPair = Effect.fnUntraced(function* (
      store: Store,
      chatID: string,
      generation: number,
      manifest: CopyManifest,
      slots: Readonly<Record<Side, WarmWorktreeRecord>>,
    ) {
      const epoch = sealEpochs.get(chatID) ?? 0
      if (!manifest.scan) return
      yield* Effect.forEach(
        [slots.a.directory, slots.b.directory],
        (directory) => {
          const fiber = preparations.get(resolvePath(directory))
          return fiber ? Fiber.await(fiber) : Effect.void
        },
        { discard: true },
      )
      const current = () => (sealEpochs.get(chatID) ?? 0) === epoch && isWarmPairPreparedHere(store, chatID, generation)
      if (!current()) return
      const skip = new Set(copiedDirectoryRoots(manifest))
      const sealed = yield* Effect.forEach(
        [slots.a, slots.b],
        (slot) =>
          Effect.gen(function* () {
            const state = slotStates.get(slotKey(slot.directory))
            if (!state?.synced || !state.metadataFingerprint) return undefined
            const digests = yield* sealDigests(slot.directory, skip)
            return {
              directory: slot.directory,
              ignored: Array.from(state.ignored),
              synced: state.synced,
              ...(state.files ? { files: Array.from(state.files, String) } : {}),
              metadataFingerprint: state.metadataFingerprint,
              ...digests,
            } satisfies SealedSlot
          }),
        { concurrency: 2 },
      )
      const [a, b] = sealed
      if (!a || !b || !current()) return
      const seal: WarmSeal = {
        version: WARM_SEAL_VERSION,
        build: buildIdentity(),
        chatID,
        generation,
        copyManifestID: manifest.manifestID,
        sides: { a, b },
      }
      const id = warmSealID(chatID)
      // A store keeps the first artifact written under an ID.
      yield* promise(() => store.artifacts.deleteOne({ _id: id }))
      yield* promise(() =>
        store.storeArtifact({
          _id: id,
          kind: "other",
          mimeType: "application/json",
          encoding: "json",
          compression: "none",
          data: encoder.encode(JSON.stringify(seal)),
          createdAt: new Date(),
        }),
      )
      // The pair may have been let go of while the seal was being stored.
      if (!current()) yield* promise(() => store.artifacts.deleteOne({ _id: id }))
    })

    /**
     * Trust a ready pair a restart left untrusted when its seal still describes it exactly: written
     * by this release for this generation and copy, both worktrees still Arena's, no process in
     * either, and every digest the same. The `SlotState`s it carries are then this process's, as
     * they were the previous one's, so the send checks the pair against the checkout as it would a
     * pair prepared here (`reuseWarmPairForTurn`), and a refresh keeps what still matches. Anything
     * else, a seal that cannot be read included, leaves the pair untrusted and drops the seal.
     */
    const restoreSealedPair = Effect.fnUntraced(function* (
      store: Store,
      chat: ChatDocument,
      found: { readonly owner: WarmOwner; readonly preparation: WarmPreparation },
    ) {
      const generation = chat.turnCount
      if (isWarmPairTrusted(store, chat._id, generation)) return true
      const { preparation } = found
      const a = preparation.worktrees.a
      const b = preparation.worktrees.b
      if (preparation.state !== "ready" || preparation.generation !== generation || !a || !b) return false
      // A pair is sealed only where no watcher backend exists, so elsewhere there is nothing to read.
      if (watcherBackendUnavailable() === undefined) return false
      const checked = yield* Effect.exit(
        Effect.gen(function* () {
          const artifact = yield* promise(() => store.artifacts.findOne({ _id: warmSealID(chat._id) }))
          if (!artifact) return "the pair has no seal"
          if (artifact.truncated) return "the seal was cut short"
          const seal = yield* Effect.try({
            try: () => JSON.parse(Buffer.from(artifact.data).toString("utf8")) as WarmSeal,
            catch: error,
          })
          if (seal.version !== WARM_SEAL_VERSION || seal.build !== buildIdentity()) {
            return "the seal was written by another release"
          }
          if (seal.chatID !== chat._id || seal.generation !== generation) return "the seal describes another pair"
          if (a.copyManifestID !== seal.copyManifestID || b.copyManifestID !== seal.copyManifestID) {
            return "the seal describes another copy"
          }
          if (seal.sides?.a?.directory !== a.directory || seal.sides?.b?.directory !== b.directory) {
            return "the seal names other worktrees"
          }
          const manifest = yield* copyManifestByID(
            store,
            seal.copyManifestID,
            found.owner.kind === "turn" ? found.owner.turn._id : undefined,
          )
          if (!manifest.scan) return "the pair's copy was not scanned"
          const working = yield* promise(() => processDirectories())
          if (!working) return "the processes' working directories could not be listed"
          const skip = new Set(copiedDirectoryRoots(manifest))
          const differences = yield* Effect.forEach(
            [seal.sides.a, seal.sides.b],
            (sealed) =>
              Effect.gen(function* () {
                const directory = sealed.directory
                const name = basename(directory)
                const identities = [directory, hostRepoPath(directory)].flatMap((path) => [
                  resolvePath(path),
                  directoryIdentity(path),
                ])
                if (working.some((entry) => identities.some((id) => namesBelow(id, entry.directory) !== undefined))) {
                  return `a process works in ${name}`
                }
                if (!(yield* promise(() => isPoolWorktree(directory)))) return `${name} is not one of Arena's worktrees`
                const digests = yield* sealDigests(directory, skip)
                if (digests.rules !== sealed.rules) return `the checkout rules of ${name} changed`
                if (digests.tree !== sealed.tree) return `${name} changed since it was sealed`
                if (digests.host !== sealed.host) return `the repository of ${name} changed since it was sealed`
                return undefined
              }),
            { concurrency: 2 },
          )
          return differences.find((difference) => difference !== undefined) ?? seal
        }),
      )
      if (Exit.isFailure(checked) || typeof checked.value === "string") {
        yield* Effect.logInfo("Arena warm pair cannot be trusted from its seal", {
          chatID: chat._id,
          generation,
          reason: Exit.isFailure(checked) ? Cause.pretty(checked.cause) : checked.value,
        })
        yield* discardWarmSeal(store, chat._id)
        return false
      }
      const stoppedAt = Date.now() - SLOT_WATCH_SETTLE_MS
      for (const sealed of [checked.value.sides.a, checked.value.sides.b]) {
        slotStates.set(slotKey(sealed.directory), {
          ignored: new Map(sealed.ignored),
          marks: new Map(),
          ...(sealed.synced ? { synced: sealed.synced } : {}),
          ...(sealed.files ? { files: new Set(sealed.files.map((key) => BigInt(key))) } : {}),
          metadataFingerprint: sealed.metadataFingerprint,
          syncedAt: stoppedAt,
          stoppedAt,
        })
      }
      trustWarmPair(store, chat._id, generation)
      const restored = restoredWarmPairs.get(store) ?? new Set<string>()
      restored.add(warmPairKey(chat._id, generation))
      restoredWarmPairs.set(store, restored)
      yield* Effect.logInfo("Arena warm pair trusted from its seal", { chatID: chat._id, generation })
      return true
    })

    const logSlotSync = (
      context: { readonly chatID?: string; readonly turnID?: string; readonly side?: Side; readonly from?: string },
      directory: string,
      sync: SlotSyncTimings,
      reasons?: Readonly<Record<string, string>>,
    ) =>
      Effect.logInfo("Arena slot sync", {
        ...context,
        directory,
        ...sync,
        ...(reasons && Object.keys(reasons).length > 0 ? { reasons: JSON.stringify(reasons).slice(0, 2_000) } : {}),
      })

    /**
     * Delete OpenCode's snapshot repositories of contestant worktrees that are gone. OpenCode keys
     * one by worktree path (`snapshot/<project>/<sha1 of the path>`, `snapshot/index.ts`) and a slot
     * moves to a new path every turn, so each released side leaves one that nothing opens again.
     * A path qualifies once its run released it, no live run names it, and nothing is there. Only
     * run worktrees are hashed, so a standalone OpenCode's data in the same directory is never
     * matched. In the background: a missed one goes at the next start.
     */
    const discardSnapshotRepositories = (store: Store, chatID?: string) =>
      Effect.gen(function* () {
        const runs = yield* promise(() => (chatID ? store.runsForChat(chatID) : store.runs.find({}).toArray()))
        const live = new Set(runs.flatMap((run) => (run.worktreeRemovedAt ? [] : [run.worktree])))
        const released = new Map(
          runs.flatMap((run) =>
            run.worktreeRemovedAt && !live.has(run.worktree) ? [[Hash.fast(run.worktree), run.worktree] as const] : [],
          ),
        )
        if (released.size === 0) return
        const root = join(Global.Path.data, "snapshot")
        let removed = 0
        for (const project of yield* Effect.promise(() => readdir(root).catch(() => [] as string[]))) {
          for (const name of yield* Effect.promise(() => readdir(join(root, project)).catch(() => [] as string[]))) {
            const worktree = released.get(name)
            if (!worktree) continue
            const present = yield* Effect.promise(() => lstat(worktree).then(Boolean, () => false))
            if (present) continue
            yield* Effect.promise(() => rm(join(root, project, name), { recursive: true, force: true }))
            removed += 1
          }
        }
        if (removed > 0) {
          yield* Effect.logInfo("Arena removed snapshot repositories of released worktrees", {
            removed,
            ...(chatID ? { chatID } : {}),
          })
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not remove released snapshot repositories", { cause }),
        ),
        Effect.forkIn(scope),
      )

    /**
     * Keep a chat's worktrees, or the directory a worktree was claimed in, out of Time Machine, in
     * the background: nothing waits on it.
     */
    const excludePoolFromBackup = (chat: Pick<SlotOwner, "_id" | "repository">, pool = slotPool(chat)) =>
      Effect.promise(() => excludeFromBackup(pool)).pipe(
        Effect.flatMap((written) =>
          written
            ? Effect.void
            : Effect.logWarning("Arena could not exclude a chat's worktrees from Time Machine", { chatID: chat._id }),
        ),
        Effect.forkIn(scope),
      )

    /**
     * Register a new contestant worktree at `name` in a fresh host, at `head` and not yet checked
     * out. Whatever was at the path goes to the trash first, host included. The caller holds the
     * repository lock: the host is a copy of the checkout's git directory.
     */
    const claimSlot = Effect.fnUntraced(function* (input: {
      readonly chat: SlotOwner
      readonly name: string
      readonly branch?: string
      readonly head: string
      /** The frozen working tree the slot is synced to next; see `Worktree.ReclaimInput`. */
      readonly baseTree: string
      readonly metadataFingerprint: string
    }) {
      const planned = join(isolatedRoot(input.chat.repository.root), input.name)
      yield* forgetSlot(planned)
      yield* releaseSlot(planned)
      const info = yield* inDirectory(
        input.chat.repository.root,
        worktrees.reclaimWorktreeInfo({
          name: input.name,
          branch: input.branch,
          isolated: true,
          freshHost: true,
          baseTree: input.baseTree,
        }),
      ).pipe(Effect.mapError(error), Effect.catch(explainBusySlot(planned)))
      yield* forgetSlot(info.directory)
      yield* inDirectory(input.chat.repository.root, worktrees.attachAt(info, input.head, { reset: true })).pipe(
        Effect.mapError(error),
      )
      slotStates.set(slotKey(info.directory), {
        ignored: new Map(),
        marks: new Map(),
        metadataFingerprint: input.metadataFingerprint,
      })
      yield* excludePoolFromBackup(input.chat, dirname(info.directory))
      return info
    })

    /**
     * Move a free worktree to `to` behind a fresh host, keeping its files and index so only what
     * changed since its last sync is written again. Its watch is read no sooner than
     * SLOT_WATCH_SETTLE_MS after the last process that could write into it stopped; a warm
     * worktree's instance is stopped here for that. A watch follows the path it was opened on, so
     * a worktree that moves is read before it does, and one refreshed where it stands keeps its
     * watch through the adopt and is read by `observeSlot`, while its git sync runs.
     */
    const adoptSlot = Effect.fnUntraced(function* (input: {
      readonly chat: ChatDocument
      readonly from: string
      readonly to: string
      readonly name: string
      readonly branch?: string
      readonly head: string
      readonly baseTree: string
      readonly roots: readonly string[]
      readonly metadataFingerprint: string
    }) {
      const fromKey = slotKey(input.from)
      const inPlace = fromKey === slotKey(input.to)
      if (slotStates.has(fromKey) && slotStates.get(fromKey)?.stoppedAt === undefined) {
        yield* stopPreparation(input.from)
        yield* instances.disposeDirectory(input.from)
        markSlotStopped(input.from)
      }
      const state = slotStates.get(fromKey)
      const settle = Effect.gen(function* () {
        if (state?.stoppedAt !== undefined) {
          const wait = SLOT_WATCH_SETTLE_MS - (Date.now() - state.stoppedAt)
          if (wait > 0) yield* Effect.sleep(Duration.millis(wait))
        }
        return slotWatch.settle(input.from, input.roots)
      })
      const observed = inPlace ? undefined : yield* settle
      yield* stopPreparation(input.from)
      if (!inPlace) yield* promise(() => slotWatch.stop(input.from)).pipe(Effect.ignore)
      slotStates.delete(fromKey)
      const adopted = yield* inDirectory(
        input.chat.repository.root,
        worktrees.adopt({
          from: input.from,
          to: input.to,
          name: input.name,
          ...(input.branch ? { branch: input.branch } : {}),
          head: input.head,
          baseTree: input.baseTree,
        }),
      ).pipe(Effect.mapError(error))
      if (!inPlace) yield* forgetSlot(adopted.directory)
      slotStates.set(slotKey(adopted.directory), {
        ignored: state?.ignored ?? new Map(),
        marks: state?.marks ?? new Map(),
        ...(state?.synced ? { synced: state.synced } : {}),
        ...(state?.files ? { files: state.files } : {}),
        metadataFingerprint: input.metadataFingerprint,
      })
      // Pools made before the exclusion existed get it the next time one of their slots moves.
      yield* excludePoolFromBackup(input.chat)
      return { info: adopted, observeSlot: observed ? Effect.succeed(observed) : settle }
    })

    const copyManifestByID = Effect.fn("Arena.copyManifestByID")(function* (
      store: Store,
      manifestID: string,
      turnID?: string,
    ) {
      const artifact = yield* promise(() => store.artifacts.findOne({ _id: manifestID, ...(turnID ? { turnID } : {}) }))
      if (!artifact) return yield* Effect.fail(new Error(`Arena copy manifest is missing: ${manifestID}`))
      const manifest = yield* Effect.try({
        try: () => JSON.parse(artifact.data.toString("utf8")) as CopyManifest,
        catch: error,
      })
      if (manifest.manifestID !== manifestID || manifest.canonicalRoot.length === 0) {
        return yield* Effect.fail(new Error(`Arena copy manifest is invalid: ${manifestID}`))
      }
      return manifest
    })

    const copyManifestForTurn = Effect.fn("Arena.copyManifestForTurn")(function* (store: Store, turn: TurnDocument) {
      const cached = turnCopyManifests.get(turn._id)
      if (cached) return cached
      const manifestID = turn.copySnapshot?.manifestID
      if (!manifestID) return yield* Effect.fail(new Error(`Arena turn has no copy manifest: ${turn._id}`))
      const manifest = yield* copyManifestByID(store, manifestID, turn._id)
      turnCopyManifests.set(turn._id, manifest)
      return manifest
    })

    const descendants = Effect.fn("Arena.descendants")(function* (root: SessionID) {
      const result: SessionID[] = []
      const visit = (parent: SessionID): Effect.Effect<void, unknown> =>
        Effect.gen(function* () {
          for (const child of yield* sessions.children(parent)) {
            result.push(child.id)
            yield* visit(child.id)
          }
        })
      yield* visit(root)
      return result
    })

    const archive = Effect.fn("Arena.archive")(function* (
      store: Store,
      turn: TurnDocument,
      run: SideRuntime,
      runState: RunDocument["runState"],
      runError?: string,
    ) {
      const ids = [run.sessionID, ...(yield* descendants(run.sessionID))]
      // A battle that failed while it was being created can leave a side without its folder.
      // Opening a missing folder fails, and nothing can be waiting in one, so its archive holds
      // no pending requests. Before this, the discard failed there and the battle stayed
      // `discarding`, and startup recovery failed on it after every restart.
      const present = yield* promise(() =>
        lstat(run.worktree.directory).then(
          () => true,
          (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT",
        ),
      )
      const pending = present
        ? yield* inDirectory(run.worktree.directory, Effect.all([permissions.list(), questions.list()]))
        : undefined
      const pendingPermissions = pending?.[0] ?? []
      const pendingQuestions = pending?.[1] ?? []
      const promptID = (yield* promise(() => store.run(run.runID)))?.promptMessageID
      let promptTime: number | undefined
      let blocked: BlockedPublishing | undefined
      const archived: ArchivedSessionPayload[] = []
      for (const id of ids) {
        const [info, messages] = yield* Effect.all([
          sessions.get(id).pipe(Effect.mapError(error)),
          // A steer still in Core's inbox, such as one queued when the engine stopped, stays in
          // the archived thread; resuming the run delivers it. The archive keeps the whole chat.
          (id === run.sessionID ? steerTranscript(id, undefined) : sessions.messages({ sessionID: id })).pipe(
            Effect.mapError(error),
          ),
        ])
        // A fork includes earlier turns. Count only results from this battle, including child sessions.
        if (id === run.sessionID) {
          const start = messages.findIndex(({ info }) => info.id === promptID)
          if (start >= 0) {
            promptTime = messages[start].info.time.created
            blocked = blockedPublishing(messages.slice(start + 1), promptTime)
          }
        } else if (promptTime !== undefined) {
          blocked = blockedPublishing(messages, promptTime, blocked)
        }
        const blindedMessages = ArenaPrivacy.messages(messages)
        archived.push({
          sessionID: id,
          parentSessionID: info.parentID,
          metadata: JSON.parse(JSON.stringify(ArenaPrivacy.sessionInfo(info))) as Record<string, unknown>,
          messages: JSON.parse(JSON.stringify(blindedMessages)) as ReadonlyArray<Readonly<Record<string, unknown>>>,
          runState,
          ...(runError ? { error: runError } : {}),
          permissionState: pendingPermissions.filter((item) => item.sessionID === id),
          questionState: pendingQuestions.filter((item) => item.sessionID === id),
          ...(blindedMessages.length
            ? {
                messageBoundary: {
                  first: blindedMessages[0].info.id,
                  last: blindedMessages[blindedMessages.length - 1].info.id,
                },
              }
            : {}),
        })
      }
      const written = yield* promise(() =>
        ArenaTranscriptArtifact.write(store, { runID: run.runID, turnID: turn._id, archived }),
      )
      const artifact = written.transcript
      const artifactID = artifact._id
      const document: SessionArchiveDocument = {
        _id: `${run.runID}|archive`,
        runID: run.runID,
        rootSessionID: run.sessionID,
        sessions: archived.map((item) => ({
          sessionID: item.sessionID,
          ...(item.parentSessionID ? { parentSessionID: item.parentSessionID } : {}),
          runState: item.runState,
          ...(item.error ? { error: item.error } : {}),
          messageCount: item.messages.length,
          ...(item.messageBoundary ? { messageBoundary: item.messageBoundary } : {}),
        })),
        // The transcript comes first: readers take the first ID as the transcript.
        artifactIDs: written.artifactIDs,
        contentHash: digest(archived),
        serializationVersion: "v1",
        originalSize: written.originalSize,
        storedSize: artifact.storedSize,
        truncated: artifact.truncated,
        createdAt: new Date(),
      }
      yield* promise(() => store.saveSessionArchive(document))
      yield* promise(() =>
        store.updateRun(run.runID, {
          blockedPublishing: blocked ?? null,
          descendantSessionIDs: ids.slice(1),
          transcriptArchiveID: document._id,
          archiveComplete: true,
          archivedAt: new Date(),
        }),
      )
      return { artifactID }
    })

    /**
     * Whether a run's transcript is durably archived. Existence only — so the artifacts are
     * counted rather than loaded. They hold the serialized transcript, up to
     * `MAX_ARTIFACT_BYTES` each, and this used to pull all of it out of Mongo to answer a
     * boolean, on the vote's critical path.
     */
    const archiveRetained = (store: Store, run: RunDocument) =>
      promise(async () => {
        if (!run.archiveComplete || !run.transcriptArchiveID) return false
        const manifest = await store.sessionArchives.findOne(
          { _id: run.transcriptArchiveID, runID: run._id },
          { projection: { artifactIDs: 1 } },
        )
        if (!manifest || manifest.artifactIDs.length === 0) return false
        const present = await Promise.all(
          manifest.artifactIDs.map((id) => store.artifacts.findOne({ _id: id }, { projection: { _id: 1 } })),
        )
        return present.every((artifact) => artifact !== null)
      })

    const ensureArchives = Effect.fn("Arena.ensureArchives")(function* (store: Store, turn: TurnDocument) {
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const retained = yield* Effect.forEach(runs, (run) => archiveRetained(store, run))
      const missing = runs.filter((_, index) => !retained[index])
      yield* Effect.forEach(
        missing,
        (run) =>
          archive(
            store,
            turn,
            {
              side: run.side,
              turnID: run.turnID,
              runID: run._id,
              sessionID: SessionID.make(run.rootSessionID),
              worktree: { name: `turn-${turn.turnIndex}-${run.side}`, directory: run.worktree },
              assignment: run.assignment,
            },
            run.runState,
            run.error,
          ),
        { concurrency: 2, discard: true },
      )
      // Nothing was missing, so the check above is the verification — re-running it would only
      // ask Mongo the same question twice on the way to a vote's result.
      if (missing.length === 0) return runs
      const refreshed = yield* promise(() => store.runsForTurn(turn._id))
      const verified = yield* Effect.forEach(refreshed, (run) => archiveRetained(store, run))
      const incomplete = refreshed.filter((_, index) => !verified[index])
      if (incomplete.length > 0) {
        return yield* Effect.fail(
          new Error(
            `Arena transcript archives are incomplete for: ${incomplete.map((run) => run.side.toUpperCase()).join(", ")}`,
          ),
        )
      }
      return refreshed
    })

    const recordCanonicalTranscript = Effect.fn("Arena.recordCanonicalTranscript")(function* (
      store: Store,
      id: string,
      messages: readonly SessionV1.WithParts[],
      /** False when recovery finishes work a quit cut off: it is not new work in the chat. */
      touch = true,
    ) {
      const hash = digest(messages)
      const chat = yield* promise(() => store.chat(id))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${id}`))
      if (chat.canonicalTranscriptHash === hash) return chat
      const updated = yield* promise(() =>
        store.updateChatReturning(
          { _id: id, canonicalTranscriptHash: chat.canonicalTranscriptHash },
          {
            $set: { canonicalTranscriptHash: hash, ...(touch ? { updatedAt: new Date() } : {}) },
            $inc: { canonicalTranscriptVersion: 1 },
          },
        ),
      )
      if (updated) return updated
      const current = yield* promise(() => store.chat(id))
      if (current?.canonicalTranscriptHash === hash) return current
      return yield* Effect.fail(new Error(`Arena canonical transcript update lost a concurrent change: ${id}`))
    })

    const reconcileNormalTurn = Effect.fn("Arena.reconcileNormalTurn")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      if (!enabled()) return
      const store = yield* getStore
      const rating = yield* promise(() => store.singleAgentRating(input.sessionID, input.messageID))
      if (!rating) return
      const transcript = yield* sessions.messages({ sessionID: input.sessionID }).pipe(Effect.mapError(error))
      const message = transcript.find((item) => item.info.id === input.messageID)
      if (
        message?.info.role !== "user" ||
        message.info.model.providerID !== ProviderV2.ID.make("arena") ||
        (message.info.model.modelID !== ModelV2.ID.make(contestant.id) &&
          message.info.model.modelID !== ModelV2.ID.make(medium.id))
      ) {
        yield* promise(() => store.abandonSingleAgentRating(input))
        return
      }
      const response = singleAgentResponse(transcript, message.info.id)
      if (response === "failed") {
        yield* promise(() => store.abandonSingleAgentRating(input))
      } else {
        // Stop keeps its existing optional rating.
        yield* promise(() => store.completeSingleAgentRating({ ...input, stopped: response === "stopped" }))
      }
      const chat = yield* promise(() => store.chatForSession(input.sessionID))
      if (!chat || chat.status !== "ready" || chat.canonicalSessionID !== input.sessionID) return
      const state = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
      if (state.root !== chat.repository.root) return
      if (response !== "failed" && state.conflicts.length === 0) {
        const result = yield* withRepositoryMutation(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          withGit(
            snapshotBase({
              canonical: chat.repository.root,
              permanentRef: singleAgentResultRef(chat._id, rating._id),
            }),
          ),
        ).pipe(Effect.mapError(error))
        if (result.root !== chat.repository.root) return
        yield* promise(() =>
          store.recordSingleAgentResult({
            sessionID: input.sessionID,
            messageID: input.messageID,
            precedingTurnCount: chat.turnCount,
            resultTree: result.baseTree,
          }),
        )
      }
      yield* promise(() =>
        store.updateChatReturning(
          {
            _id: chat._id,
            status: "ready",
            currentCanonicalSHA: chat.currentCanonicalSHA,
            canonicalSessionID: input.sessionID,
            canonicalTranscriptHash: chat.canonicalTranscriptHash,
          },
          {
            $set: {
              currentCanonicalSHA: state.head,
              canonicalTranscriptHash: digest(transcript),
              "canonicalCheckout.head": state.head,
              ...(state.indexTree ? { "canonicalCheckout.indexTree": state.indexTree } : {}),
              "canonicalCheckout.detached": state.detached,
              ...(state.conflicts.length > 0 ? { trunkConflicts: state.conflicts } : {}),
              ...(state.branch
                ? {
                    arenaBranch: state.branch,
                    "repository.branch": state.branch,
                    "canonicalCheckout.branch": state.branch,
                  }
                : {}),
              updatedAt: new Date(),
            },
            ...(state.branch && state.conflicts.length > 0
              ? {}
              : {
                  $unset: {
                    ...(state.branch
                      ? {}
                      : {
                          arenaBranch: "",
                          "repository.branch": "",
                          "canonicalCheckout.branch": "",
                        }),
                    ...(state.conflicts.length > 0 ? {} : { trunkConflicts: "" }),
                  },
                }),
            $inc: { canonicalTranscriptVersion: 1 },
          },
        ),
      )
    })
    /**
     * A promotion parked on the user, and the only moment an ordinary turn may run inside an
     * unresolved battle. `isParkedPromotion` names the states: in each one Arena is not writing,
     * so an agent running there races nothing -- and the prompt is how the developer gets help
     * with the thing Arena is parked on. Every other unresolved turn still owns the checkout.
     */
    const parkedPromotionTurn = Effect.fn("Arena.parkedPromotionTurn")(function* (store: Store, chat: ChatDocument) {
      if (chat.status !== "battle_active" || !chat.activeTurnID) return undefined
      const turn = yield* promise(() => store.turn(chat.activeTurnID!))
      // `isParkedPromotion` is shared with the HTTP mutation guard, which runs first and would
      // otherwise refuse the prompt before this ever sees it.
      return turn && isParkedPromotion(turn) ? turn : undefined
    })

    const beginNormalTurn = Effect.fn("Arena.beginNormalTurn")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      clientMessageID?: string
      model?: { readonly providerID: ProviderV2.ID; readonly modelID: ModelV2.ID }
    }) {
      if (!enabled()) return undefined
      const store = yield* available()
      const requestedModelSize: SingleAgentModelSize =
        input.model?.modelID === ModelV2.ID.make("contestant") || input.model?.modelID === ModelV2.ID.make("frontier")
          ? "frontier"
          : "medium"
      const pending = yield* recoverInterruptedSingleAgentRating(store, input.sessionID)
      if (pending) return yield* Effect.fail(new Error("Arena frontier result must be rated before another turn"))
      const assignModel = ensureSingleAgentRating(
        input.sessionID,
        input.messageID,
        requestedModelSize,
        input.clientMessageID,
      ).pipe(
        // The prompt is admitted: background work it starts may wake the session again.
        Effect.tap(() => releaseStoppedWork(input.sessionID)),
        Effect.map(
          (rating): NormalTurnStart => ({
            model: {
              providerID: ProviderV2.ID.make("arena"),
              modelID: ModelV2.ID.make(rating.modelSize === "medium" ? medium.id : contestant.id),
            },
            variant: rating.modelSize === "medium" ? xhighReasoning.variant : highReasoning.variant,
          }),
        ),
      )
      const chat = yield* promise(() => store.chatForSession(input.sessionID))
      if (!chat || chat.canonicalSessionID !== input.sessionID) {
        activeNormalTurns.reserve(input.sessionID)
        return yield* assignModel.pipe(
          Effect.onError(() => Effect.sync(() => activeNormalTurns.release(input.sessionID))),
        )
      }
      const repairing = (yield* parkedPromotionTurn(store, chat)) !== undefined
      if (chat.status !== "ready" && !repairing) {
        return yield* Effect.fail(new Error("Arena chat already has an active battle"))
      }
      if (activatingBattles.has(input.sessionID))
        return yield* Effect.fail(new Error("Arena chat already has an active battle"))
      // Normal execution is process-local. Reserve before its final durable readiness check so a
      // Battle that races after this point observes the reservation; if Battle won before it,
      // the check below rejects the prompt and releases the reservation.
      activeNormalTurns.reserve(input.sessionID)
      if (activatingBattles.has(input.sessionID)) {
        activeNormalTurns.release(input.sessionID)
        return yield* Effect.fail(new Error("Arena chat already has an active battle"))
      }
      const current = yield* promise(() => store.chat(chat._id)).pipe(
        Effect.onError(() => Effect.sync(() => activeNormalTurns.release(input.sessionID))),
      )
      const parked = current ? yield* parkedPromotionTurn(store, current) : undefined
      const stillRepairing = parked !== undefined
      if (
        current?.canonicalSessionID !== input.sessionID ||
        current.checkoutEvicted ||
        (current.status !== "ready" && !stillRepairing)
      ) {
        activeNormalTurns.release(input.sessionID)
        return yield* Effect.fail(new Error("Arena chat already has an active battle"))
      }
      const checkoutRoot = current.canonicalCheckout?.root ?? current.repository.root
      if (yield* promise(() => store.checkoutEviction(checkoutRoot))) {
        activeNormalTurns.release(input.sessionID)
        return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
      }
      const canonical = yield* withGit(inspectCanonical(current.repository.root)).pipe(
        Effect.mapError(error),
        Effect.onError(() => Effect.sync(() => activeNormalTurns.release(input.sessionID))),
      )
      yield* withRepositoryMutation(
        current.canonicalCheckout?.commonGitDir ?? current.repository.root,
        Effect.gen(function* () {
          const latest = yield* promise(() => store.chat(current._id))
          if (
            !latest ||
            (latest.status !== "ready" && !stillRepairing) ||
            latest.checkoutEvicted ||
            (yield* promise(() => store.checkoutEviction(checkoutRoot)))
          ) {
            return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
          }
          yield* promise(() =>
            store.updateChat(
              { _id: current._id, status: "ready", canonicalSessionID: input.sessionID },
              {
                $set: {
                  currentCanonicalSHA: canonical.head,
                  "canonicalCheckout.head": canonical.head,
                  ...(canonical.indexTree ? { "canonicalCheckout.indexTree": canonical.indexTree } : {}),
                  "canonicalCheckout.detached": canonical.detached,
                  ...(canonical.conflicts.length > 0 ? { trunkConflicts: canonical.conflicts } : {}),
                  ...(canonical.branch
                    ? {
                        arenaBranch: canonical.branch,
                        "repository.branch": canonical.branch,
                        "canonicalCheckout.branch": canonical.branch,
                      }
                    : {}),
                  updatedAt: new Date(),
                },
                ...(canonical.branch && canonical.conflicts.length > 0
                  ? {}
                  : {
                      $unset: {
                        ...(canonical.branch
                          ? {}
                          : {
                              arenaBranch: "",
                              "repository.branch": "",
                              "canonicalCheckout.branch": "",
                            }),
                        ...(canonical.conflicts.length > 0 ? {} : { trunkConflicts: "" }),
                      },
                    }),
              },
            ),
          )
        }),
      ).pipe(Effect.onError(() => Effect.sync(() => activeNormalTurns.release(input.sessionID))))
      const note = parked ? unappliedWinnerNote(parked) : undefined
      return yield* assignModel.pipe(
        Effect.map((start): NormalTurnStart => (note ? { ...start, note } : start)),
        Effect.onError(() => Effect.sync(() => activeNormalTurns.release(input.sessionID))),
      )
    })
    /**
     * An agent asked for help during a review may have settled some of it -- combined two
     * branches, or committed what the review was asking about. Plan again once it ends: settled
     * refs leave the review, and a review with nothing left applies.
     */
    const replanReview = Effect.fn("Arena.replanReview")(function* (sessionID: SessionID) {
      if (!enabled()) return
      const store = yield* getStore
      const chat = yield* promise(() => store.chatForSession(sessionID))
      if (!chat) return
      const turn = yield* parkedPromotionTurn(store, chat)
      if (turn?.gitApplication?.state !== "review") return
      yield* retryResolution(turn._id)
    })
    // A battle's Stop does the same for a side (`cancelRun`). Without it a Battle off agent that had
    // started background subagents or shells ran on after Stop: each result woke it again, so the
    // session never went idle and Stop never ended the turn. Held until the user's next prompt,
    // command or compaction. Unlike a side's, the chat's background commands keep running: they run
    // in the user's own checkout, and one may be their dev server.
    const stopNormalTurn = (sessionID: SessionID) =>
      Effect.gen(function* () {
        if (!enabled()) return
        const children = yield* descendants(sessionID)
        // Before the cancel, whose results would wake the parents.
        yield* prompts.holdChildResults([sessionID, ...children])
        yield* Effect.forEach(
          [sessionID, ...children],
          (id) => prompts.cancel(id).pipe(Effect.andThen(Effect.sync(() => forgetScheduledRetry(id)))),
          { concurrency: 4, discard: true },
        )
      }).pipe(Effect.catchCause((cause) => Effect.logError("Arena could not stop a normal turn's work", { cause })))

    const releaseStoppedWork = (sessionID: SessionID) =>
      descendants(sessionID).pipe(
        Effect.flatMap((children) => prompts.releaseChildResults([sessionID, ...children])),
        Effect.catchCause((cause) => Effect.logDebug("Arena could not release a stopped turn's work", { cause })),
      )

    const recordNormalTurn = (input: { sessionID: SessionID; messageID: MessageID }) =>
      reconcileNormalTurn(input).pipe(
        Effect.catchCause((cause) => Effect.logError("Arena normal-turn reconciliation failed", { cause })),
        Effect.ensuring(Effect.sync(() => activeNormalTurns.release(input.sessionID))),
        Effect.andThen(
          replanReview(input.sessionID).pipe(
            Effect.catchCause((cause) => Effect.logDebug("Arena could not plan a review again", { cause })),
            Effect.forkIn(scope),
          ),
        ),
      )

    const recordRevert = (sessionID: SessionID) =>
      Effect.gen(function* () {
        if (!enabled()) return
        const store = yield* getStore
        const chat = yield* promise(() => store.chatForSession(sessionID))
        if (!chat || chat.canonicalSessionID !== sessionID) return
        yield* reconcileRewoundTurns(store, chat._id)
      }).pipe(Effect.catchCause((cause) => Effect.logError("Arena rewind reconciliation failed", { cause })))

    const singleAgentVote = Effect.fn("Arena.singleAgentVote")(function* (
      rawSessionID: string,
      ratingID: string,
      vote: SingleAgentVote,
      rawParticipantID?: string,
      token?: string,
    ) {
      const store = yield* available()
      const chat = yield* promise(() => store.chatForSession(rawSessionID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found for session: ${rawSessionID}`))
      if (chat.checkoutEvicted) return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
      const admittedParticipantID = yield* Effect.try({
        try: () => participantID(rawParticipantID),
        catch: error,
      })
      const rating = yield* promise(() => store.singleAgentRatingByID(rawSessionID, ratingID))
      if (!rating) return yield* Effect.fail(new Error("Arena single-agent rating does not belong to this session"))
      if (!rating.completedAt) return yield* Effect.fail(new Error("Arena single-agent pass is not complete"))
      const resolved = yield* promise(() =>
        resolveAssignments("single", ratingID, `rate:${vote}`, submittedVote(token)),
      )
      const committedVote = resolved.decision === "rate:up" ? "up" : "down"
      const model = resolved.assignments[0]?.model
      if (!model) return yield* Effect.fail(new Error("Arena single-agent reveal is invalid"))
      yield* promise(() =>
        store.recordSingleAgentVote({
          sessionID: rawSessionID,
          ratingID,
          vote: committedVote,
          model,
          ...(admittedParticipantID ? { participantID: admittedParticipantID } : {}),
        }),
      )
      // A rating changes no thread; the last battle's archives stay unread, as in `respond`.
      return yield* projectSnapshot(yield* promise(() => store.snapshot(chat._id)), -1, { controlsOnly: true })
    })

    const finalizeSettled = Effect.fn("Arena.finalizeSide")(function* (
      store: Store,
      turn: TurnDocument,
      run: SideRuntime,
      promptExit: Exit.Exit<SessionV1.WithParts | void, unknown>,
      stopped: boolean,
      runStateOverride?: RunDocument["runState"],
      /** The user declined this run's question or permission, which ends the prompt with an interrupt. */
      declined = false,
    ) {
      const finalizeStarted = performance.now()
      const timings = { pauseMs: 0, gitFinalizeMs: 0, resumeMs: 0, importRefsMs: 0, archiveMs: 0 }
      let failedStep: ArenaActiveOperation | undefined
      let resultObjectStore: string | undefined
      const step = <A, E, R>(
        operation: ArenaActiveOperation,
        timing: keyof typeof timings,
        work: Effect.Effect<A, E, R>,
      ) =>
        Effect.suspend(() => {
          const started = performance.now()
          const context = { turnID: turn._id, runID: run.runID, side: run.side, operation }
          return Effect.logInfo("Arena side finalization step started", context).pipe(
            Effect.andThen(trackOperation(store, turn._id, operation, work)),
            Effect.onExit((exit) =>
              Effect.suspend(() => {
                const durationMs = Math.round(performance.now() - started)
                timings[timing] += durationMs
                if (Exit.isFailure(exit)) failedStep ??= operation
                return Effect.logInfo("Arena side finalization step ended", {
                  ...context,
                  durationMs,
                  outcome: Exit.isSuccess(exit)
                    ? "completed"
                    : Cause.hasInterruptsOnly(exit.cause)
                      ? "interrupted"
                      : "failed",
                })
              }),
            ),
          )
        })
      return yield* Effect.gen(function* () {
        // The run can end within a second of the machine waking, before the watch looks again.
        yield* promise(async () => sleepWatch?.check())
        const stored = yield* promise(() => store.run(run.runID))
        const completedAt = stored?.completedAt ?? new Date()
        const assistant =
          Exit.isSuccess(promptExit) && promptExit.value?.info.role === "assistant" ? promptExit.value.info : undefined
        const ids = [run.sessionID, ...(yield* descendants(run.sessionID))]
        const [sessionStates, pendingPermissions, pendingQuestions] = yield* inDirectory(
          run.worktree.directory,
          Effect.all([
            Effect.forEach(ids, (sessionID) => statuses.get(sessionID)),
            permissions.list(),
            questions.list(),
          ]),
        )
        // A declined run ended on the user's answer rather than on its own state, so the checks
        // that a stopped run skips are skipped for it too — including the interrupt Core ends the
        // prompt with, which lands in the failure check below and would otherwise be the error.
        const settled = stopped || declined || stored?.spendingEnded === true
        const unsettled: string[] = []
        if (!settled && !assistant) unsettled.push("Contestant prompt did not return a terminal assistant message")
        if (!settled && assistant && (!assistant.time.completed || (!assistant.finish && !assistant.error))) {
          unsettled.push("Contestant assistant message was not terminal")
        }
        if (!settled && sessionStates.some((state) => state.type !== "idle")) {
          unsettled.push("A contestant session was still active after the prompt settled")
        }
        if (!settled && pendingPermissions.some((item) => ids.some((id) => String(id) === String(item.sessionID)))) {
          unsettled.push("A contestant permission request remained unresolved")
        }
        if (!settled && pendingQuestions.some((item) => ids.some((id) => String(id) === String(item.sessionID)))) {
          unsettled.push("A contestant question remained unresolved")
        }
        // The panes say why a stopped run stopped, so the abort that ends it is not reported here.
        if (assistant?.error && !stored?.spendingEnded && !isStopAbort({ stopped: settled, error: assistant.error })) {
          unsettled.push(
            assistant.error.name === "MessageOutputLengthError"
              ? ArenaResponseRecovery.EXHAUSTED
              : assistant.error.name === "ContentFilterError"
                ? contentFilterMessage
                : `Contestant assistant error: ${JSON.stringify(assistant.error)}`,
          )
        }
        // On 2.0 a Stop interrupts the prompt instead of returning an aborted assistant, and a stream
        // torn down by it can die on the way out. A side settles as stopped only when its prompt ends
        // during the stop, so that failure is the stop too, as with the checks above. A restart's
        // override keeps its reason.
        if (Exit.isFailure(promptExit) && (!settled || runStateOverride !== undefined))
          unsettled.push(Cause.pretty(promptExit.cause))
        // A spent timeout budget explains the whole failure. The other lines only echo it, and the
        // session can still read as active for a moment after the failed request settles.
        for (const exhausted of [
          ArenaResponseRecovery.IDLE_EXHAUSTED,
          ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED,
        ]) {
          if (!settled && unsettled.some((line) => line.includes(exhausted))) {
            unsettled.splice(0, unsettled.length, exhausted)
            break
          }
        }
        const runState: RunDocument["runState"] =
          runStateOverride ?? (stopped ? "stopped" : unsettled.length === 0 ? "complete" : "error")
        const runError =
          unsettled.length > 0
            ? unsettled.join("\n")
            : stopped && runStateOverride === "error"
              ? stored?.error
              : undefined
        // Recorded before Git runs, so a save that fails after it keeps what the model did.
        const failure = runState === "error" ? settledFailure(promptExit, assistant?.error) : undefined
        const durationMs =
          runState === "complete" && stored?.startedAt
            ? (stored.priorDurationMs ?? 0) + workedMs(stored, stored.startedAt, completedAt)
            : null
        // A Stop leaves a pending permission without an event, and the run waits on nothing once it ends.
        yield* promise(() => store.endUserWaits(run.runID, completedAt))
        yield* promise(() =>
          store.updateRun(run.runID, {
            runState,
            durationMs,
            ...(assistant ? { terminalAssistantMessageID: assistant.id } : {}),
            ...(runError ? { error: runError } : {}),
            ...(failure ? { failure } : {}),
            completedAt,
          }),
        )
        const chat = yield* promise(() => store.chat(turn.chatID))
        if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
        resultObjectStore = objectStoreKey(chat)
        const permanentRef = stored?.permanentRef ?? `${refRoot(turn)}/${run.side}`
        // Canonical holds the authoritative admitted refs; a previous attempt may have imported them
        // without recording the result, while the contestant's host copy can be rewritten or pruned.
        const previous = yield* step(
          "snapshotting_changes",
          "gitFinalizeMs",
          stored?.permanentRef && stored.finalCommit
            ? Effect.succeed({ commit: stored.finalCommit, indexTree: stored.finalIndexTree })
            : withGit(readResultRefs(chat.repository.root, permanentRef)),
        ).pipe(Effect.mapError(error))
        // Pause previews while Git reads the worktree so watchers cannot rewrite files underneath it.
        const result = yield* Effect.acquireUseRelease(
          step(
            "pausing_services",
            "pauseMs",
            Effect.promise(() => pauseOwnedProcessGroups(run.worktree.directory).catch(() => [])),
          ),
          () =>
            step(
              "snapshotting_changes",
              "gitFinalizeMs",
              withHeldFilesReleased(
                run.worktree.directory,
                withGit(
                  finalize({
                    worktree: run.worktree.directory,
                    baseSHA: turn.frozenBaseSHA,
                    frozenHead: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
                    canonical: chat.repository.root,
                    ...(turn.baseSnapshot?.permanentRef ? { baseRef: turn.baseSnapshot.permanentRef } : {}),
                    baseIndexTree: turn.baseSnapshot?.indexTree ?? turn.frozenBaseSHA,
                    permanentRef,
                    ...(previous.commit ? { expectedPermanentCommit: previous.commit } : {}),
                    ...(previous.indexTree ? { expectedFinalIndexTree: previous.indexTree } : {}),
                    ...(stored?.branchAtRun ? { battleBranch: stored.branchAtRun } : {}),
                  }),
                ),
              ),
            ),
          (paused) =>
            step(
              "resuming_services",
              "resumeMs",
              Effect.promise(() => resumeProcessGroups(paused)),
            ),
        ).pipe(Effect.mapError(error))
        const { refChanges, refChangesPrefix } = yield* step(
          "importing_results",
          "importRefsMs",
          Effect.gen(function* () {
            // Every ref the contestant moved, its own branch included. Their objects are imported now,
            // under the run's permanent ref, so the vote can review and apply them without the host.
            const host = run.worktree.host
            let refChanges: readonly RefChange[] = []
            const frozenHead = turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA
            if (!host && result.branch && result.branch === stored?.branchAtRun && result.rawHead !== frozenHead) {
              // A worktree without a host copy has no ref snapshot. Its own branch is the one ref the
              // vote needs, and it started at the frozen head.
              const ref = `refs/heads/${result.branch}`
              refChanges = [{ ref, before: frozenHead, after: result.rawHead }]
            } else if (host) {
              refChanges = yield* withGit(diffHostRefs({ host, exclude: [] })).pipe(Effect.mapError(error))
            }
            // A reply can replace a tag, or replace branch x with x/y. Keep each set immutable;
            // a partial import or an older set must never be overwritten to publish the new one.
            const refChangesPrefix = `${permanentRef}-refs-${digest(refChanges)}`
            // One import for all of them, all or none.
            yield* withGit(
              importResultRefs({
                canonical: chat.repository.root,
                ...(turn.frozenBaseSHA !== frozenHead ? { base: turn.frozenBaseSHA } : {}),
                refs: [
                  {
                    kind: "result",
                    sourceRepository: host ?? run.worktree.directory,
                    sourceRef: result.permanentRef,
                    destinationRef: result.permanentRef,
                    expectedCommit: result.finalCommit,
                    ...(previous.commit ? { expectedDestinationCommit: previous.commit } : {}),
                  },
                  {
                    kind: "result",
                    sourceRepository: host ?? run.worktree.directory,
                    sourceRef: result.finalIndexRef,
                    destinationRef: result.finalIndexRef,
                    expectedCommit: result.finalIndexTree,
                    objectType: "tree",
                    ...(previous.indexTree ? { expectedDestinationCommit: previous.indexTree } : {}),
                  },
                  // The contestant's real HEAD, which a detached winner's commits hang from and which
                  // the wrapper commit does not reach when HEAD left the frozen base's line.
                  {
                    kind: "winner",
                    sourceRepository: run.worktree.directory,
                    sourceRef: "HEAD",
                    destinationRef: `${permanentRef}-head-${result.rawHead}`,
                    expected: result.rawHead,
                  },
                  // The start a side that left the base's line is measured from, when the engine made
                  // it to carry the developer's uncommitted work (`FinalizedResult.changesFromRef`).
                  ...(result.changesFromRef
                    ? [
                        {
                          kind: "winner" as const,
                          sourceRepository: run.worktree.directory,
                          sourceRef: result.changesFromRef,
                          destinationRef: result.changesFromRef,
                          expected: result.changesFrom,
                        },
                      ]
                    : []),
                  ...refChanges.flatMap((change) =>
                    change.after
                      ? [
                          {
                            kind: "winner" as const,
                            sourceRepository: host ?? run.worktree.directory,
                            sourceRef: change.ref,
                            destinationRef: `${refChangesPrefix}/${change.ref.slice("refs/".length)}`,
                            expected: change.after,
                          },
                        ]
                      : [],
                  ),
                ],
              }),
            ).pipe(Effect.mapError(error))
            return { refChanges, refChangesPrefix }
          }),
        ).pipe(Effect.mapError(error))
        const diff = result.diff.reduce(
          (total, item) => ({
            files: total.files + 1,
            additions: total.additions + item.additions,
            deletions: total.deletions + item.deletions,
          }),
          { files: 0, additions: 0, deletions: 0 },
        )
        const branchChanged = result.branch !== stored?.branchAtRun
        const attempt = yield* withGit(
          readPushProposal(ArenaContestant.tmpDirectory(run.sessionID), run.worktree.directory, result.rawHead),
        )
        const pullRequest = attempt ? yield* withGit(requestedWinnerPr(chat.repository.root, ArenaContestant.tmpDirectory(run.sessionID), attempt)) : undefined
        yield* promise(() =>
          store.updateRun(run.runID, {
            rawHead: result.rawHead,
            pushProposal: attempt && {
              ...attempt,
              pullRequest,
            },
            ...(result.branch ? { finalBranch: result.branch } : {}),
            branchChanged,
            refChanges,
            refChangesPrefix,
            ...(result.agentCommit ? { agentCommit: result.agentCommit } : {}),
            agentCommits: result.agentCommits,
            wrapperCreated: result.wrapperCreated,
            finalCommit: result.finalCommit,
            finalTree: result.finalTree,
            finalIndexTree: result.finalIndexTree,
            unmergedPaths: result.unmergedPaths,
            openOperation: result.openOperation ?? null,
            leftOutPaths: result.leftOutPaths,
            fullyCommitted: result.fullyCommitted,
            baseIsAncestor: result.baseIsAncestor,
            changesFrom: result.changesFrom,
            // Where the winner's history went is the review's question at the vote, not a reason to
            // refuse it here.
            applicability: "applicable",
            permanentRef: result.permanentRef,
            refVerifiedAt: new Date(),
            diff,
          }),
        )
        const archived = yield* step(
          "archiving_transcripts",
          "archiveMs",
          archive(store, turn, run, runState, runError),
        )
        return { result, ...archived }
      }).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (resultObjectStore && Exit.isFailure(exit)) gitCorruption.remember(resultObjectStore, Cause.pretty(exit.cause))
            const finalizationTimings: RunFinalizationTimings = {
              ...timings,
              totalMs: Math.round(performance.now() - finalizeStarted),
              ...(failedStep ? { failedStep } : {}),
            }
            const saved = yield* promise(() => store.recordRunFinalizationTimings(run.runID, finalizationTimings)).pipe(
              Effect.catch(() => Effect.succeed(undefined)),
            )
            yield* Effect.logInfo("Arena side finalization timings", {
              turnID: turn._id,
              runID: run.runID,
              side: run.side,
              outcome: Exit.isSuccess(exit)
                ? "completed"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "interrupted"
                  : "failed",
              ...(saved ?? finalizationTimings),
            })
          }),
        ),
      )
    })
    // The run is over, so are its sessions' model-timeout sequences, whether or not finalizing succeeds.
    const finalizeSide = (...args: Parameters<typeof finalizeSettled>) =>
      savingSideResult(args[1]._id, withIdleCleanup(args[2].sessionID, finalizeSettled(...args)))

    /**
     * Let a contestant open the uploads its prompt names. A contestant may not read outside its
     * worktree, and each upload sits alone in its own directory, so this admits those files only.
     * A failure leaves the file unreadable to that side rather than failing the turn.
     */
    const allowReading = Effect.fnUntraced(function* (
      worktree: string,
      sessionID: SessionID,
      directories: readonly string[],
    ) {
      if (directories.length === 0) return
      yield* inDirectory(
        worktree,
        Effect.gen(function* () {
          const current = (yield* sessions.get(sessionID)).permission ?? []
          const missing = directories
            .map((directory) => ({
              permission: "external_directory",
              pattern: `${directory}/*`,
              action: "allow" as const,
            }))
            .filter(
              (rule) =>
                !current.some(
                  (existing) =>
                    existing.permission === rule.permission &&
                    existing.pattern === rule.pattern &&
                    existing.action === rule.action,
                ),
            )
          if (missing.length > 0) yield* sessions.setPermission({ sessionID, permission: [...current, ...missing] })
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not open uploads to a contestant", { sessionID, cause }),
        ),
      )
    })

    // The system text the run's first prompt carried. A reply sends it again rather than building a
    // new one: the first may hold the staging note a later build leaves out, and a system that
    // changes mid-session makes the provider re-read the whole conversation uncached. It is reused
    // only while a build now gives the same text, with or without that note: preview routes live in
    // this process, so after a restart its URLs can be dead, and one uncached request costs less.
    const startedSystem = Effect.fnUntraced(function* (
      worktree: string,
      sessionID: SessionID,
      promptMessageID: string | undefined,
    ) {
      if (!promptMessageID) return undefined
      const messages = yield* inDirectory(worktree, sessions.messages({ sessionID })).pipe(
        Effect.catchCause(() => Effect.succeed([])),
      )
      const started = messages
        .flatMap((message) =>
          message.info.role === "user" && message.info.id >= promptMessageID && message.info.system
            ? [message.info.system]
            : [],
        )
        .at(0)
      const current = [contestantSystemInstruction(worktree, true), contestantSystemInstruction(worktree)]
      return started !== undefined && current.includes(started) ? started : undefined
    })

    // The proxy routes a contestant's requests, and the recorder keeps its events, only for a run
    // bound in this process. A battle binds each run as it starts it. After an engine restart a
    // settled run is bound to nothing, so resuming it for a reply or a retry binds it again.
    const bindRun = Effect.fnUntraced(function* (run: RunDocument, chatID: string) {
      const assignment = {
        runID: run._id,
        rootSessionID: run.rootSessionID,
        scopeID: run.turnID,
        assignmentID: run.proxyAssignmentID,
        telemetry: true,
        chatID,
      }
      registry.assign(run.rootSessionID, assignment)
      const currentRecorder = recorder
      if (currentRecorder) {
        yield* promise(() =>
          currentRecorder.register({
            chatID,
            turnID: run.turnID,
            runID: run._id,
            rootSessionID: run.rootSessionID,
            directory: run.worktree,
            assignment,
          }),
        )
      }
    })

    /**
     * Mark the run as closing, under its steer gate, unless a steer still waits in Core's inbox or a
     * runner still works on the session. Returns whether the run has more to answer.
     * A stopped battle and a failed request close at once: Stop delivers the queued steers as
     * unanswered messages, and Retry answers them. So does a steer a loop already left waiting
     * (`tried`), so a runner that will not deliver it cannot keep the run open.
     */
    const closeTurn = Effect.fnUntraced(function* (
      store: Store,
      run: SideRuntime,
      canAnswer: boolean,
      tried: Set<string>,
    ) {
      return yield* closeShellTurn(
        run.sessionID,
        steerGates.withLock(run.runID)(
          Effect.gen(function* () {
            const current = yield* promise(() => store.turn(run.turnID))
            if (canAnswer && current?.state === "running" && !haltingRuns.has(run.runID)) {
              const status = yield* inDirectory(run.worktree.directory, statuses.get(run.sessionID)).pipe(
                Effect.catchCause(() => Effect.succeed({ type: "idle" as const })),
              )
              if (status.type !== "idle") return true
              const waiting = yield* inDirectory(
                run.worktree.directory,
                sessions.pending({ sessionID: run.sessionID }),
              ).pipe(Effect.catchCause(() => Effect.succeed([])))
              const fresh = waiting.filter((entry) => entry.info.role === "user" && !tried.has(entry.info.id))
              for (const entry of fresh) tried.add(entry.info.id)
              if (fresh.length > 0) return true
            }
            closingRuns.add(run.runID)
            return false
          }),
        ),
      )
    })

    /**
     * Core's parent run ends when the parent ends its response, and each child result wakes it again
     * in a run nothing waits for. The contestant ends when the last of those runs ends, no child
     * works and no background command it still waits for runs (`awaitedShells`): that command's result
     * wakes the session the same way. A run fails alone, so follow each one: a parent that fails stops
     * the wait, unless input queued behind the failure started a run that recovered (`prompts.join`).
     */
    /**
     * Whether any session of the side waits for the user's machine or account (the network, a
     * sign-in, the terms) rather than for a model or a command: the background wait limit leaves that
     * time out (`withChildWaitLimit`).
     */
    const waitsOutsideModel = (run: SideRuntime) =>
      Effect.gen(function* () {
        for (const id of [run.sessionID, ...(yield* descendants(run.sessionID))]) {
          const status = yield* inDirectory(run.worktree.directory, statuses.get(id))
          if (status.type === "retry" && outsideModelWaits.has(status.message)) return true
        }
        return false
      }).pipe(Effect.catch(() => Effect.succeed(false)))

    // A failed step closes the side to steers (`keepFailedSteers`). One whose session recovered goes on.
    const reopenRecovered = (run: SideRuntime, result: Exit.Exit<SessionV1.WithParts | void, unknown>) => {
      if (Exit.isSuccess(result) && !promptFailed(result)) closingRuns.delete(run.runID)
    }

    /** The side works again or ended, so it can no longer be chosen for what it only waits on. */
    const leaveCommandWait = (store: Store, run: SideRuntime) =>
      Effect.suspend(() =>
        commandWaits.delete(run.runID)
          ? promise(() => store.updateRun(run.runID, { waitingForCommand: false })).pipe(Effect.asVoid)
          : Effect.void,
      )

    const awaitChildren = Effect.fn("Arena.awaitChildren")(function* (
      store: Store,
      run: SideRuntime,
      result: Exit.Exit<Effect.Success<ReturnType<typeof prompts.join>>, Error>,
    ) {
      // A server keeps listening, so a command found listening stays a server; any other is checked again.
      const servers = new Map<number, { readonly server: boolean; readonly at: number }>()
      const isServer = (pid: number) =>
        Effect.gen(function* () {
          const now = Date.now()
          const known = servers.get(pid)
          if (known && (known.server || now - known.at < SERVER_CHECK_INTERVAL_MS)) return known.server
          const listeners = yield* Effect.tryPromise(
            async () => (await sharedProcessTable(now).listenersForCommand?.(pid)) ?? [],
          ).pipe(Effect.catch(() => Effect.succeed([])))
          const server = listeners.length > 0
          servers.set(pid, { server, at: now })
          return server
        })
      const since = Date.now()
      let latest = result
      let waited = false
      let commandsSince: number | undefined
      while (true) {
        if (Exit.isFailure(latest) || promptFailed(latest) || interruptingSteers.has(run.runID)) return latest
        const turn = yield* promise(() => store.turn(run.turnID))
        if (turn?.state !== "running" || haltingRuns.has(run.runID)) return latest
        const parent = yield* inDirectory(run.worktree.directory, statuses.get(run.sessionID))
        if (parent.type !== "idle") {
          commandsSince = undefined
          yield* leaveCommandWait(store, run)
          waited = true
          latest = yield* Effect.exit(inDirectory(run.worktree.directory, prompts.join({ sessionID: run.sessionID })))
          reopenRecovered(run, latest)
          continue
        }
        const children = yield* descendants(run.sessionID)
        const working = yield* Effect.forEach(children, (id) => prompts.working(id))
        const shells = yield* Effect.forEach([run.sessionID, ...children], (id) =>
          inDirectory(run.worktree.directory, prompts.pendingShells(id)),
        )
        const commands = yield* awaitedShells(shells.flat(), Date.now(), isServer)
        if (!working.includes(true) && (commands === 0 || commandWaits.get(run.runID)?.ended)) {
          // A command that sent nothing has no answer to follow.
          if (!waited && !latest.value) return latest
          // A run can start and fail between two looks, so ask how the last one ended.
          return yield* Effect.exit(
            inDirectory(run.worktree.directory, prompts.join({ sessionID: run.sessionID, since })),
          )
        }
        waited = true
        if (working.includes(true)) {
          commandsSince = undefined
          yield* leaveCommandWait(store, run)
        } else if (latest.value && !commandWaits.has(run.runID)) {
          commandsSince ??= Date.now()
          if (Date.now() - commandsSince >= COMMAND_WAIT_CHOICE_DELAY_MS) {
            commandWaits.set(run.runID, { ended: false })
            yield* promise(() => store.updateRun(run.runID, { waitingForCommand: true }))
          }
        }
        yield* Effect.sleep(working.includes(true) ? CHILD_POLL_INTERVAL : SHELL_POLL_INTERVAL)
      }
    }, (effect, store, run) =>
      effect.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            // A wait the vote ended keeps its mark, so the choice stays on screen while the result is saved.
            if (!commandWaits.get(run.runID)?.ended) return leaveCommandWait(store, run).pipe(Effect.ignore)
            commandWaits.delete(run.runID)
            return Effect.void
          }),
        ),
      ))

    /**
     * A vote for a side that answered and only waits for a background command ends that wait, as the
     * wait limit does: the command runs on and its result is dropped. The side is then saved like any
     * other, and the vote goes on once it is. Changes nothing for any other vote, which `admitVote` judges.
     */
    const endCommandWait = Effect.fn("Arena.endCommandWait")(function* (
      store: Store,
      id: string,
      selected: Vote,
      context: VoteContext | undefined,
    ) {
      if (selected === "tie" || !context?.early) return
      const turn = yield* promise(() => store.turn(id))
      if (!turn || turn.state !== "running" || turn.resolution || turn.pendingChoice) return
      if (startedByOtherAccount(turn) || context.revision !== (turn.decisionRevision ?? 0)) return
      const wait = commandWaits.get(turn.runIDs[selected])
      if (!wait) return
      wait.ended = true
      const deadline = Date.now() + REPLY_SETTLE_TIMEOUT_MS
      while (Date.now() < deadline) {
        const current = yield* promise(() => store.turn(id))
        if (current?.state !== "running" || current.finalizedSides?.includes(selected)) return
        yield* Effect.sleep(Duration.millis(50))
      }
    })

    /**
     * A side that ended with work left cancels it and waits for each cancelled result. Finalization
     * captures Git and the transcript, so a late child would change the worktree after the capture
     * and its result would miss the history.
     */
    const settleChildren = Effect.fn("Arena.settleChildren")(function* (run: SideRuntime) {
      const deadline = Date.now() + CHILD_SETTLE_TIMEOUT_MS
      while (true) {
        const ids = [run.sessionID, ...(yield* descendants(run.sessionID))]
        const working = yield* Effect.forEach(ids, (id) => prompts.working(id))
        if (!working.includes(true)) return
        if (Date.now() >= deadline) {
          yield* Effect.logWarning("Arena child agents did not stop before finalization", { runID: run.runID })
          return
        }
        yield* cancelRun(run.worktree.directory, run.sessionID)
        yield* Effect.sleep(CHILD_POLL_INTERVAL)
      }
    })

    /**
     * A side that goes on without a new message. The loop answers the last user message again, from
     * the last step that finished; a side whose model finished is only joined, so its answer is
     * saved again without asking the model anything.
     */
    function continueSide(run: SideRuntime, stoppedShellIDs: readonly string[] | undefined) {
      if (run.retry?.action === "save") return prompts.join({ sessionID: run.sessionID })
      return prompts.loop({
        sessionID: run.sessionID,
        stoppedShellIDs,
        ...(run.retry?.action === "resume" ? { interruptedBattleID: run.retry.battleID } : {}),
        ...(run.retry?.action === "continue" ? { backgroundWaitAt: run.retry.backgroundWaitAt } : {}),
      })
    }

    // Runs whose contestant was given a goal since they last settled. `settleSide` ends those goals.
    const goalRuns = new Set<string>()
    // Goals set by a steer that may still wait in the queue, by the steer's message ID.
    const queuedGoals = new Map<
      string,
      {
        readonly sessionID: SessionID
        readonly goalID: string
        readonly previous: Goal.State | undefined
        /** Its place among the queued goals. */
        readonly at: number
      }
    >()
    let goalsQueued = 0

    /** Put back the goal each of these steers replaced, for steers the contestant never read. */
    const withdrawGoals = Effect.fnUntraced(function* (messageIDs: readonly string[]) {
      for (const messageID of messageIDs) {
        const queued = queuedGoals.get(messageID)
        if (!queued) continue
        queuedGoals.delete(messageID)
        // Goals queued after this one decide what the goal is now. None may bring this one back when it
        // is withdrawn in turn.
        const later = [...queuedGoals].filter(([, other]) => other.sessionID === queued.sessionID && other.at > queued.at)
        for (const [id, other] of later) {
          if (other.previous?.id === queued.goalID) queuedGoals.set(id, { ...other, previous: queued.previous })
        }
        if (later.length > 0) continue
        yield* prompts.restoreGoal(queued.sessionID, queued.goalID, queued.previous)
      }
    })

    /**
     * Run a command for one side without sending it. Text that is the same in every copy of the
     * project comes from the checkout; the rest can hold paths and shell output, so it comes from the
     * side's own worktree. The model a command names is never used: the draw chose the side's model.
     */
    const expandForSide = Effect.fn("Arena.expandForSide")(function* (
      side: { readonly sessionID: SessionID; readonly worktree: string },
      command: ArenaCommand,
      canonical: string,
    ) {
      if (command.kind === "compact") return undefined
      return yield* inDirectory(
        isPortable(command) ? canonical : side.worktree,
        prompts.expandCommand({ sessionID: side.sessionID, command, goalRounds: BATTLE_GOAL_ROUNDS }),
      )
    })

    /** Make a command's own state change, with its message about to be sent. */
    const commitCommand = Effect.fn("Arena.commitCommand")(function* (
      runID: string,
      sessionID: SessionID,
      expansion: CommandExpansion | undefined,
    ) {
      if (!expansion) return
      if (expansion.goalID) {
        goalRuns.add(runID)
        yield* prompts.holdGoal(sessionID)
      }
      yield* expansion.commit
    })

    /** Keep what a command asked for with the turn, as the checkout would read it, for the judge. */
    const recordInstructions = (
      store: Store,
      turnID: string,
      text: string | undefined,
      worktree: string,
      root: string,
    ) =>
      text === undefined
        ? Effect.void
        : promise(async () => {
            const turn = await store.turn(turnID)
            if (!turn || turn.commandInstructions !== undefined) return
            await store.updateTurn(turnID, { commandInstructions: text.replaceAll(worktree, () => root) })
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not record a command's text", { turnID, cause }),
            ),
          )

    /** Whether Stop, an early vote or the other side's failed setup is ending this side. */
    const sideHalted = (store: Store, run: SideRuntime) =>
      promise(() => store.turn(run.turnID)).pipe(
        Effect.map(
          (turn) => haltingRuns.has(run.runID) || turn?.state === "stopping" || turn?.state === "early_selected",
        ),
      )

    /**
     * Run what prepares a side's prompt, giving up once the side is halted. A command can run for as
     * long as its shell command does, and no cancel reaches it: the session has no prompt yet.
     */
    const unlessHalted = <A, E, R>(halted: Effect.Effect<boolean, Error>, work: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const halt = Effect.gen(function* () {
          while (!(yield* halted)) yield* Effect.sleep(CHILD_POLL_INTERVAL)
        })
        const result = yield* Effect.raceFirst(
          work.pipe(Effect.map((value) => ({ value }))),
          halt.pipe(Effect.as(undefined)),
        )
        return result && !(yield* halted) ? result : undefined
      })

    /**
     * The prompt one side receives: its command expanded, or the prompt itself when it names none.
     * Nothing when the side was halted first.
     */
    const promptForSide = Effect.fn("Arena.promptForSide")(function* (
      store: Store,
      run: SideRuntime,
      prompt: ArenaAttachments.ContestantPrompt,
      turn: TurnDocument | null,
    ) {
      const command = prompt.command
      if (!command) return prompt
      const chat = turn ? yield* promise(() => store.chat(turn.chatID)) : undefined
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found for turn: ${run.turnID}`))
      const canonical = chat.repository.root
      const ready = prompt.expansions?.[run.side]
      const side = { sessionID: run.sessionID, worktree: run.worktree.directory }
      const prepared = yield* unlessHalted(
        sideHalted(store, run),
        Effect.gen(function* () {
          if (ready) return ready
          // The command's files can be among the ignored content still being copied.
          if (!isPortable(command)) {
            yield* Effect.tryPromise({
              try: (signal) => waitForToolExecution(run.sessionID, { toolID: "command", args: {} }, signal),
              catch: error,
            })
          }
          return yield* expandForSide(side, command, canonical)
        }),
      )
      if (!prepared) return undefined
      const expansion = prepared.value
      yield* commitCommand(run.runID, run.sessionID, expansion)
      const expanded = expandedPrompt(prompt, command, expansion, { host: canonical, worktree: side.worktree })
      if (!prompt.replyID)
        yield* recordInstructions(store, run.turnID, expansion?.message?.text, side.worktree, canonical)
      recordSideInputs(
        { rootSessionID: run.sessionID, turnID: run.turnID, side: run.side, worktree: side.worktree },
        expanded,
      )
      return expanded
    })

    const withoutExpansions = ({ expansions: _, ...prompt }: ArenaAttachments.ContestantPrompt) => prompt

    /** A command's message that is not in the side's session: the command still runs, or it was cut off. */
    const unsentPrompt = Effect.fnUntraced(function* (run: RunDocument) {
      const unsent = run.unsentPrompt
      if (!unsent) return undefined
      const sessionID = SessionID.make(run.rootSessionID)
      const [messages, pending] = yield* inDirectory(
        run.worktree,
        Effect.all([sessions.canonicalMessages(sessionID), sessions.pending({ sessionID })]),
      )
      const sent =
        messages.some((message) => message.id === unsent.messageID) ||
        pending.some((entry) => entry.info.id === unsent.messageID)
      return sent ? undefined : unsent
    })

    const runPrompt = Effect.fn("Arena.runPrompt")(function* (
      store: Store,
      run: SideRuntime,
      /** Absent when retrying a failed run, which continues the session without a new message. */
      given: ArenaAttachments.ContestantPrompt | undefined,
      agent: string,
      preservePromptBoundary = false,
    ) {
      const turn = yield* promise(() => store.turn(run.turnID))
      if (turn?.state === "stopping" || turn?.state === "early_selected") return Exit.void
      // A new loop for this run opens its turn to steers again, and no longer carries an earlier
      // decline: only the prompt a decline interrupts may settle because of it.
      closingRuns.delete(run.runID)
      // A save-only retry re-finalizes the same execution. Every new execution gets fresh evidence.
      if (run.retry?.action !== "save")
        yield* promise(() => clearPushReceipt(ArenaContestant.tmpDirectory(run.sessionID)))
      yield* promptDeclines.take(run.runID)
      yield* openShellTurn(run.sessionID)
      const storedRun = yield* promise(() => store.run(run.runID))
      yield* settleAutoAccept(
        storedRun?.autoAccept === true,
        promise(() => store.run(run.runID)).pipe(Effect.map((stored) => stored?.autoAccept === true)),
        (enabled) => inDirectory(run.worktree.directory, permissions.setAutoAccept(run.sessionID, enabled)),
      )
      const startedAt = new Date()
      const unsent = given || !storedRun || run.retry?.action === "save" ? undefined : yield* unsentPrompt(storedRun)
      const prompt = given ?? unsent?.prompt
      const followUp = unsent?.followUp ?? preservePromptBoundary
      const promptMessageID = unsent ? MessageID.make(unsent.messageID) : MessageID.ascending()
      yield* promise(() =>
        store.updateRun(run.runID, {
          startedAt,
          ...(preservePromptBoundary ? {} : { promptMessageID }),
          ...(given?.command && given.command.kind !== "compact"
            ? { unsentPrompt: { messageID: promptMessageID, followUp, prompt: withoutExpansions(given) } }
            : {}),
        }),
      )
      // Beside the prompt, not before it: the record must never delay or fail a side.
      const promptSetup = prompt
        ? yield* captureLoadedSetup(locations, run.worktree.directory).pipe(
            Effect.flatMap((loadedSetup) => promise(() => store.updateRun(run.runID, { loadedSetup }))),
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not record the side's loaded setup", { runID: run.runID, cause }),
            ),
            Effect.forkIn(scope),
          )
        : undefined
      const beforeDispatch = yield* promise(() => store.turn(run.turnID))
      if (beforeDispatch?.state === "stopping" || beforeDispatch?.state === "early_selected") return Exit.void
      if (prompt) yield* allowReading(run.worktree.directory, run.sessionID, prompt.readable)
      recordSideInputs(
        { rootSessionID: run.sessionID, turnID: run.turnID, side: run.side, worktree: run.worktree.directory },
        // A command's parts are recorded once they are expanded (`promptForSide`).
        prompt?.command ? undefined : prompt,
      )
      // Read before the boundary moves: a reply resumes the run its first prompt started.
      const system =
        (yield* startedSystem(run.worktree.directory, run.sessionID, storedRun?.promptMessageID)) ??
        contestantSystemInstruction(run.worktree.directory, isToolExecutionGated(run.sessionID))
      // The failed step may have decided on a retry it never sent; this run's next request is new.
      if (!prompt) forgetScheduledRetry(run.sessionID)
      const resumedChat =
        preservePromptBoundary && !prompt && turn ? yield* promise(() => store.chat(turn.chatID)) : undefined
      const stoppedShellIDs = resumedChat?.shellStops
        ?.filter((stop) => stop.sessionID === run.sessionID)
        .map((stop) => stop.id)
      const work = yield* Effect.service(TurnWork)
      // Stop can finish both cancellation passes while the contestant instance is loading.
      // Check its signal inside that instance, immediately before entering the runner.
      const dispatch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        inDirectory(
          run.worktree.directory,
          Effect.suspend(() => (work && Deferred.isDoneUnsafe(work.stopped) ? Effect.interrupt : effect)),
        )
      const send = (prompt: ArenaAttachments.ContestantPrompt) =>
        prompts.prompt({
          sessionID: run.sessionID,
          messageID: promptMessageID,
          ...(followUp || prompt.metadata
            ? {
                metadata: {
                  ...prompt.metadata,
                  ...(followUp && { arenaFollowUp: run.turnID }),
                  ...(prompt.replyID && { arenaReplyID: prompt.replyID }),
                  ...(prompt.followUpTarget && { arenaFollowUpTarget: prompt.followUpTarget }),
                },
              }
            : {}),
          model: {
            providerID: ProviderV2.ID.make("arena"),
            modelID: ModelV2.ID.make(contestant.id),
          },
          agent: prompt.agent ?? agent,
          variant: "high",
          system,
          parts: prompt.parts,
          ...(prompt.files && { files: prompt.files }),
        })
      // A finished side's compaction changes no answer, so one that fails leaves the result it had.
      const compact = prompts.compact({ sessionID: run.sessionID, wait: true }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Arena could not compact a contestant", { runID: run.runID, cause }),
        ),
        Effect.andThen(prompts.join({ sessionID: run.sessionID })),
      )
      // A retried side goes on with the goal that ended with it.
      if (!prompt && storedRun?.goal && run.retry?.action !== "save") {
        goalRuns.add(run.runID)
        yield* prompts.rearmGoal(run.sessionID)
      }
      // From here the contestant may change files, so a result recorded before is an earlier one.
      // A compaction too: a steer that arrives during it is answered in this run.
      if (hasCurrentResult(storedRun) && storedRun.applicability !== "blocked") {
        yield* promise(() => store.updateRun(run.runID, { applicability: "unknown" }))
      }
      let result = yield* Effect.exit(
        prompt?.command && prompt.command.kind !== "compact"
          ? promptForSide(store, run, prompt, turn).pipe(
              Effect.tap(() =>
                goalRuns.has(run.runID) ? promise(() => store.updateRun(run.runID, { goal: true })) : Effect.void,
              ),
              Effect.flatMap((expanded) =>
                expanded ? dispatch(send(expanded)) : Effect.succeed(undefined),
              ),
            )
          : dispatch(prompt ? (prompt.command ? compact : send(prompt)) : continueSide(run, stoppedShellIDs)),
      )
      const triedSteers = new Set<string>()
      while (true) {
        const steer = interruptingSteers.get(run.runID)
        if (!steer || promptBlocked(result)) {
          // A read that fails here leaves the turn to close, and finalization checks every session.
          const answered = result
          reopenRecovered(run, answered)
          result = yield* withChildWaitLimit(awaitChildren(store, run, answered), {
            runID: run.runID,
            cancel: cancelRun(run.worktree.directory, run.sessionID),
            paused: waitsOutsideModel(run),
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Arena could not check a contestant's child agents", { runID: run.runID, cause }).pipe(
                Effect.as(answered),
              ),
            ),
          )
          // Neither a queued steer nor Send now may start another step after a content filter.
          const blocked = promptBlocked(result)
          if (blocked) interruptingSteers.delete(run.runID)
          else if (interruptingSteers.has(run.runID)) continue
          // The runner's last boundary check and its idle transition are not one step, so a steer can
          // arrive just as the answer ends. Close the turn only when no steer waits and no runner
          // works; otherwise answer the steer here, in the fiber that owns finalization, as 1.x's
          // loop answered a user message written before it ended.
          // A dismissed question ends the prompt with an interrupt, but the side settled on the user's
          // answer like a finished one: a steer that waited on the question is answered, not filed
          // unanswered (#296). Settlement still takes the decline if nothing was waiting.
          const declined =
            Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause) && (yield* promptDeclines.has(run.runID))
          const late = yield* closeTurn(store, run, (Exit.isSuccess(result) || declined) && !blocked, triedSteers)
          if (!late) break
          result = yield* Effect.exit(inDirectory(run.worktree.directory, prompts.loop({ sessionID: run.sessionID })))
          continue
        }
        interruptingSteers.delete(run.runID)
        const current = yield* promise(() => store.turn(run.turnID))
        // Stop and early vote own cancellation. Let the normal stopped-side path settle instead of
        // reviving a queued message after the battle has left the running state.
        if (current?.state !== "running") break
        yield* openShellTurn(run.sessionID)
        // Resume even when this result does not look aborted. The cancel leaves the session idle
        // at once, so the steer's own reply can start the next loop first, and this result is then
        // that loop's unfinished message. prompts.loop joins a running loop and returns at once
        // when nothing is left to answer.
        result = yield* Effect.exit(inDirectory(run.worktree.directory, prompts.loop({ sessionID: run.sessionID })))
      }
      if (Exit.isSuccess(result) && result.value?.info.role === "assistant") {
        const env = previewEnvironment(run.worktree.directory)
        yield* Effect.forEach(
          result.value.parts,
          (part) => {
            const localized = localizeArenaPreviewUrls(part, env)
            return localized === part ? Effect.void : sessions.updatePart(localized)
          },
          { discard: true },
        )
      }
      yield* promise(() => store.updateRun(run.runID, { completedAt: new Date() }))
      if (Exit.isSuccess(result)) yield* promise(() => store.updateRun(run.runID, { unsentPrompt: null }))
      // A read can add a folder's AGENTS.md mid-turn, after the prompt-time record was taken.
      yield* Effect.gen(function* () {
        // A turn can end before the prompt's record is written, which would then replace this one.
        if (promptSetup) yield* Fiber.await(promptSetup)
        const stored = yield* promise(() => store.run(run.runID))
        if (!stored?.loadedSetup) return
        const messages = yield* Effect.forEach([stored.rootSessionID, ...stored.descendantSessionIDs], (sessionID) =>
          inDirectory(run.worktree.directory, sessions.canonicalMessages(SessionID.make(sessionID))),
        )
        const next = withTurnInstructions(stored.loadedSetup, turnInstructions(run.worktree.directory, messages.flat()))
        if (next !== stored.loadedSetup) yield* promise(() => store.updateRun(run.runID, { loadedSetup: next }))
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not record the side's turn instructions", { runID: run.runID, cause }),
        ),
      )
      yield* settleChildren(run).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Arena could not stop a contestant's child agents", { runID: run.runID, cause }),
        ),
      )
      ArenaPrivacy.clearDiscardedMessages(run.sessionID)
      return result
    })

    /**
     * A step that fails without a retry ends the run: a content filter, or any failure the retry
     * policy gives up on. A steer queued behind that step must not start another step, but Core's
     * runner starts a new execution for it as soon as the failed drain ends, which is before this
     * run's prompt returns. So before Core settles the failure (the proxy for a filter, the final
     * retry decision for the rest), close the run to new steers and deliver the queued ones as
     * unanswered messages, as Stop leaves them. A drain with nothing in the inbox ends without a
     * model request, and a Retry answers the delivered steer from the thread.
     *
     * A failed `/compact` ends no run: Core drops the summary and goes on to the queued steers, so
     * they stay queued and the run stays open.
     */
    const keepFailedSteers = (run: SideRuntime) =>
      steerGates
        .withLock(run.runID)(
          Effect.gen(function* () {
            if (yield* inDirectory(run.worktree.directory, sessions.compactingOnRequest(run.sessionID))) return
            closingRuns.add(run.runID)
            yield* inDirectory(run.worktree.directory, sessions.deliverPending(run.sessionID))
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not hold a failed contestant's queued steers", {
              runID: run.runID,
              cause,
            }),
          ),
        )

    const watchRunFailure = <A, E, R>(run: SideRuntime, effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
        const release = onRunFailure(run.sessionID, () => runPromise(keepFailedSteers(run)))
        return yield* effect.pipe(Effect.ensuring(Effect.sync(release)))
      })

    /**
     * Save a side, waiting for disk space when the disk is full, or for the user's program that has
     * one of the side's files open, rather than losing the result: the contestant's work is still in
     * its worktree, and finalize moves the side's refs on from whatever an earlier attempt wrote. The
     * battle shows what it waits for (`waitingForDiskSince`, the run's `waitingForFile`) and goes on
     * by itself once a save goes through. A stop, a resolution or a discard ends the wait, and the
     * side then fails as it did before.
     */
    const finalizeWhenPossible = Effect.fn("Arena.finalizeWhenPossible")(function* <A, E>(
      store: Store,
      turn: TurnDocument,
      run: SideRuntime,
      attempt: () => Effect.Effect<A, E>,
    ) {
      let outcome = yield* Effect.exit(attempt())
      let waiting = false
      let shown: FileHeldError | undefined
      let polls = 0
      while (Exit.isFailure(outcome)) {
        const failure = Cause.squash(outcome.cause)
        const held = failure instanceof FileHeldError ? failure : undefined
        if (!held && !ArenaDiskSpace.isDiskFull(Cause.pretty(outcome.cause))) break
        const latest = yield* promise(() => store.turn(turn._id)).pipe(Effect.orElseSucceed(() => undefined))
        if (
          latest &&
          (latest.resolution !== undefined || latest.state === "stopping" || latest.state === "discarded")
        ) {
          break
        }
        if (held) {
          const { file, program } = held
          if (shown?.file !== file || shown.program !== program) {
            yield* Effect.logWarning("Arena is waiting for a program to close a side's file", {
              turnID: turn._id,
              runID: run.runID,
              file,
              program,
            })
            yield* promise(() => store.updateRun(run.runID, { waitingForFile: { file, program } })).pipe(Effect.ignore)
          }
          shown = held
          yield* Effect.sleep("1 second")
          polls++
          if (yield* Effect.promise(() => stillHeld(run.worktree.directory, held, polls % 10 === 0))) continue
          outcome = yield* Effect.exit(attempt())
          continue
        }
        if (!waiting) {
          waiting = true
          yield* Effect.logWarning("Arena is waiting for disk space to save a battle", {
            turnID: turn._id,
            cause: Cause.pretty(outcome.cause),
          })
          // The store may be on the same full disk; the battle's own state still says it waits.
          yield* promise(() => store.updateTurn(turn._id, { waitingForDiskSince: new Date() })).pipe(Effect.ignore)
        }
        yield* Effect.sleep(Duration.millis(ArenaDiskSpace.diskRetryMs()))
        outcome = yield* Effect.exit(attempt())
      }
      if (waiting) {
        yield* promise(() => store.updateTurn(turn._id, { waitingForDiskSince: null })).pipe(Effect.ignore)
        if (Exit.isSuccess(outcome))
          yield* Effect.logInfo("Arena saved a battle once disk space returned", { turnID: turn._id })
      }
      // Left set by an engine that quits while it waits, which tells the next one to save again.
      if (shown) {
        yield* promise(() => store.updateRun(run.runID, { waitingForFile: null })).pipe(Effect.ignore)
        if (Exit.isSuccess(outcome))
          yield* Effect.logInfo("Arena saved a side once its file was closed", { turnID: turn._id, runID: run.runID })
      }
      return outcome
    })

    // However the side ended, its goal ends with it: nothing may continue it while the battle waits
    // for a vote, and the chat takes the winner's messages, not its goal.
    const endSideGoal = (run: SideRuntime) =>
      Effect.suspend(() => {
        if (!goalRuns.delete(run.runID)) return Effect.void
        for (const [messageID, queued] of queuedGoals)
          if (queued.sessionID === run.sessionID) queuedGoals.delete(messageID)
        return prompts.endGoal(run.sessionID, ArenaGoal.SIDE_ENDED)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not end a contestant's goal", { runID: run.runID, cause }),
        ),
      )

    const settleSide = Effect.fn("Arena.settleSide")(function* (
      store: Store,
      turn: TurnDocument,
      run: SideRuntime,
      prompt: ArenaAttachments.ContestantPrompt | undefined,
      agent: string,
      preservePromptBoundary = false,
      environmentSettled: Effect.Effect<void> = Effect.void,
      stoppedBySibling: () => boolean = () => false,
    ) {
      const settled = Deferred.makeUnsafe<void>()
      activePrompts.set(run.runID, settled)
      const promptExit = yield* watchRunFailure(run, runPrompt(store, run, prompt, agent, preservePromptBoundary)).pipe(
        Effect.ensuring(closeShellTurn(run.sessionID, Effect.succeed(false))),
        Effect.ensuring(endSideGoal(run)),
        Effect.ensuring(
          Effect.sync(() => {
            activePrompts.delete(run.runID)
            Deferred.doneUnsafe(settled, Exit.void)
          }),
        ),
      )
      return yield* settlePromptExit(store, turn, run, promptExit, environmentSettled, stoppedBySibling)
    })

    /**
     * Whether a folder runs a command of its own, which closing the folder would end. Commands live in
     * the process daemon, which outlives the folder, except where there is none or it could not be
     * started or reached: the folder starts them itself then, on any platform.
     */
    const hostsRunningCommands = (directory: string) =>
      inDirectory(
        directory,
        Effect.gen(function* () {
          return yield* (yield* Shell.Service).hostsRunning()
        }),
      )

    /**
     * Close a finished side's folder, which ends the MCP and language servers it started: they would
     * otherwise run until the vote. A reply opens the folder again. This runs before the side is marked
     * finalized, which a reply waits for, so the two never meet. The side's own commands, such as its
     * dev server, live in the process daemon and run on; one the folder had to start itself keeps it open.
     */
    const releaseFinishedSide = Effect.fn("Arena.releaseFinishedSide")(
      function* (run: SideRuntime) {
        const directory = run.worktree.directory
        if (!(yield* instances.loaded(directory))) return
        if (yield* hostsRunningCommands(directory)) return
        // The folder stops taking work at once; a server slow to exit must not hold up the vote.
        const closing = yield* instances.disposeDirectory(directory, { keepShells: true }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not release a finished side's folder", { runID: run.runID, cause }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        )
        yield* Fiber.join(closing).pipe(Effect.timeoutOption(Duration.millis(500)))
      },
      Effect.catchCause((cause) => Effect.logWarning("Arena could not release a finished side", { cause })),
    )

    const settleExit = Effect.fn("Arena.settlePromptExit")(function* (
      store: Store,
      turn: TurnDocument,
      run: SideRuntime,
      promptExit: Exit.Exit<SessionV1.WithParts | void, unknown>,
      environmentSettled: Effect.Effect<void> = Effect.void,
      /** The battle stopped this side because the other side's environment setup failed. */
      stoppedBySibling: () => boolean = () => false,
    ) {
      // Finalization writes Git state too. Even a tool-free answer must wait until the slot's
      // verification has finished observing the frozen tree.
      yield* environmentSettled
      const current = yield* promise(() => store.turn(turn._id))
      const halted = current?.state === "stopping" || current?.state === "early_selected"
      const storedRun = halted ? yield* promise(() => store.run(run.runID)) : undefined
      const haltedAt = halted ? current.transitionTimestamps?.[current.state] : undefined
      // A prompt that failed or finished cleanly before the stop took effect settled on its own:
      // the side keeps that outcome instead of being overwritten as "Stopped". A stream that dies
      // while the stop tears it down ends after it.
      const failedFirst =
        halted &&
        failedBeforeHalt({
          failed: promptFailed(promptExit),
          haltedAt,
          endedAt: storedRun?.completedAt,
        })
      const completedFirst =
        halted &&
        completedBeforeHalt({
          completed: promptCompleted(promptExit),
          haltedAt,
          endedAt: storedRun?.completedAt,
        })
      const stopped = (halted && !failedFirst && !completedFirst) || stoppedBySibling()
      // The user declined this run's question or permission, and Core ends that prompt with an
      // interrupt instead of an assistant. The run settled on the user's answer: it is complete,
      // and only an interrupt that decline caused may read that way — a stop or a restart reaches
      // finalization through its own state above.
      const mainRequestDeclined = yield* promptDeclines.take(run.runID)
      const declined =
        !stopped && mainRequestDeclined && Exit.isFailure(promptExit) && Cause.hasInterruptsOnly(promptExit.cause)
      // A steer still queued when the run was cut off stays in the thread as an unanswered message,
      // as in 1.x, and goes with this side's history if it is kept. Left in Core's inbox it would
      // vanish from the thread, and the next resume of this session would deliver it. A finished
      // run closed its turn with none waiting, so for it this only keeps the thread and the kept
      // history in step. A step that failed without a retry delivered its queue when it failed
      // (`keepFailedSteers`). A failure that never reached the retry decision keeps its queue for
      // Retry, unless the battle halted: it then has no Retry, also when it failed before the stop.
      // A declined run finishes like a successful run, so its queue goes with its history too.
      if (stopped || halted || declined || Exit.isSuccess(promptExit)) {
        yield* inDirectory(run.worktree.directory, sessions.deliverPending(run.sessionID)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not keep a contestant's queued steers", {
              runID: run.runID,
              cause,
            }),
          ),
        )
      }
      const outcome = yield* finalizeWhenPossible(store, turn, run, () =>
        finalizeSide(store, turn, run, promptExit, stopped, undefined, declined),
      )
      // The run's state now routes a reply, so the closing mark has done its job.
      closingRuns.delete(run.runID)
      yield* releaseFinishedSide(run)
      if (Exit.isSuccess(outcome)) {
        const settled = yield* promise(() => store.run(run.runID))
        const selectable =
          !stopped &&
          settled?.runState === "complete" &&
          settled.archiveComplete === true &&
          !!settled.finalCommit &&
          !!settled.finalTree &&
          !!settled.permanentRef
        yield* promise(() => store.updateRun(run.runID, { selectable, finalizedAt: new Date() }))
        yield* promise(() =>
          store.markRunFinalized({
            turnID: turn._id,
            side: run.side,
            selectable,
            at: new Date(),
          }),
        )
        return outcome
      }
      const detail = finalizationErrorDetail(outcome.cause)
      // The side's own failure was recorded before Git ran. The save's is recorded without it, too.
      const recorded = yield* promise(() => store.run(run.runID)).pipe(Effect.orElseSucceed(() => undefined))
      const failedRunState = stopped ? "stopped" : "error"
      yield* promise(() =>
        store.updateRun(run.runID, {
          runState: failedRunState,
          durationMs: null,
          selectable: false,
          error: `${RESULT_NOT_SAVED_MESSAGE}\n${detail}`,
          ...(recorded?.failure && recorded.error ? { errorBeforeSave: recorded.error } : {}),
          // When the contestant finished. What the save then waited for is not time it worked.
          completedAt: recorded?.completedAt ?? new Date(),
        }),
      )
      const archived = yield* Effect.exit(
        trackOperation(store, turn._id, "archiving_transcripts", archive(store, turn, run, failedRunState, detail)),
      )
      if (Exit.isSuccess(archived)) {
        yield* promise(() => store.updateRun(run.runID, { selectable: false, finalizedAt: new Date() }))
        yield* promise(() =>
          store.markRunFinalized({
            turnID: turn._id,
            side: run.side,
            selectable: false,
            at: new Date(),
          }),
        )
      }
      return outcome
    })
    // Every settle path drops the run's model-timeout state, even when a read before finalizing fails.
    const settlePromptExit = (...args: Parameters<typeof settleExit>) =>
      withIdleCleanup(args[2].sessionID, settleExit(...args))

    // A session runner is registered against the instance that dispatched its prompt, which is
    // always the contestant's worktree. Cancelling from any other instance finds no runner and
    // silently does nothing, leaving the contestant running to completion.
    const cancelRun = Effect.fn("Arena.cancelRun")(function* (
      directory: string,
      sessionID: SessionID,
      options?: CancelOptions,
    ) {
      yield* closeShellTurn(sessionID, Effect.succeed(false))
      const children = yield* descendants(sessionID)
      // Before the cancel, whose results would wake the parents. Whoever cancels decides what runs
      // next: nothing after Stop and early selection, and the steer's own loop after Send now.
      yield* prompts.holdChildResults([sessionID, ...children])
      yield* Effect.all(
        [
          inDirectory(directory, prompts.cancel(sessionID, options)),
          inDirectory(
            directory,
            Effect.forEach(children, (id) => prompts.cancel(id, options), { discard: true }),
          ),
        ],
        { concurrency: 2, discard: true },
      )
      // A cancel during a retry wait drops that retry. Whatever runs next (a Send now steer's loop, a
      // resume) is a new request. Cleared here, not before the next loop: by then the steer's own
      // prompt may already be running and have decided on a retry of its own.
      for (const id of [sessionID, ...children]) forgetScheduledRetry(id)
    })

    const cancelUntilSettled = Effect.fn("Arena.cancelUntilSettled")(function* (
      store: Store,
      runID: string,
      sessionID: SessionID,
      directory: string,
    ) {
      haltingRuns.add(runID)
      yield* Effect.gen(function* () {
        while (true) {
          const current = yield* promise(() => store.run(runID))
          if (!current || current.runState !== "pending") return
          yield* cancelRun(directory, sessionID)
          yield* Effect.sleep(Duration.millis(25))
        }
      }).pipe(Effect.ensuring(Effect.sync(() => haltingRuns.delete(runID))))
    })

    const interruptSteer = Effect.fn("Arena.interruptSteer")(function* (runID: string, expectedMessageID: string) {
      const store = yield* available()
      const run = yield* runForReply(store, runID)
      if (run.runState !== "pending") {
        return yield* Effect.fail(new Error("Arena steer is no longer running"))
      }
      if (discardingSteers.has(runID)) {
        return yield* Effect.fail(new Error("Arena steer mutation is already in progress"))
      }
      const sessionID = SessionID.make(run.rootSessionID)
      const existing = interruptingSteers.get(runID)
      if (existing) {
        if (existing.messageID !== expectedMessageID) {
          return yield* Effect.fail(new Error("Arena steer interruption is already targeting another message"))
        }
        const turn = yield* promise(() => store.turn(run.turnID))
        if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${run.turnID}`))
        return yield* respond(store, turn.chatID, true)
      }
      const status = yield* inDirectory(run.worktree, statuses.get(sessionID))
      if (status.type === "idle") {
        return yield* Effect.fail(new Error("Arena contestant is no longer running"))
      }
      // A steer of this run follows its prompt, so the read can start there.
      const messages = yield* inDirectory(run.worktree, steerTranscript(sessionID, run.promptMessageID))
      const expectedIndex = messages.findIndex(
        (message) => message.info.id === expectedMessageID && message.info.role === "user",
      )
      if (expectedIndex < 0) {
        return yield* Effect.fail(new Error("Arena pending steer message was not found"))
      }
      const later = messages.slice(expectedIndex + 1)
      const consumesExpected = later.some((message) => {
        if (message.info.role !== "assistant" || !message.info.parentID) return false
        const parentID = message.info.parentID
        const parentIndex = messages.findIndex((candidate) => candidate.info.id === parentID)
        return parentIndex >= expectedIndex
      })
      if (consumesExpected) {
        return yield* Effect.fail(new SteerDeliveredError())
      }
      // A background subagent's result arrives as a user message of synthetic text only. It goes
      // out with the steer, so it does not make the steer stale.
      if (
        later.some(
          (message) =>
            message.info.role === "user" && !message.parts.every((part) => "synthetic" in part && part.synthetic),
        )
      ) {
        return yield* Effect.fail(new Error("Arena pending steer is not the latest queued message"))
      }
      interruptingSteers.set(runID, { messageID: expectedMessageID })
      const cancelled = yield* Effect.exit(cancelRun(run.worktree, sessionID))
      if (Exit.isFailure(cancelled)) {
        if (interruptingSteers.get(runID)?.messageID === expectedMessageID) interruptingSteers.delete(runID)
        return yield* Effect.failCause(cancelled.cause)
      }
      // The cancel withdraws every question and permission request, and Core drops an interrupted
      // permission without an event. The run goes on working, so its clock must not stay held.
      yield* promise(() => store.endUserWaits(runID, new Date()))
      const turn = yield* promise(() => store.turn(run.turnID))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${run.turnID}`))
      return yield* respond(store, turn.chatID, true)
    })

    const discardSteer = Effect.fn("Arena.discardSteer")(function* (
      runID: string,
      expectedMessageIDs: readonly string[],
    ) {
      const store = yield* available()
      const run = yield* runForReply(store, runID)
      if (run.runState !== "pending") {
        return yield* Effect.fail(new Error("Arena steer is no longer running"))
      }
      if (interruptingSteers.has(runID) || discardingSteers.has(runID)) {
        return yield* Effect.fail(new Error("Arena steer mutation is already in progress"))
      }
      const sessionID = SessionID.make(run.rootSessionID)
      discardingSteers.add(runID)
      if (!ArenaPrivacy.reserveDiscard(sessionID, expectedMessageIDs)) {
        discardingSteers.delete(runID)
        return yield* Effect.fail(new Error("Arena pending steer is already consumed or being discarded"))
      }
      return yield* Effect.gen(function* () {
        const turn = yield* promise(() => store.turn(run.turnID))
        if (!turn || turn.state !== "running") {
          return yield* Effect.fail(new Error("Arena steer is no longer running"))
        }
        if (
          expectedMessageIDs.length === 0 ||
          expectedMessageIDs.some((messageID) => messageID.length === 0) ||
          new Set(expectedMessageIDs).size !== expectedMessageIDs.length
        ) {
          return yield* Effect.fail(new Error("Arena pending steer message IDs must be unique and nonempty"))
        }
        const status = yield* inDirectory(run.worktree, statuses.get(sessionID))
        if (status.type === "idle") {
          return yield* Effect.fail(new Error("Arena contestant is no longer running"))
        }
        const messages = yield* inDirectory(run.worktree, steerTranscript(sessionID, run.promptMessageID))
        const boundaryIndex = run.promptMessageID
          ? messages.findIndex((message) => message.info.id === run.promptMessageID)
          : -1
        if (boundaryIndex < 0) {
          return yield* Effect.fail(new Error("Arena contestant prompt boundary was not found"))
        }
        const assistants = messages.flatMap((message, index) =>
          message.info.role === "assistant" && message.info.parentID
            ? [{ index, parentID: message.info.parentID }]
            : [],
        )
        for (const expectedMessageID of expectedMessageIDs) {
          const index = messages.findIndex((message) => message.info.id === expectedMessageID)
          const message = messages[index]
          if (!message || message.info.role !== "user" || index <= boundaryIndex) {
            return yield* Effect.fail(new Error("Arena pending steer message was not found"))
          }
          if (
            assistants.some((assistant) => {
              const parentIndex = messages.findIndex((candidate) => candidate.info.id === assistant.parentID)
              return assistant.index > index && parentIndex >= index
            })
          ) {
            return yield* Effect.fail(new SteerDeliveredError())
          }
        }
        // Only a steer still in Core's inbox can be withdrawn, and the messages go together or not
        // at all. Cancelling fails once the runner has delivered one, instead of deleting a message
        // the model already read.
        yield* inDirectory(
          run.worktree,
          sessions.cancelPending({ sessionID, messageIDs: expectedMessageIDs.map((id) => MessageID.make(id)) }),
        )
        yield* withdrawGoals(expectedMessageIDs)
        return yield* respond(store, turn.chatID, true)
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            discardingSteers.delete(runID)
            if (Exit.isFailure(exit)) {
              ArenaPrivacy.releaseDiscard(sessionID, expectedMessageIDs)
            }
          }),
        ),
      )
    })

    /** What the contestants were given beside the user's words. A side can add its command's text later. */
    const attachedForJudge = Effect.fnUntraced(function* (store: Store, turn: TurnDocument) {
      const attachments = ArenaAttachments.describeForJudge(turn.userAttachments)
      if (!parseCommand(turn.userPrompt)) return attachments
      const current = yield* promise(() => store.turn(turn._id)).pipe(Effect.orElseSucceed(() => undefined))
      const instructions = describeCommandForJudge(turn.userPrompt, current?.commandInstructions)
      return [attachments, instructions].filter(Boolean).join("\n") || undefined
    })

    const startUtility = Effect.fn("Arena.startUtility")(function* (
      store: Store,
      turn: TurnDocument,
      a: ComparisonSide,
      b: ComparisonSide,
      canonical: string,
      /** Completed once the summary's Git step ends, whether it succeeded or not. */
      compared?: Deferred.Deferred<void>,
    ) {
      // The control plane scopes a summary by the account that drew the pair, so another account's
      // battle gets none here. That account can retry it (`retryComparison`).
      if (startedByOtherAccount(turn)) return
      const gitDone = compared ? Deferred.succeed(compared, undefined) : Effect.void
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const finished = (side: Side) => runs.find((run) => run._id === turn.runIDs[side])?.runState === "complete"
      // A failed side leaves nothing to weigh the other side against, so only a battle both sides
      // finished pays for a report. The first turn still asks for the chat's name.
      if (!finished("a") || !finished("b")) {
        yield* promise(() => store.updateTurn(turn._id, { comparisonState: "skipped" }))
        const commits = {
          canonical,
          baseCommit: turn.frozenBaseSHA,
          aCommit: a.result.finalCommit,
          bCommit: b.result.finalCommit,
        }
        const trees = yield* withGit(comparisonTrees(commits)).pipe(Effect.ensuring(gitDone), Effect.mapError(error))
        const attached = yield* attachedForJudge(store, turn)
        const skipped = yield* promise(() =>
          skipComparison({
            turnID: turn._id,
            turnIndex: turn.turnIndex,
            userPrompt: turn.userPrompt,
            userAttachments: attached,
            baseCommit: commits.baseCommit,
            aCommit: commits.aCommit,
            bCommit: commits.bCommit,
            baseTree: trees.base,
            aTree: trees.a,
            bTree: trees.b,
            artifactIDs: [a.artifactID, b.artifactID],
          }),
        )
        yield* promise(() => store.saveSkippedComparison(skipped))
        return
      }
      yield* promise(() => store.updateTurn(turn._id, { comparisonState: "running" }))
      // Where each side's changes start: the base, or an older commit for a side that moved to a
      // branch whose history leaves the base's (`FinalizedResult.changesFrom`).
      const startOf = (side: Side, commit: string) => {
        const run = runs.find((item) => item._id === turn.runIDs[side])
        return run?.changesFrom && run.finalCommit === commit && run.changesFrom !== turn.frozenBaseSHA
          ? run.changesFrom
          : undefined
      }
      const aFrom = startOf("a", a.result.finalCommit)
      const bFrom = startOf("b", b.result.finalCommit)
      const evidence = yield* withGit(
        compare({
          canonical,
          baseCommit: turn.frozenBaseSHA,
          aCommit: a.result.finalCommit,
          bCommit: b.result.finalCommit,
          ...(aFrom ? { aFrom } : {}),
          ...(bFrom ? { bFrom } : {}),
        }),
      ).pipe(Effect.ensuring(gitDone), Effect.mapError(error))
      const patchArtifacts = [
        { id: `${turn._id}|comparison-base-to-a`, patch: evidence.baseToA },
        { id: `${turn._id}|comparison-base-to-b`, patch: evidence.baseToB },
        { id: `${turn._id}|comparison-a-to-b`, patch: evidence.patch },
      ] as const
      yield* Effect.forEach(
        patchArtifacts,
        (artifact) =>
          promise(() =>
            store.storeArtifact({
              _id: artifact.id,
              turnID: turn._id,
              kind: "patch",
              mimeType: "text/x-diff",
              encoding: "utf8",
              compression: "none",
              data: encoder.encode(artifact.patch),
              createdAt: new Date(),
            }),
          ),
        { concurrency: 3, discard: true },
      )
      // What the chat changed before this turn. A contestant's text can recap that work as its own,
      // so the report is told which files it covers. Best effort: the report never waits on it.
      const earlierFiles =
        turn.turnIndex > 0
          ? yield* promise(() => store.turnsForChat(turn.chatID)).pipe(
              Effect.flatMap(([first]) =>
                first && first._id !== turn._id
                  ? withGit(changedBetweenBases({ canonical, from: first.frozenBaseSHA, to: turn.frozenBaseSHA }))
                  : Effect.succeed<string[]>([]),
              ),
              Effect.catch(() => Effect.succeed<string[]>([])),
            )
          : []
      // What the base gained since a side's older start. That side's result lacks it because of
      // where it started, not because it edited those files. Best effort, like the earlier files.
      const gainedSince = (from: string | undefined) =>
        from
          ? withGit(changedBetweenBases({ canonical, from, to: turn.frozenBaseSHA })).pipe(
              Effect.catch(() => Effect.succeed<string[]>([])),
            )
          : Effect.succeed<string[]>([])
      const [behindA, behindB] = yield* Effect.all([gainedSince(aFrom), gainedSince(bFrom)])
      const attached = yield* attachedForJudge(store, turn)
      const comparison = yield* promise(() =>
        generateComparison({
          store,
          turnID: turn._id,
          turnIndex: turn.turnIndex,
          userPrompt: turn.userPrompt,
          userAttachments: attached,
          earlierFiles,
          ...(aFrom ? { olderStartA: behindA } : {}),
          ...(bFrom ? { olderStartB: behindB } : {}),
          baseCommit: turn.frozenBaseSHA,
          aCommit: a.result.finalCommit,
          bCommit: b.result.finalCommit,
          files: evidence.fileFacts,
          aToB: evidence.patch,
          aToBTruncated: evidence.truncated,
          baseTree: evidence.baseTree,
          aTree: evidence.aTree,
          bTree: evidence.bTree,
          baseToA: evidence.baseToA,
          baseToATruncated: evidence.baseToATruncated,
          baseToB: evidence.baseToB,
          baseToBTruncated: evidence.baseToBTruncated,
          sideA: a,
          sideB: b,
          hidden: hiddenFromJudge(turn),
          artifactIDs: [a.artifactID, b.artifactID, ...patchArtifacts.map((artifact) => artifact.id)],
        }),
      )
      // The service refuses a report for a battle it already holds as discarded. That failure is
      // nobody's to retry, so the battle reads as one with no report.
      const latest = yield* promise(() => store.turn(turn._id))
      const discarded = latest?.resolution?.kind === "stopped" && latest.resolution.resolution === "discard"
      yield* promise(() =>
        store.updateTurn(turn._id, {
          comparisonState: comparison.state === "complete" ? "complete" : discarded ? "skipped" : "failed",
          comparisonID: comparison._id,
        }),
      )
    })

    const finalizeReadyTurn = Effect.fn("Arena.finalizeReadyTurn")(function* (
      store: Store,
      turn: TurnDocument,
      canonical: string,
    ) {
      yield* awaitRecorder(turn._id)
      const current = yield* promise(() => store.turn(turn._id))
      if (current?.resolution?.kind === "early" && current.appliedSide) {
        return yield* promote(store, current, current.appliedSide)
      }
      const claimed = yield* promise(() => store.claimTurnFinalization(turn._id))
      if (claimed.claimed) return yield* openVote(store, turn, canonical)
      // The original pair and a resumed side settle separately. Wait for both results.
      if (claimed.turn.state === "stopping" && claimed.turn.finalizedSides?.length === 2) {
        const settled = yield* promise(() =>
          store.claimTransition(turn._id, "stopping", "awaiting_stop_resolution"),
        ).pipe(
          Effect.catch((cause) =>
            promise(() => store.turn(turn._id)).pipe(
              Effect.flatMap((latest) =>
                latest && latest.state !== "stopping" ? Effect.succeed(undefined) : Effect.fail(cause),
              ),
            ),
          ),
        )
        if (settled?.claimed) yield* cancelStopWatchdog(turn._id)
      }
    })

    // Keep the accepted reveal in memory across finalization. Only the opaque choice goes on disk.
    const waitingReveals = new Map<string, Awaited<ReturnType<typeof resolvedPlacement>>>()
    const finishPendingChoice = Effect.fnUntraced(function* (turn: TurnDocument) {
      if (!turn.pendingChoice?.waitingForResults) return
      // Use the ordinary recovery path under the decision lock. On failure the marker
      // remains, so the voter can retry saving this choice without reopening the ballot.
      yield* retryResolutionImpl(turn._id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not finish an early choice", { turnID: turn._id, cause }),
        ),
        Effect.interruptible,
        Effect.forkIn(scope),
      )
    })

    /** Take a finalizing turn whose sides have all settled to the vote, and start its comparison. */
    const openVote = Effect.fn("Arena.openVote")(function* (store: Store, turn: TurnDocument, canonical: string) {
      const inputs = yield* Effect.all([comparisonInput(store, turn, "a"), comparisonInput(store, turn, "b")]).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* promise(() => store.updateTurn(turn._id, { comparisonState: "failed" }))
            yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
            yield* finishPendingChoice(yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution")))
            yield* Effect.logError("Arena finalization input failed", { turnID: turn._id, cause })
            return null
          }),
        ),
      )
      if (!inputs) return
      yield* finishPendingChoice(yield* promise(() => store.transitionTurn(turn._id, "awaiting_vote")))
      // A final response can spend the last dollar without another model call to refuse. Both
      // follow-up allowances are checked, one after the other, so the second sees the first's refusal.
      // Voting remains available while the account check runs or the control plane is offline.
      // Another account's battle skips it: a reply checks its own allowance when it is sent.
      yield* Effect.forEach(
        startedByOtherAccount(turn) ? [] : (["one", "both"] as const),
        (target) =>
          promise(async () => {
            const limit = await checkBattleReply(turn._id, target)
            if (limit) await store.recordBattleLimit(turn._id, limit, target)
          }),
        { discard: true },
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not refresh the battle allowance", { turnID: turn._id, cause }),
        ),
        Effect.forkIn(scope),
      )
      // The next battle's worktrees are copied once the summary's Git step is done: on a slow
      // Windows disk, copying them alongside it held that step past its limit.
      const compared = yield* Deferred.make<void>()
      yield* startUtility(store, turn, inputs[0], inputs[1], canonical, compared).pipe(
        Effect.ensuring(Deferred.succeed(compared, undefined)),
        Effect.catchCause((cause) =>
          promise(() =>
            store.updateTurn(turn._id, {
              comparisonState: "failed",
              comparisonID: undefined,
            }),
          ).pipe(Effect.andThen(Effect.logWarning("Arena comparison failed", { turnID: turn._id, cause }))),
        ),
        Effect.forkIn(scope),
      )
      yield* forkSpareSlot(store, turn, canonical, Deferred.await(compared))
      yield* forkProjectSpares(store, turn, Deferred.await(compared))
    })

    /**
     * Each resolved turn's winning run with the canonical messages its graft wrote, so a copied
     * message is retargeted from the port bank and preview URLs of the run that wrote it.
     */
    const historicalEnvironmentsForChat = Effect.fn("Arena.historicalEnvironmentsForChat")(function* (
      store: Store,
      chatID: string,
    ) {
      const [turns, runs] = yield* promise(() => Promise.all([store.turnsForChat(chatID), store.runsForChat(chatID)]))
      return arenaTurnEnvironments(turns, runs)
    })

    /** Sessions forked at warm-up that no turn will ever use. */
    const disposeWarmSessions = (ids: readonly (string | undefined)[]) =>
      Effect.forEach(
        ids.flatMap((id) => (id ? [id] : [])),
        (id) => sessions.remove(SessionID.make(id)).pipe(Effect.ignore),
        { discard: true },
      )

    /**
     * Warm slots of these records that no run took over. A slot a send used became that run's
     * worktree, and its forked session became the run's own; only the rest may be removed.
     */
    const unusedWarmSlots = (records: readonly WarmPreparation[], runs: readonly RunDocument[]) => {
      const runPaths = new Set(runs.map((run) => run.worktree))
      const runSessions = new Set(runs.map((run) => run.rootSessionID))
      return records.flatMap((preparation) =>
        Object.values(preparation.worktrees).flatMap((slot) =>
          slot && !runPaths.has(slot.directory)
            ? [
                {
                  ...slot,
                  forkedSessionID: runSessions.has(slot.forkedSessionID ?? "") ? undefined : slot.forkedSessionID,
                },
              ]
            : [],
        ),
      )
    }

    /**
     * Whether the session forked at warm-up is the one this send can prompt. Everything the fork
     * copied has to be unchanged: the canonical session and its transcript, the output it cleared,
     * which the other side may fork again now, and the port bank its paths were localized against,
     * which is process-local and so also requires a trusted pair.
     */
    const usableWarmFork = (
      trusted: boolean,
      turn: TurnDocument,
      warm: WarmWorktreeRecord,
      directory: string,
      sourceID: string,
      pruneToolOutputBefore: MessageID | undefined,
      portAliases: PreviewRoute["portAliases"],
    ) => {
      if (!warm.forkedSessionID || !warm.forkMessageMap || !warm.portAliases) return undefined
      if (!trusted) return undefined
      if (warm.directory !== directory) return undefined
      if (warm.forkSourceSessionID !== sourceID || warm.forkTranscriptHash !== turn.canonicalTranscriptHash) {
        return undefined
      }
      if (warm.forkPruneToolOutputBefore !== pruneToolOutputBefore) return undefined
      if (PORT_ALIASES.some((alias) => warm.portAliases?.[alias] !== portAliases[alias])) return undefined
      return { forkedSessionID: warm.forkedSessionID, forkMessageMap: warm.forkMessageMap }
    }

    /**
     * Fork the canonical session into each warm worktree now rather than at send. The port bank
     * is allocated here too, because the copied transcript is retargeted to it. A fork that fails
     * leaves its slot as it was: the send forks then, as it always could.
     */
    const prepareWarmSessions = Effect.fn("Arena.prepareWarmSessions")(function* (
      store: Store,
      chat: ChatDocument,
      generation: number,
      slots: readonly WarmWorktreeRecord[],
      forked: (sessionID: string) => void,
    ) {
      const current = yield* promise(() => store.chat(chat._id))
      if (!current || current.activeTurnID || current.status === "battle_active") return slots
      const sourceID = SessionID.make(current.canonicalSessionID)
      const source = yield* Effect.exit(sessions.get(sourceID))
      const transcript = yield* Effect.exit(sessions.messages({ sessionID: sourceID }))
      if (Exit.isFailure(source) || Exit.isFailure(transcript)) return slots
      const transcriptHash = digest(transcript.value)
      const pruneToolOutputBefore = yield* contestantPruneBoundary(store, chat._id, transcript.value)
      const agent = source.value.agent ?? "build"
      const historicalEnvironments = yield* historicalEnvironmentsForChat(store, chat._id)
      // Both forks at once: each writes its own session into its own directory.
      return yield* Effect.forEach(
        slots,
        (slot) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.exit(
              Effect.gen(function* () {
                const preview = yield* promise(() =>
                  allocatePreview({
                    directory: slot.directory,
                    chatID: chat._id,
                    turnIndex: generation,
                    side: slot.side,
                    allocator: sequentialAllocator(store.portCursor()),
                  }),
                )
                const env = previewEnvironment(slot.directory)
                const messageMapping = new Map<string, string>()
                const session = yield* forkInto({
                  sessionID: sourceID,
                  destination: slot.directory,
                  roots: { canonical: chat.repository.root, worktree: slot.directory },
                  pathMode: "transcript",
                  ...(pruneToolOutputBefore ? { pruneToolOutputBefore } : {}),
                  onMessageMapping(mapping) {
                    mapping.forEach((target, from) => messageMapping.set(from, target))
                  },
                  part(part, message, sourceMessageID) {
                    return retargetArenaTranscriptPart(part, {
                      role: message.role,
                      producedIn: sourceMessageID
                        ? producingArenaEnvironment(sourceMessageID, historicalEnvironments)
                        : undefined,
                      env,
                    })
                  },
                }).pipe(Effect.mapError(error))
                forked(session.id)
                yield* sessions.setAgentModel({
                  sessionID: session.id,
                  agent,
                  model: {
                    providerID: ProviderV2.ID.make("arena"),
                    modelID: ModelV2.ID.make(contestant.id),
                    variant: "high",
                  },
                  time: Date.now(),
                })
                yield* sessions.setPermission({
                  sessionID: session.id,
                  permission: contestantPermissions(
                    source.value.permission,
                    contestantSandbox(chat.repository.root, session.id, slot.directory),
                  ),
                })
                return {
                  ...slot,
                  forkedSessionID: session.id,
                  forkSourceSessionID: sourceID,
                  forkTranscriptHash: transcriptHash,
                  ...(pruneToolOutputBefore ? { forkPruneToolOutputBefore: pruneToolOutputBefore } : {}),
                  forkMessageMap: Object.fromEntries(messageMapping),
                  portAliases: preview.portAliases,
                } satisfies WarmWorktreeRecord
              }),
            )
            if (Exit.isSuccess(outcome)) return outcome.value
            yield* Effect.logWarning("Arena warm session fork failed; the send will fork instead", {
              chatID: chat._id,
              generation,
              side: slot.side,
              cause: outcome.cause,
            })
            return slot
          }),
        { concurrency: 2 },
      )
    })

    const executeBattle = Effect.fn("Arena.executeBattle")(function* (
      store: Store,
      turn: TurnDocument,
      prompt: ArenaAttachments.ContestantPrompt,
      warmForksTrusted: boolean,
      autoAccept: boolean,
      /** Read with the transcript the turn froze, so both sides clear the same output. */
      pruneToolOutputBefore: MessageID | undefined,
    ) {
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const sourceID = SessionID.make(turn.sourceCanonicalSessionID)
      const source = yield* sessions.get(sourceID).pipe(Effect.mapError(error))
      const agent = source.agent ?? "build"
      // A persisted turn can resume setup without taking another base snapshot.
      const commonGitDir = yield* withGit(repositoryKey(chat.repository.root))
      yield* ensureLocalStateExcluded(commonGitDir).pipe(Effect.mapError((failure) => error(failure.cause)))
      const copyManifest = yield* copyManifestForTurn(store, turn)
      const contestantSnapshot = {
        frozenHead: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
        indexTree: turn.baseSnapshot?.indexTree ?? turn.frozenBaseSHA,
        workingTree: turn.baseSnapshot?.tree ?? turn.frozenBaseSHA,
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          turnCopyManifests.delete(turn._id)
        }),
      )
      // An earlier turn's environment that still runs could answer this battle on a project port,
      // so stop it first and fail the send if it will not stop. Do this before touching the
      // retained winner, so a failed stop cannot consume the winner's one-shot transition. A
      // worktree that only failed to delete goes to the background: this turn uses its own.
      yield* stopFailedRunServices(store, chat, turn._id)
      yield* kickFailedCleanupRetry(store, chat, turn._id)
      // The previous winner is released while this turn runs. Nothing it records reaches a prompt, so
      // the send waits only when the winner still serves one of its ports: a contestant must not
      // reach the previous preview through a URL in the history. Otherwise the release runs in the
      // background, and its worktree removal takes the repository lock once the sides let go of it.
      // A background release from the previous send may still be running; read the chat after it so
      // this send does not stop and remove the same run again.
      const inFlight = retainedReleases.get(chat._id)
      if (inFlight) yield* trackOperation(store, turn._id, "releasing_environment", Fiber.await(inFlight))
      const releaseChat = inFlight ? ((yield* promise(() => store.chat(chat._id))) ?? chat) : chat
      const retainedServing = yield* retainedWinnerServing(store, releaseChat)
      const releaseRetained = consumeRetainedWinner(store, releaseChat, turn, copyOmissions(copyManifest.entries)).pipe(
        preparationPhase("release-retained-winner", { chatID: chat._id, turnID: turn._id }),
      )
      const retainedRelease = retainedServing ? yield* releaseRetained.pipe(Effect.forkChild) : undefined
      if (!retainedServing) yield* releaseRetainedInBackground(store, releaseChat, releaseRetained)
      const setupWorktrees = new Map<string, Worktree.Info>()
      const previewWorktrees = new Set<string>()
      const environmentSetups = new Map<
        Side,
        {
          readonly removedPaths: readonly string[]
          readonly complete: Effect.Effect<{ timings: SlotSyncTimings; leftOut: readonly string[] }, Error>
        }
      >()
      const executionGates = new Map<Side, ReturnType<typeof gateToolExecution>>()
      const environmentSettled = {
        a: yield* Deferred.make<void>(),
        b: yield* Deferred.make<void>(),
      }
      // The ignored roots each side's copy left out, once that copy is done; undefined for a side
      // that copied nothing now or whose copy failed. See `sameLeftOut`.
      const sideLeftOut = {
        a: yield* Deferred.make<readonly string[] | undefined>(),
        b: yield* Deferred.make<readonly string[] | undefined>(),
      }
      const copyStop = new AbortController()
      environmentCopyStops.set(turn._id, copyStop)
      // Sides cancelled because the other side's environment setup failed. They end as stopped
      // sides, not failed ones: nothing went wrong in them.
      const stoppedBySibling = new Set<Side>()
      /** Whether a side's copy ended because the battle was stopped, not because it failed. */
      const copyStopped = (cause: Cause.Cause<unknown>) =>
        copyStop.signal.aborted && Cause.squash(cause) === copyStop.signal.reason
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const gate of executionGates.values()) gate.dispose()
          if (environmentCopyStops.get(turn._id) === copyStop) environmentCopyStops.delete(turn._id)
        }),
      )
      const refreshing = turn.warmPreparation?.state === "pending"
      const sideTimings = new Map<Side, NonNullable<TurnSetupTimings["sides"]>[Side] & SlotSyncTimings>()
      const makeSide = Effect.fnUntraced(function* (side: Side) {
        const sideStartedAt = Date.now()
        let prepareMs = 0
        let forkMs = 0
        let forkedAtWarmup = false
        const branch = (chat.canonicalCheckout?.branch ?? chat.arenaBranch) || undefined
        const worktreeName = contestantWorktreeName(chat._id, turn.turnIndex, side)
        const warm =
          turn.warmPreparation?.state === "ready" || refreshing ? turn.warmPreparation?.worktrees[side] : undefined
        const context = { chatID: chat._id, turnID: turn._id, side }
        // A reused side is complete and its session is already in its worktree. A cold or refreshed
        // side is staged at a path known now, and its session moves there before its first prompt.
        const reused = warm !== undefined && !refreshing
        // In the resolved form the claim uses, since the request is bound to this exact path.
        const canonicalRoot = yield* promise(() => realpath(chat.repository.root))
        const slotRoot = isolatedRoot(canonicalRoot)
        const plannedDirectory = warm?.directory ?? join(slotRoot, worktreeName)
        let info: Worktree.Info = {
          name: warm?.name ?? worktreeName,
          branch: warm?.branch ?? branch,
          directory: plannedDirectory,
          host: hostRepoPath(plannedDirectory),
        }
        if (reused) setupWorktrees.set(info.directory, info)
        else {
          yield* promise(() => mkdir(info.directory, { recursive: true }))
          const unsynced = yield* promise(() => ignoreForFileProviderSync(localStatePath(canonicalRoot)))
          if (unsynced.state === "failed") {
            yield* Effect.logWarning("Arena could not exclude its local state from cloud sync", {
              ...context,
              reason: unsynced.reason,
            })
          }
        }

        // A warm bank was reserved at warm-up. If a port has been taken since, the fresh bank no
        // longer matches the warm fork's, so the fork below is made now instead.
        if (warm) yield* promise(() => releaseTakenBank(info.directory))
        const preview = yield* promise(() =>
          allocatePreview({
            directory: info.directory,
            chatID: chat._id,
            turnIndex: turn.turnIndex,
            side,
            allocator: sequentialAllocator(store.portCursor()),
          }),
        )
        previewWorktrees.add(info.directory)
        const env = previewEnvironment(info.directory)
        const forkStartedAt = Date.now()
        const warmFork = warm
          ? usableWarmFork(
              warmForksTrusted,
              turn,
              warm,
              info.directory,
              sourceID,
              pruneToolOutputBefore,
              preview.portAliases,
            )
          : undefined
        if (warm?.forkedSessionID && !warmFork) {
          // Forked from an older transcript or in another process; nothing else refers to it.
          yield* disposeWarmSessions([warm.forkedSessionID])
        }
        const messageMapping = new Map<string, string>(warmFork ? Object.entries(warmFork.forkMessageMap) : [])
        let forkedID: SessionID
        if (warmFork) {
          forkedID = SessionID.make(warmFork.forkedSessionID)
          forkedAtWarmup = true
        } else {
          // Keep concrete URLs in the canonical chat for the reader. Contestant copies retarget the
          // ports each message's own run wrote to this side's environment (`arena/port-retarget.ts`).
          const historicalEnvironments = yield* historicalEnvironmentsForChat(store, chat._id)
          const forked = yield* forkInto({
            sessionID: sourceID,
            destination: info.directory,
            // A cold slot is still an empty reservation here. Core execution resolves its runner
            // from the persisted location and cannot boot an empty reservation, so the session
            // moves once staging completes, before its first prompt.
            moveSession: reused,
            roots: { canonical: chat.repository.root, worktree: info.directory },
            pathMode: "transcript",
            ...(pruneToolOutputBefore ? { pruneToolOutputBefore } : {}),
            onMessageMapping(mapping) {
              mapping.forEach((target, source) => messageMapping.set(source, target))
            },
            part(part, message, sourceMessageID) {
              return retargetArenaTranscriptPart(part, {
                role: message.role,
                producedIn: sourceMessageID
                  ? producingArenaEnvironment(sourceMessageID, historicalEnvironments)
                  : undefined,
                env,
              })
            },
          }).pipe(Effect.mapError(error))
          yield* sessions.setAgentModel({
            sessionID: forked.id,
            agent,
            model: {
              providerID: ProviderV2.ID.make("arena"),
              modelID: ModelV2.ID.make(contestant.id),
              variant: "high",
            },
            time: Date.now(),
          })
          yield* sessions.setPermission({
            sessionID: forked.id,
            permission: contestantPermissions(
              source.permission,
              contestantSandbox(chat.repository.root, forked.id, info.directory),
            ),
          })
          forkedID = forked.id
        }
        forkMs = Date.now() - forkStartedAt
        const selected = turn.placement[side]
        const runID = turn.runIDs[side]
        const mappingArtifactID = `${runID}|fork-message-map`
        const now = new Date()
        const currentTurn = yield* promise(() => store.turn(turn._id))
        const run: RunDocument = {
          _id: runID,
          turnID: turn._id,
          side,
          rootSessionID: forkedID,
          descendantSessionIDs: [],
          sourceCanonicalSessionID: sourceID,
          forkOperationID: operationID({ turnID: turn._id, operation: "fork", side }),
          moveOperationID: operationID({ turnID: turn._id, operation: "move", side }),
          mappingArtifactID,
          proxyAssignmentID: selected.assignmentID,
          assignment: selected,
          worktree: info.directory,
          ...(branch ? { branchAtRun: branch } : {}),
          worktreeName: basename(info.directory),
          copyManifestID: copyManifest.manifestID,
          copyOmissions: copyOmissions(copyManifest.entries),
          portAliases: preview.portAliases,
          services: [previewEnvironmentService(preview, now)],
          retention: "none",
          worktreeCreatedAt: now,
          ...(reused ? { readyAt: now } : {}),
          runState: "pending",
          durationMs: null,
          selectable: false,
          retries: [],
          telemetryVersion: runTelemetryVersion,
          permissionOutcomes: [],
          autoAccept: currentTurn?.autoAccept ?? autoAccept,
          questionOutcomes: [],
          toolCount: 0,
          testCommands: [],
          createdAt: now,
          updatedAt: now,
        }
        yield* promise(() => store.saveRun(run))
        yield* promise(() =>
          store.storeArtifact({
            _id: mappingArtifactID,
            runID,
            turnID: turn._id,
            kind: "other",
            mimeType: "application/json",
            encoding: "json",
            compression: "none",
            data: encoder.encode(
              JSON.stringify({
                version: "arena-fork-message-map-v1",
                sourceSessionID: sourceID,
                targetSessionID: forkedID,
                messages: Object.fromEntries(messageMapping),
              }),
            ),
            createdAt: now,
          }),
        )
        yield* bindRun(run, turn.chatID)
        const runtime = {
          side,
          turnID: turn._id,
          runID,
          sessionID: forkedID,
          worktree: info,
          assignment: selected,
        } satisfies SideRuntime

        if (!reused) {
          const directory = info.directory
          const base = Promise.withResolvers<boolean>()
          const gate = gateToolExecution(forkedID, {
            worktree: directory,
            copiedPaths: copiedRoots(copyManifest),
            // Nothing may load an instance at the path before the staged worktree is there: one
            // opened on the empty reservation would keep treating it as a directory without git.
            provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              // The gate's provider is an execution boundary: instance setup failures are
              // surfaced as the caller's failure channel by the surrounding prompt fiber.
              Effect.promise(() => base.promise).pipe(
                Effect.flatMap((ready) => (ready ? inDirectory(directory, effect) : Effect.interrupt)),
              ) as Effect.Effect<A, E, R>,
          })
          gate.base.then(
            () => base.resolve(true),
            () => base.resolve(false),
          )
          executionGates.set(side, gate)
        }

        const prepareStartedAt = Date.now()
        let sync: SlotSyncTimings
        if (reused) {
          sync = { syncPath: "reused", syncMs: 0 }
        } else {
          const commonGitDir = yield* canonicalCommonDir(chat)
          const metadataFingerprint = yield* promise(() => hostMetadataFingerprint(commonGitDir))
          const stageSlot = Effect.fnUntraced(function* (previous?: WarmWorktreeRecord) {
            const started = performance.now()
            const spare = previous ? undefined : takeProjectSpare(store, chat)
            const adopted = previous
              ? yield* adoptSlot({
                  chat,
                  from: previous.directory,
                  to: previous.directory,
                  name: previous.name,
                  branch,
                  head: contestantSnapshot.frozenHead,
                  baseTree: contestantSnapshot.workingTree,
                  roots: copiedDirectoryRoots(copyManifest),
                  metadataFingerprint,
                })
              : spare
                ? yield* adoptSlot({
                    chat,
                    from: spare,
                    to: plannedDirectory,
                    name: relativePath(slotRoot, plannedDirectory),
                    branch,
                    head: contestantSnapshot.frozenHead,
                    baseTree: contestantSnapshot.workingTree,
                    roots: copiedDirectoryRoots(copyManifest),
                    metadataFingerprint,
                  }).pipe(
                    // Whatever the adopt left goes; the claim below trashes anything at the path.
                    Effect.catchCause((cause) =>
                      Cause.hasInterrupts(cause)
                        ? Effect.failCause(cause)
                        : Effect.logWarning("Arena could not adopt a project spare; creating a worktree instead", {
                            ...context,
                            spare,
                            cause,
                          }).pipe(Effect.andThen(retireSlot(chat, spare).pipe(Effect.ignore)), Effect.as(undefined)),
                    ),
                  )
                : undefined
            const staged = adopted
              ? adopted.info
              : yield* claimSlot({
                  chat,
                  // The request is already bound to the planned path, so a replacement goes there too.
                  name: relativePath(slotRoot, plannedDirectory),
                  branch,
                  head: contestantSnapshot.frozenHead,
                  baseTree: contestantSnapshot.workingTree,
                  metadataFingerprint,
                })
            setupWorktrees.set(staged.directory, staged)
            const adoptMs = Math.round(performance.now() - started)
            const pending = yield* prepareSlotContent({
              chat,
              directory: staged.directory,
              branch,
              base: contestantSnapshot,
              manifest: copyManifest,
              observeSlot: adopted
                ? adopted.observeSlot
                : Effect.succeed({ complete: false, changed: new Set(), reason: "a new worktree has no history" }),
              indexRebuilt: adopted ? !adopted.info.indexKept : undefined,
              signal: copyStop.signal,
            })
            const syncPath: SlotSyncTimings["syncPath"] = previous ? "refreshed" : adopted ? "adopted" : "created"
            const complete = pending.complete.pipe(
              Effect.map((synced) => ({
                timings: { syncPath, syncMs: Math.round(performance.now() - started), adoptMs, ...synced.timings },
                reasons: synced.reasons,
                leftOut: synced.leftOut,
              })),
              Effect.tap((synced) => logSlotSync(context, staged.directory, synced.timings, synced.reasons)),
              Effect.map((synced) => ({ timings: synced.timings, leftOut: synced.leftOut })),
            )
            return { info: staged, removedPaths: pending.removedPaths, complete, syncPath, adoptMs }
          })
          const staged = yield* stageSlot(warm).pipe(
            Effect.catchCause((cause) => {
              if (!warm) return Effect.failCause(cause)
              return retireSlot(chat, warm.directory).pipe(Effect.andThen(stageSlot()))
            }),
            preparationPhase("prepare-worktree-code", context),
          )
          if (staged.info.directory !== plannedDirectory) {
            return yield* Effect.fail(
              new Error(`Arena side ${side.toUpperCase()} was staged at an unexpected path: ${staged.info.directory}`),
            )
          }
          info = staged.info
          sync = { syncPath: staged.syncPath, syncMs: 0, adoptMs: staged.adoptMs }
          environmentSetups.set(side, { removedPaths: staged.removedPaths, complete: staged.complete })
          // Anything opened at the path before the staged worktree existed described something else.
          yield* instances.disposeDirectory(info.directory)
        }
        // A fresh host is a copy of the canonical git directory; a warm host was copied at the
        // end of the previous turn. Either way, refresh the ref names and `origin`, then
        // record where every ref points so finalize can tell which ones the contestant moved.
        if (info.host) {
          yield* withGit(
            mirrorCanonicalRefs({
              canonical: chat.repository.root,
              host: info.host,
              worktree: info.directory,
              ...(turn.baseSnapshot?.permanentRef ? { requiredRefs: [turn.baseSnapshot.permanentRef] } : {}),
              fetchChangedOnly: reused && warm?.refsMirrored === true,
            }),
          ).pipe(Effect.mapError(error), preparationPhase("mirror-refs", { chatID: chat._id, turnID: turn._id, side }))
          yield* withGit(snapshotHostRefs({ host: info.host })).pipe(
            Effect.mapError(error),
            preparationPhase("snapshot-host-refs", { chatID: chat._id, turnID: turn._id, side }),
          )
        }
        if (reused && !isWarmPairTrusted(store, chat._id, turn.turnIndex)) {
          const verified = yield* withGit(snapshotBase({ canonical: info.directory })).pipe(Effect.mapError(error))
          if (
            verified.canonicalHead !== contestantSnapshot.frozenHead ||
            (verified.branch || undefined) !== branch ||
            verified.indexTree !== contestantSnapshot.indexTree ||
            verified.baseTree !== contestantSnapshot.workingTree
          ) {
            return yield* Effect.fail(new Error(`Warm side ${side.toUpperCase()} is no longer valid`))
          }
          if (!warm.contentFingerprint) {
            return yield* Effect.fail(new Error(`Warm side ${side.toUpperCase()} has no copied-content identity`))
          }
          const contentFingerprint = yield* promise(() =>
            fingerprintCopiedContent({ targetRoot: info.directory, manifest: copyManifest }),
          )
          if (contentFingerprint !== warm.contentFingerprint) {
            return yield* Effect.fail(new Error(`Warm side ${side.toUpperCase()} copied content changed before use`))
          }
        }
        prepareMs = Date.now() - prepareStartedAt
        // A warm side was prepared when warm preparation finished; doing it again here would only
        // compete with the prompt for the engine's thread.
        if (reused && !preparedContestants.has(info.directory)) {
          yield* prepareContestant(info.directory, { chatID: chat._id, turnID: turn._id, side })
        }
        const pending = environmentSetups.get(side)
        if (pending) {
          if (!reused) {
            yield* mover.moveSession({ sessionID: forkedID, directory: info.directory, moveChanges: false })
          }
          // Before the gate opens: a side that asks for input in its first step is read by its `readyAt`.
          yield* promise(() => store.updateRun(runID, { readyAt: new Date() }))
          executionGates.get(side)?.baseReady(pending.removedPaths)
        }
        sideTimings.set(side, { totalMs: Date.now() - sideStartedAt, prepareMs, forkMs, forkedAtWarmup, ...sync })
        return { run: { ...runtime, worktree: info } satisfies SideRuntime }
      })

      const repositoryLock = chat.canonicalCheckout?.commonGitDir ?? chat.repository.root
      // Read the worktree lists after both setup fibers have settled, not before they start.
      const discardSetup = () =>
        Effect.all(
          [
            Effect.sync(() => {
              for (const gate of executionGates.values()) gate.fail(new Error("Arena side setup did not complete"))
            }),
            Effect.forEach(
              Array.from(previewWorktrees),
              (directory) => promise(() => endOwnership(directory)).pipe(Effect.ignore),
              { concurrency: 2, discard: true },
            ),
            Effect.forEach(
              Array.from(setupWorktrees.values()),
              (info) =>
                forgetSlot(info.directory).pipe(
                  Effect.andThen(
                    inDirectory(
                      chat.repository.root,
                      worktrees.remove({ directory: info.directory, keepBranch: false }),
                    ),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Arena setup worktree cleanup failed", {
                      turnID: turn._id,
                      directory: info.directory,
                      cause,
                    }),
                  ),
                ),
              { concurrency: 2, discard: true },
            ),
            Effect.sync(() => {
              turnCopyManifests.delete(turn._id)
            }),
          ],
          { discard: true },
        ).pipe(Effect.ignore)
      // Sides with no warm worktree take a project spare, which may still be building.
      const waitForPrewarm =
        turn.warmPreparation?.state === "ready" || refreshing ? Effect.void : awaitProjectPrewarm(store, chat)
      // Both sides are prepared at once: each has its own host repository and its own session. The
      // claim's shared steps tolerate a concurrent twin: the trash sweep removes with `force`, and
      // the exclude and config-boundary writes are serialized per file. The whole setup still runs under
      // the repository lock so canonical snapshot mutations wait.
      const sides = yield* Effect.exit(
        trackOperation(
          store,
          turn._id,
          "preparing_workspaces",
          waitForPrewarm.pipe(
            Effect.andThen(
              withRepositoryMutation(
                repositoryLock,
                Effect.all(
                  [
                    makeSide("a").pipe(
                      preparationPhase("prepare-side", { chatID: chat._id, turnID: turn._id, side: "a" }),
                    ),
                    makeSide("b").pipe(
                      preparationPhase("prepare-side", { chatID: chat._id, turnID: turn._id, side: "b" }),
                    ),
                  ],
                  {
                    concurrency: 2,
                  },
                ).pipe(Effect.onError(discardSetup)),
              ),
            ),
          ),
        ),
      )
      // Awaited outside the lock, which its worktree removal needs, and even when a side failed:
      // interrupting it midway would leave the retained winner marked as stopping.
      const released = retainedRelease
        ? yield* trackOperation(store, turn._id, "releasing_environment", Fiber.await(retainedRelease))
        : Exit.void
      if (Exit.isFailure(sides)) return yield* Effect.failCause(sides.cause)
      if (Exit.isFailure(released)) {
        yield* withRepositoryMutation(repositoryLock, discardSetup())
        return yield* Effect.failCause(released.cause)
      }
      const [preparedA, preparedB] = sides.value
      const runA = preparedA.run
      const runB = preparedB.run
      turnCopyManifests.delete(turn._id)
      yield* promise(() => store.transitionTurn(turn._id, "worktrees_ready"))
      const setupTimings: TurnSetupTimings = {
        ...(turn.setupTimings ?? {
          preCreationMs: 0,
          freezeMs: 0,
          warmPath: "cold",
          warmMs: 0,
          assignmentWaitMs: 0,
        }),
        sides: Object.fromEntries(sideTimings),
        setupMs: Date.now() - turn.createdAt.getTime(),
      }
      yield* promise(() => store.updateTurn(turn._id, { setupTimings })).pipe(Effect.ignore)
      yield* Effect.logInfo("Arena turn setup timings", {
        turnID: turn._id,
        ...setupTimings,
        sides: JSON.stringify(setupTimings.sides),
      })

      const finalizeRuns = Effect.fnUntraced(function* (
        outcomeA: Exit.Exit<FinalizedSide, unknown>,
        outcomeB: Exit.Exit<FinalizedSide, unknown>,
      ) {
        // A side retried after its failure is settled again by the retry, which finalizes the turn
        // once both sides are done. A run can be retried only after this settlement, so any retry
        // it counts came later.
        const runs = yield* promise(() => store.runsForTurn(turn._id))
        const retried = (side: Side) => (runs.find((run) => run.side === side)?.manualRetries ?? 0) > 0
        if ((Exit.isFailure(outcomeA) && !retried("a")) || (Exit.isFailure(outcomeB) && !retried("b"))) {
          yield* awaitRecorder(turn._id)
          const current = yield* promise(() => store.turn(turn._id))
          if (current?.resolution?.kind === "early" && current.appliedSide) {
            return yield* promote(store, current, current.appliedSide).pipe(
              Effect.catchCause((cause) =>
                promise(() =>
                  store.updateTurn(turn._id, {
                    gitApplication: { state: "failed", reason: causeMessage(cause) },
                  }),
                ).pipe(
                  Effect.andThen(promise(() => store.transitionTurn(turn._id, "application_failed"))),
                  Effect.andThen(Effect.logError("Arena application failed", { turnID: turn._id, cause })),
                  Effect.as(undefined),
                ),
              ),
            )
          }
          if (current?.state === "awaiting_stop_resolution" || current?.resolution) return
          // A stopped battle has no summary to fail.
          if (current?.comparisonState !== "skipped") {
            yield* promise(() => store.updateTurn(turn._id, { comparisonState: "failed" }))
          }
          if (current?.state === "running") yield* promise(() => store.transitionTurn(turn._id, "finalizing"))
          yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
          yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
          yield* cancelStopWatchdog(turn._id)
          return
        }
        yield* finalizeReadyTurn(store, turn, chat.repository.root)
      })

      // Both refreshed environments must pass the pair fingerprint check before either can
      // mutate files. Cold sides retain their independent completion gates.
      const settleEnvironment = Effect.fnUntraced(function* (run: SideRuntime, outcome: Exit.Exit<void, unknown>) {
        const gate = executionGates.get(run.side)
        if (Exit.isSuccess(outcome)) {
          gate?.release()
          yield* promise(() => store.updateRun(run.runID, { environmentReadyAt: new Date() })).pipe(Effect.ignore)
        } else gate?.fail(Cause.squash(outcome.cause))
        yield* Deferred.succeed(environmentSettled[run.side], undefined)
        // Stop cancels both runs itself.
        if (Exit.isFailure(outcome) && !copyStopped(outcome.cause)) {
          // One side without its environment leaves nothing fair to compare, so the other side
          // stops too rather than running on for a battle that cannot be voted. Its copy stops as
          // Stop stops it, so it still resolves as a stopped side.
          stoppedBySibling.add(run.side === "a" ? "b" : "a")
          copyStop.abort(new Error("Arena battle was stopped because the other side's environment setup failed"))
          yield* Effect.forEach(
            [runA, runB],
            (target) => cancelUntilSettled(store, target.runID, target.sessionID, target.worktree.directory),
            { concurrency: 2, discard: true },
          )
        }
      })
      /**
       * A side whose copy went without some ignored content waits for the other side's copy, and
       * fails when that one went without something else. The two copies run at once: a build that
       * empties and fills its output folder between them, or a file held open during only one of
       * them, leaves one side without it, and the battle would compare contestants who did not
       * start from the same files. A side that left
       * nothing out does not wait; should the other side have left something out, that side finds
       * the difference, and its failure stops both.
       */
      const sameLeftOut = Effect.fnUntraced(function* (side: Side, own: readonly string[]) {
        if (own.length === 0) return
        const other = yield* Deferred.await(sideLeftOut[side === "a" ? "b" : "a"])
        if (other === undefined) return
        const differing = differentlyLeftOut(own, other)
        if (differing.length === 0) return
        return yield* Effect.fail(
          new Error(
            `Arena sides went without different ignored content while it was copied: ${differing.slice(0, 20).join(", ")}`,
          ),
        )
      })
      // Research snapshots: side A's staged worktree is what both sides start with. Its ignored
      // roots and its repository's refs are copied out before the side's tools open, so nothing can
      // write under the copy. The freeze is bounded, never fails the battle, and is a no-op for a
      // turn that is not collected. Both sides reach the same Docker services, so side B waits for
      // it too: one that was ready first could write to a database while it is being copied.
      const startingStateFrozen = yield* Deferred.make<void>()
      const freezeStaged = (run: SideRuntime) =>
        run.side !== "a"
          ? Deferred.await(startingStateFrozen)
          : Effect.promise(async () => {
              await snapshotInputs()
                ?.freeze({
                  turnID: turn._id,
                  stagedRoot: run.worktree.directory,
                  entries: copyManifest.entries,
                  head: turn.baseSnapshot?.canonicalHead,
                })
                .catch(() => undefined)
            }).pipe(Effect.ensuring(Deferred.succeed(startingStateFrozen, undefined)))
      const finishEnvironmentsWork = Effect.gen(function* () {
        const results = yield* Effect.forEach(
          [runA, runB],
          (run) =>
            Effect.gen(function* () {
              const setup = environmentSetups.get(run.side)
              if (!setup) {
                yield* Deferred.succeed(sideLeftOut[run.side], undefined)
                yield* settleEnvironment(run, Exit.void)
                return { side: run.side, outcome: Exit.void }
              }
              const complete = setup.complete.pipe(
                preparationPhase("prepare-worktree-environment", {
                  chatID: chat._id,
                  turnID: turn._id,
                  side: run.side,
                  directory: run.worktree.directory,
                }),
                Effect.onExit((exit) =>
                  Deferred.succeed(sideLeftOut[run.side], Exit.isSuccess(exit) ? exit.value.leftOut : undefined),
                ),
                Effect.tap(({ timings }) =>
                  Effect.sync(() => {
                    const timing = sideTimings.get(run.side)
                    if (timing) sideTimings.set(run.side, { ...timing, ...timings })
                    const state = slotStates.get(slotKey(run.worktree.directory))
                    if (state) {
                      const { stoppedAt: _stoppedAt, ...running } = state
                      slotStates.set(slotKey(run.worktree.directory), running)
                    }
                  }),
                ),
                // A refreshed pair evens out what one side went without, below.
                Effect.flatMap(({ leftOut }) => (refreshing ? Effect.void : sameLeftOut(run.side, leftOut))),
                Effect.asVoid,
              )
              const outcome = yield* Effect.exit(trackOperation(store, turn._id, "copying_environment", complete))
              // Never left unset, should the copy not have run at all: the other side may wait on it.
              yield* Deferred.succeed(sideLeftOut[run.side], undefined)
              // Nothing is frozen after a failed copy; the other side stops on its own.
              if (Exit.isFailure(outcome) && run.side === "a") yield* Deferred.succeed(startingStateFrozen, undefined)
              // A refreshed pair is frozen below: evening it out can still change side A.
              if (!refreshing) {
                if (Exit.isSuccess(outcome)) yield* freezeStaged(run)
                yield* settleEnvironment(run, outcome)
              }
              return { side: run.side, outcome }
            }),
          { concurrency: 2 },
        )
        const outcomes = new Map(results.map((result) => [result.side, result.outcome]))
        if (refreshing) {
          yield* sweepSlotTrash(chat)
          const refreshed = yield* Effect.exit(
            Effect.gen(function* () {
              const matched = yield* Effect.exit(
                Effect.gen(function* () {
                  for (const { outcome } of results) {
                    if (Exit.isFailure(outcome)) return yield* Effect.failCause(outcome.cause)
                  }
                  const side = (run: SideRuntime) =>
                    Deferred.await(sideLeftOut[run.side]).pipe(
                      Effect.map((leftOut) => ({ directory: run.worktree.directory, leftOut: leftOut ?? [] })),
                    )
                  return yield* matchPairContent({
                    context: { chatID: chat._id, turnID: turn._id },
                    sides: [yield* side(runA), yield* side(runB)],
                    manifest: copyManifest,
                    signal: copyStop.signal,
                  })
                }),
              )
              // Stop can end side B's copy or the comparison, and the turn can still be kept.
              if (Exit.isSuccess(outcomes.get("a")!)) yield* freezeStaged(runA)
              if (Exit.isFailure(matched)) return yield* Effect.failCause(matched.cause)
              const contentFingerprint = matched.value
              const refreshedRecord = (run: SideRuntime) =>
                ({
                  ...turn.warmPreparation?.worktrees[run.side],
                  side: run.side,
                  name: run.worktree.name,
                  directory: run.worktree.directory,
                  branch: run.worktree.branch,
                  sourceHead: contestantSnapshot.frozenHead,
                  sourceCommit: turn.frozenBaseSHA,
                  sourceIndexTree: contestantSnapshot.indexTree,
                  sourceWorkingTree: contestantSnapshot.workingTree,
                  copyManifestID: copyManifest.manifestID,
                  contentFingerprint,
                  ready: true,
                  refsMirrored: true,
                  sync: sideTimings.get(run.side),
                }) satisfies WarmWorktreeRecord
              const worktrees = { a: refreshedRecord(runA), b: refreshedRecord(runB) }
              yield* promise(() =>
                store.updateTurn(turn._id, {
                  warmPreparation: { generation: turn.turnIndex, state: "ready", worktrees },
                }),
              )
            }),
          )
          if (Exit.isFailure(refreshed) && turn.warmPreparation) {
            yield* promise(() =>
              store.updateTurn(turn._id, {
                warmPreparation: {
                  ...turn.warmPreparation!,
                  state: "failed",
                  error: causeMessage(refreshed.cause),
                },
              }),
            )
          }
          for (const run of [runA, runB]) outcomes.set(run.side, refreshed)
          yield* Effect.forEach([runA, runB], (run) => settleEnvironment(run, refreshed), {
            concurrency: 2,
            discard: true,
          })
        }
        yield* promise(() =>
          store.updateTurn(turn._id, {
            setupTimings: { ...setupTimings, sides: Object.fromEntries(sideTimings) },
          }),
        ).pipe(Effect.ignore)
        return outcomes
      })
      const finishEnvironments = yield* Effect.cached(finishEnvironmentsWork)
      const settlePreparedSide = Effect.fnUntraced(function* (side: typeof preparedA) {
        const run = side.run
        // A side that needs no staging this turn has no gate to hold its tools, so the starting state
        // is frozen here, or waited for, before its prompt is sent.
        if (!environmentSetups.get(run.side)) yield* freezeStaged(run)
        const settled = Deferred.await(environmentSettled[run.side])
        const settle = settleSide(store, turn, run, prompt, agent, false, settled, () => stoppedBySibling.has(run.side))
        const [prepared, outcome] = yield* Effect.all([finishEnvironments, settle], { concurrency: "unbounded" })
        const setup = prepared.get(run.side)
        // A copy cut short by Stop leaves the tracked files the contestant worked on intact. The
        // side resolves as a stopped side, and its result can still be kept.
        if (setup && Exit.isFailure(setup) && !copyStopped(setup.cause)) {
          // Its tree came from an environment that never became usable, so it may hold edits made
          // outside the contestant. The stop resolution must not offer to keep it.
          yield* promise(() =>
            store.updateRun(run.runID, {
              applicability: "blocked",
              selectable: false,
              error: `Arena environment setup failed\n${Cause.pretty(setup.cause)}`,
            }),
          )
          return Exit.fail(Cause.squash(setup.cause))
        }
        return outcome
      })

      const running = yield* promise(() => store.transitionTurn(turn._id, "running")).pipe(
        Effect.as(true),
        Effect.catch((transitionError) =>
          promise(() => store.turn(turn._id)).pipe(
            Effect.flatMap((current) =>
              current?.state === "stopping" ? Effect.succeed(false) : Effect.fail(transitionError),
            ),
          ),
        ),
      )
      if (!running) {
        const [outcomeA, outcomeB] = yield* Effect.all([settlePreparedSide(preparedA), settlePreparedSide(preparedB)], {
          concurrency: 2,
        })
        return yield* finalizeRuns(outcomeA, outcomeB)
      }

      const beforePrompt = yield* promise(() => store.turn(turn._id))
      if (beforePrompt?.state === "stopping") {
        const [outcomeA, outcomeB] = yield* Effect.all([settlePreparedSide(preparedA), settlePreparedSide(preparedB)], {
          concurrency: 2,
        })
        return yield* finalizeRuns(outcomeA, outcomeB)
      }
      const [outcomeA, outcomeB] = yield* Effect.all([settlePreparedSide(preparedA), settlePreparedSide(preparedB)], {
        concurrency: 2,
      })
      return yield* finalizeRuns(outcomeA, outcomeB)
    })

    /**
     * The chat's counter can lag what already exists: a restored store keeps an older count while
     * later turn records or battle refs survive, and an engine stopped between a turn's insert and
     * its activation leaves an unactivated `creating` record at the count. The logical turn ID
     * built from the count also keys the hosted pair draw, research uploads and the leaderboard,
     * so a reused index gets the old, possibly revealed pair back. Remove the unactivated record
     * and move the counter past every index a record or ref claims; never reuse one.
     */
    const skipClaimedTurnIndexes = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      let next = chat.turnCount
      for (const turn of yield* promise(() => store.turnsForChat(chat._id))) {
        if (turn.turnIndex < chat.turnCount) continue
        next = Math.max(next, turn.turnIndex + 1)
        if (turn.state === "creating" && chat.activeTurnID !== turn._id) {
          yield* discardUnactivatedTurn(store, chat, turn)
        }
      }
      const claimed = yield* withGit(
        nextUnclaimedTurnIndex({ canonical: chat.repository.root, chatID: chat._id }),
      ).pipe(Effect.mapError(error))
      next = Math.max(next, claimed)
      if (next === chat.turnCount) return chat
      const advanced = yield* promise(() =>
        store.updateChatReturning(
          { _id: chat._id, status: "ready", activeTurnID: { $exists: false }, turnCount: chat.turnCount },
          { $set: { turnCount: next, updatedAt: new Date() } },
        ),
      )
      if (!advanced) return yield* Effect.fail(new Error("Arena chat changed while starting a battle"))
      yield* Effect.logWarning("Arena moved a chat's turn counter past turns that already exist", {
        chatID: chat._id,
        from: chat.turnCount,
        to: next,
      })
      return advanced
    })

    /** A turn inserted by an admission that never activated it: no runs, worktrees or vote exist. */
    const discardUnactivatedTurn = Effect.fnUntraced(function* (store: Store, chat: ChatDocument, turn: TurnDocument) {
      const permanentRef = turn.baseSnapshot?.permanentRef
      if (permanentRef) {
        yield* withRepositoryMutation(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          withGit(
            removeRef({ canonical: chat.repository.root, ref: permanentRef, expectedCommit: turn.frozenBaseSHA }),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena kept the base ref of an unactivated turn", { turnID: turn._id, cause }),
          ),
        )
      }
      const artifacts = [turn.copySnapshot?.manifestID, turn.copySnapshot?.ignoredSeedID].filter(
        (id): id is string => !!id,
      )
      if (artifacts.length)
        yield* promise(() => store.artifacts.deleteMany({ _id: { $in: artifacts }, turnID: turn._id }))
      yield* promise(() => store.turns.deleteOne({ _id: turn._id, state: "creating" }))
      yield* Effect.logWarning("Arena removed a turn that was never activated", { chatID: chat._id, turnID: turn._id })
    })

    /** Moves the counter past an index whose hosted pair an earlier battle already decided. */
    const skipDecidedTurnIndex = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      const advanced = yield* promise(() =>
        store.updateChatReturning(
          { _id: chat._id, status: "ready", activeTurnID: { $exists: false }, turnCount: chat.turnCount },
          { $set: { turnCount: chat.turnCount + 1, updatedAt: new Date() } },
        ),
      )
      if (!advanced) return yield* Effect.fail(new Error("Arena chat changed while starting a battle"))
      yield* Effect.logWarning("Arena skipped a turn index whose pair was already decided", {
        chatID: chat._id,
        from: chat.turnCount,
        to: chat.turnCount + 1,
      })
    })

    /**
     * Whether the disk has room for a battle's new worktrees plus `diskHeadroomBytes`, after
     * releasing other chats' worktrees on it when it does not (`ArenaDiskSpace`). Returns what the
     * battle shows when it is still short; the battle starts anyway. Never fails the send.
     */
    const checkBattleDiskSpace = Effect.fn("Arena.checkBattleDiskSpace")(function* (input: {
      readonly chat: ChatDocument
      readonly root: string
      readonly baseTree: string
      readonly manifest: CopyManifest
      readonly warmPath: TurnSetupTimings["warmPath"]
    }) {
      // A prepared pair is already on disk; one refreshed in place rewrites only what differs.
      const worktrees = input.warmPath === "cold" ? 2 + (input.chat.turnCount === 0 ? 1 : 0) : 0
      const copied = input.manifest.entries.filter((entry) => entry.state === "copied")
      const cloned = copied.length > 0 ? copied.some((entry) => entry.method !== "copy") : process.platform === "darwin"
      let estimate = 0
      if (worktrees > 0) {
        const listing = yield* git.run(["ls-tree", "-r", "-l", "-z", input.baseTree], { cwd: input.root })
        const objects = cloned ? undefined : yield* git.run(["count-objects", "-v"], { cwd: input.root })
        estimate = ArenaDiskSpace.battleWriteEstimate({
          worktrees,
          cloned,
          trackedBytes: listing.exitCode === 0 ? ArenaDiskSpace.trackedBytesFromListing(listing.text()) : 0,
          objectBytes: objects?.exitCode === 0 ? ArenaDiskSpace.objectBytesFromCount(objects.text()) : 0,
          copiedIgnoredBytes: copied.reduce((total, entry) => total + (entry.logicalBytes ?? 0), 0),
        })
      }
      const neededBytes = estimate + ArenaDiskSpace.diskHeadroomBytes()
      const before = yield* Effect.promise(() => ArenaDiskSpace.freeBytes(input.root))
      if (before === undefined || before >= neededBytes) return undefined
      const trimmed = yield* trimEnvironments(0, input.root, input.chat._id)
      const freeBytes = (yield* Effect.promise(() => ArenaDiskSpace.freeBytes(input.root))) ?? before
      yield* Effect.logWarning("Arena is starting a battle with little disk space", {
        chatID: input.chat._id,
        freeBefore: before,
        freeBytes,
        neededBytes,
        estimate,
        cloned,
        released: trimmed.released,
      })
      return freeBytes >= neededBytes ? undefined : { freeBytes, neededBytes }
    })

    const criticalVolume = (root: string) => Effect.promise(() => ArenaDiskSpace.criticalVolume(root, arenaDirectory()))

    /** Each chat's battle between its memory check and its saved turn, with the order it was checked in. */
    const admittingBattles = new Map<string, number>()
    let lastAdmissionTicket = 0

    /**
     * The proxy answers a session only with an assignment of its model's size. A prompt brings its
     * own (`ensureSingleAgentRating`); a compaction between turns has no answer to rate, so it
     * gets one that records no rating.
     */
    const assignCompaction = Effect.fn("Arena.assignCompaction")(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.mapError(error))
      const size: SingleAgentModelSize =
        session.model?.providerID === "arena" && session.model.id === contestant.id ? "frontier" : "medium"
      const messageID = MessageID.ascending()
      const id = `compaction|${sessionID.length}:${sessionID}|${messageID}`
      const selected = yield* promise(() => createSingleAssignment(id, size))
      if (size === "medium" && session.model?.id !== medium.id) {
        yield* sessions.setAgentModel({
          sessionID,
          agent: session.agent ?? "build",
          model: {
            providerID: ProviderV2.ID.make("arena"),
            modelID: ModelV2.ID.make(medium.id),
            variant: xhighReasoning.variant,
          },
        })
      }
      registry.replaceSingle(sessionID, {
        runID: id,
        rootSessionID: sessionID,
        scopeID: id,
        reasoningFromMessageID: messageID,
        assignmentID: selected.assignmentID,
        modelSize: size,
        telemetry: false,
      })
    })

    const expandPrompt = Effect.fn("Arena.expandPrompt")(function* (sessionID: SessionID, text: string) {
      const session = yield* sessions.get(sessionID).pipe(Effect.mapError(error))
      const command = yield* inDirectory(session.directory, prompts.resolveCommand(text)).pipe(Effect.mapError(error))
      if (command?.kind !== "command") return undefined
      const expansion = yield* inDirectory(session.directory, prompts.expandCommand({ sessionID, command })).pipe(
        Effect.mapError(error),
      )
      const goalID = expansion.goalID
      let previous: Goal.State | undefined
      return {
        ...expansion,
        name: command.name,
        commit: goalID
          ? prompts.goal(sessionID).pipe(
              Effect.tap((goal) => Effect.sync(() => void (previous = goal))),
              Effect.andThen(expansion.commit),
            )
          : expansion.commit,
        revert: Effect.suspend(() => (goalID ? prompts.restoreGoal(sessionID, goalID, previous) : Effect.void)),
      }
    })

    /** `/compact` on a Battle off chat. During a turn, the turn's own assignment answers it. */
    const beginCompaction = Effect.fn("Arena.beginCompaction")(function* (sessionID: SessionID) {
      if (!enabled() || activeNormalTurns.active(sessionID) || activatingBattles.has(sessionID)) return
      const status = yield* statuses.get(sessionID)
      if (status.type === "idle") yield* assignCompaction(sessionID)
    })

    /** `/compact` between battles: the chat itself is compacted, and no battle starts. */
    const compactChat = Effect.fn("Arena.compactChat")(function* (store: Store, chat: ChatDocument) {
      const sessionID = SessionID.make(chat.canonicalSessionID)
      const transcript = yield* sessions.messages({ sessionID }).pipe(Effect.mapError(error))
      if (!transcript.some((message) => message.info.role === "assistant")) {
        return yield* Effect.fail(new Error("This chat has nothing to compact yet."))
      }
      activeNormalTurns.reserve(sessionID)
      const compaction = yield* Effect.gen(function* () {
        yield* assignCompaction(sessionID)
        yield* inDirectory(chat.repository.root, prompts.compact({ sessionID, wait: true }))
      }).pipe(
        Effect.ensuring(Effect.sync(() => activeNormalTurns.release(sessionID))),
        // Outlives the request, whose answer is not held past the app's own limit.
        Effect.forkIn(scope),
      )
      const ended = yield* Fiber.await(compaction).pipe(Effect.timeoutOption(COMPACTION_RESPONSE_TIMEOUT))
      if (Option.isSome(ended) && Exit.isFailure(ended.value)) {
        const reason = error(Cause.squash(ended.value.cause)).message
        return yield* Effect.fail(new Error(`The chat was not compacted: ${reason}`))
      }
      return yield* respond(store, chat._id)
    })

    /**
     * Whether a battle in this chat would join another one still running on a computer with no memory
     * left. Idle chats' folders are closed first, without waiting for their usual idle time. A battle
     * on its own always starts: refusing it would leave nothing to wait for. A battle admitted in
     * another chat counts from its check until its turn is saved, which can take seconds.
     */
    const lacksMemoryForAnotherBattle = Effect.fn("Arena.lacksMemoryForAnotherBattle")(function* (
      store: Store,
      chatID: string,
    ) {
      // Taken before anything is awaited, so of two sends in different chats the later one sees the earlier.
      const ticket = ++lastAdmissionTicket
      admittingBattles.set(chatID, ticket)
      const earlier = [...admittingBattles].some(([other, taken]) => other !== chatID && taken < ticket)
      const running =
        earlier ||
        (yield* promise(() =>
          store.turns.findOne({ chatID: { $ne: chatID }, state: { $in: ["creating", "running", "finalizing"] } }),
        ))
      if (!running || !(yield* Effect.promise(() => ArenaMemorySpace.low()))) return false
      const chats = yield* promise(() => store.chats.find({ status: "ready", _id: { $ne: chatID } }).toArray())
      for (const chat of chats) {
        // Not waited for: a send holding that chat's lock is about to use its folders.
        yield* turnStartLock(chat._id)
          .withPermitsIfAvailable(1)(unloadChat(store, chat._id))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not unload an idle chat for its memory", { chatID: chat._id, cause }),
            ),
          )
      }
      const low = yield* Effect.promise(() => ArenaMemorySpace.low())
      yield* Effect.logWarning("Arena is low on memory while another battle runs", { chatID, refused: low })
      return low
    })

    const startTurnUnlocked = Effect.fn("Arena.startTurnUnlocked")(function* (
      store: Store,
      id: string,
      userPrompt: string,
      rawParticipantID?: string,
      receivedAt?: number,
      autoAccept = false,
      attachments: readonly ArenaAttachments.Input[] = [],
    ) {
      const prompt = userPrompt.trim()
      if (!prompt && attachments.length === 0) return yield* Effect.fail(new Error("Arena prompt cannot be empty"))
      const build = yield* promise(() => resolveBuildMetadata())
      const sendStartedAt = Date.now()
      const admissionWaitMs = receivedAt === undefined ? 0 : Math.max(0, sendStartedAt - receivedAt)
      const admittedParticipantID = yield* Effect.try({
        try: () => participantID(rawParticipantID),
        catch: error,
      })
      const storedChat = yield* promise(() => store.chat(id))
      if (!storedChat) return yield* Effect.fail(new Error(`Arena chat not found: ${id}`))
      const lowVolume = yield* criticalVolume(storedChat.repository.root)
      if (lowVolume) return yield* Effect.fail(new ArenaLowDiskSpaceError(lowVolume))
      if (yield* lacksMemoryForAnotherBattle(store, id))
        return yield* Effect.fail(new ArenaMemorySpace.ArenaLowMemoryError())
      const contestantPrompt = yield* ArenaAttachments.prepare(prompt, attachments, image.normalize)
      if (yield* recoverInterruptedSingleAgentRating(store, storedChat.canonicalSessionID)) {
        return yield* Effect.fail(new Error("Arena frontier result must be rated before starting a battle"))
      }
      if (storedChat.checkoutEvicted) {
        return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
      }
      const storedCheckoutRoot = storedChat.canonicalCheckout?.root ?? storedChat.repository.root
      if (yield* promise(() => store.checkoutEviction(storedCheckoutRoot))) {
        return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
      }
      const available = yield* reconcileCanonicalAvailability(store, storedChat)
      if (available.checkoutEvicted) {
        return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
      }
      if (available.status === "blocked") {
        return yield* Effect.fail(checkoutError(available.blockedReason))
      }
      if (available.status !== "ready" || available.activeTurnID) {
        return yield* Effect.fail(new Error("Arena chat already has an active battle"))
      }
      if (activeNormalTurns.active(available.canonicalSessionID)) {
        return yield* Effect.fail(new Error("Arena chat has an active normal turn"))
      }
      const sourceRoot = available.repository.root
      const command = prompt.startsWith("/")
        ? yield* inDirectory(sourceRoot, prompts.resolveCommand(prompt)).pipe(Effect.mapError(error))
        : undefined
      if (command?.kind === "compact") return yield* compactChat(store, available)
      const canonicalID = SessionID.make(available.canonicalSessionID)
      // Run here as well, where a command that cannot work is still an error in the composer. Only a
      // portable one: the others can run shell commands, which belong in a side's worktree.
      const admitted =
        command && isPortable(command)
          ? yield* expandForSide({ sessionID: canonicalID, worktree: sourceRoot }, command, sourceRoot)
          : undefined
      const control = goalControl(command)
      if (control === "resume") {
        return yield* Effect.fail(new Error("Turn Battle mode off to resume this chat's goal, or start a new one."))
      }
      if (control && admitted) {
        yield* admitted.commit
        return yield* respond(store, available._id)
      }
      // A conflicted trunk cannot be snapshotted, but the chat stays usable: refuse only the
      // battle so a single agent can still be asked to resolve the conflicts in place. The
      // reconcile above already refreshed this list.
      const conflicts = available.trunkConflicts ?? []
      if (conflicts.length > 0) {
        return yield* Effect.fail(new Error(trunkConflictReason(conflicts)))
      }
      yield* withGit(requireBattleGit(available.repository.root)).pipe(Effect.mapError(error))
      yield* gitCorruption.check(git, available.repository.root, gitTimeoutMs(), objectStoreKey(available))
      const chat = yield* skipClaimedTurnIndexes(store, available)
      const turnID = makeTurnID(chat._id, chat.turnCount)
      // Unreachable after the skip above unless another admission raced this one.
      if (yield* promise(() => store.turn(turnID))) {
        return yield* Effect.fail(new Error(`Arena turn ${turnID} already exists for this chat`))
      }
      // The pair is drawn while the base freezes and the copy work below runs, so the send waits
      // once for all of them. The draw is account- and turn-scoped and idempotent on the control
      // plane, so a send refused after this point leaves an unused set and nothing else. A restored
      // store whose old refs are gone can still reuse an index the control plane already decided;
      // the draw's answer says so. Only a control plane that predates that answer costs the replay
      // probe's round trip.
      const owner = signedInAccount()
      const pairDraw = createBattleAssignments(turnID).then(async (pair) => ({
        pair,
        decided: pair.decided ?? (await battleAssignmentsDecided(turnID, pair.a.assignmentID)),
      }))
      pairDraw.catch(() => undefined)
      const freezeStartedAt = Date.now()
      const baseExit = yield* withRepositoryMutation(
        chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
        Effect.gen(function* () {
          const latest = yield* promise(() => store.chat(chat._id))
          const checkoutRoot = latest?.canonicalCheckout?.root ?? latest?.repository.root ?? chat.repository.root
          if (
            !latest ||
            latest.status !== "ready" ||
            latest.activeTurnID ||
            latest.checkoutEvicted ||
            (yield* promise(() => store.checkoutEviction(checkoutRoot)))
          ) {
            return yield* Effect.fail(new Error("Arena checkout is currently being evicted"))
          }
          // Only a Git snapshot failure makes the canonical checkout unavailable.
          // Admission refusals above leave the chat ready to resume after restoration.
          return yield* Effect.exit(
            withGit(
              snapshotBase({
                canonical: latest.repository.root,
                permanentRef: allocateBattleBaseRef(chat._id, chat.turnCount),
              }),
            ).pipe(Effect.mapError(error)),
          )
        }),
      )
      if (Exit.isFailure(baseExit)) {
        // A merge can finish conflicting between the reconcile above and here. Blocking the chat
        // for that would close the single-agent escape this guard exists to keep open, so refuse
        // the battle the same way and record what snapshotBase saw.
        const raced = trunkConflictPaths(Cause.squash(baseExit.cause))
        if (raced) {
          yield* recordTrunkState(store, chat._id, { conflicts: raced })
          return yield* Effect.fail(new Error(trunkConflictReason(raced)))
        }
        const detail = Cause.pretty(baseExit.cause)
        const blocked = yield* blockCanonicalCheckout(store, chat, detail)
        return yield* Effect.fail(checkoutError(blocked.blockedReason))
      }
      const base = baseExit.value
      const freezeMs = Date.now() - freezeStartedAt
      const discardBaseRef = base.permanentRef
        ? withRepositoryMutation(
            chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
            withGit(
              removeRef({
                canonical: chat.repository.root,
                ref: base.permanentRef,
                expectedCommit: base.baseCommit,
              }),
            ),
          ).pipe(Effect.ignore)
        : Effect.void
      if (base.root !== chat.repository.root) {
        yield* discardBaseRef
        return yield* Effect.fail(new Error("Canonical checkout root changed outside Arena"))
      }
      const sourceID = SessionID.make(chat.canonicalSessionID)
      const transcript = yield* sessions.messages({ sessionID: sourceID }).pipe(
        Effect.mapError(error),
        Effect.onError(() => discardBaseRef),
      )
      const transcriptHash = digest(transcript)
      if (base.canonicalHead !== chat.currentCanonicalSHA && transcriptHash !== chat.canonicalTranscriptHash) {
        yield* discardBaseRef
        return yield* Effect.fail(
          new Error("Arena canonical Git state and transcript changed without a reconciled single-agent turn"),
        )
      }
      const pruneToolOutputBefore = yield* contestantPruneBoundary(store, chat._id, transcript)
      const copyConfiguration = yield* promise(() => arenaCopyConfiguration(base.root)).pipe(
        Effect.onError(() => discardBaseRef),
      )
      const copyManifestID = `${turnID}|copy-manifest`
      const ignoredSeedID = `${turnID}|ignored-seed`
      const warmStartedAt = Date.now()
      // Warming can finish while snapshotBase waits for the repository lock. Keep
      // this turn's admitted snapshot, but read the generation published by that work.
      const currentChat = yield* promise(() => store.chat(chat._id)).pipe(Effect.onError(() => discardBaseRef))
      const warmChat = { ...chat, warmGeneration: currentChat?.warmGeneration }
      const reused = yield* reuseWarmPairForTurn(store, warmChat, base, copyConfiguration, copyManifestID).pipe(
        Effect.onError(() => discardBaseRef),
      )
      const copyManifest = reused
        ? reused.copyManifest
        : ({
            ...(yield* promise(() =>
              createIgnoredContentSnapshot({
                canonical: base.root,
                policy: copyConfiguration,
                scan: watcherBackendUnavailable() !== undefined,
              }),
            ).pipe(Effect.onError(() => discardBaseRef))),
            manifestID: copyManifestID,
          } satisfies CopyManifest)
      turnCopyManifests.set(turnID, copyManifest)
      const discardUnactivatedCopy = Effect.all(
        [promise(() => store.artifacts.deleteOne({ _id: copyManifestID, turnID })), discardBaseRef],
        { discard: true },
      ).pipe(Effect.ensuring(Effect.sync(() => turnCopyManifests.delete(turnID))))
      yield* promise(() =>
        store.storeArtifact({
          _id: copyManifestID,
          turnID,
          kind: "other",
          mimeType: "application/json",
          encoding: "json",
          compression: "none",
          data: encoder.encode(JSON.stringify(copyManifest)),
          createdAt: new Date(copyManifest.createdAt),
        }),
      ).pipe(Effect.onError(() => discardUnactivatedCopy.pipe(Effect.ignore)))
      // Refresh invalidates environment trust, but the session and its process-local port bank
      // can still be reused after the fork's own transcript and port checks.
      const warmForksTrusted = isWarmPairPreparedHere(store, chat._id, chat.turnCount)
      const warmPreparation =
        reused?.warmPreparation ??
        (yield* claimWarmPairForRefresh(store, warmChat).pipe(
          Effect.onError(() => discardUnactivatedCopy.pipe(Effect.ignore)),
        ))
      const warmMs = Date.now() - warmStartedAt
      const warmPath: TurnSetupTimings["warmPath"] = reused ? "reused" : warmPreparation ? "refreshed" : "cold"
      const lowDiskSpace = yield* checkBattleDiskSpace({
        chat,
        root: base.root,
        baseTree: base.baseTree,
        manifest: copyManifest,
        warmPath,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not check disk space before a battle", { chatID: chat._id, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      )
      // Before the pair is placed: nothing a contestant or a terminal left beside a worktree since
      // the pair was prepared reaches this turn's contestants.
      yield* sweepSlotPool(
        store,
        chat,
        new Set(
          [warmPreparation?.worktrees.a?.directory, warmPreparation?.worktrees.b?.directory].filter(
            (directory): directory is string => directory !== undefined,
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not sweep a chat's worktree directory", { chatID: chat._id, cause }),
        ),
      )
      // Whatever the pair became, this turn owns it now; nothing is left to keep warm. The
      // worktrees' own watches keep running: they cover the battle too, up to the next sync.
      warmMarks.delete(warmPairKey(chat._id, chat.turnCount))
      yield* discardWarmSeal(store, chat._id)
      // Before anything else takes this index: a decided set means an earlier battle used it.
      const assignmentWaitStartedAt = Date.now()
      const drawn = yield* promise(() => pairDraw).pipe(
        Effect.onError(() => discardUnactivatedCopy.pipe(Effect.ignore)),
      )
      const assignmentWaitMs = Date.now() - assignmentWaitStartedAt
      if (drawn.decided) {
        yield* discardUnactivatedCopy
        yield* skipDecidedTurnIndex(store, chat)
        return yield* Effect.fail(new DecidedTurnIndexError(turnID))
      }
      const pair = drawn.pair
      const placed = {
        a: assignment(pair.a),
        b: assignment(pair.b),
      }
      const now = new Date()
      const session = arenaCredentials()
      const turn: TurnDocument = {
        _id: turnID,
        ...(session?.mode === "hosted" ? { accountId: session.researchAccountID } : {}),
        chatID: chat._id,
        build,
        ...(admittedParticipantID ? { participantID: admittedParticipantID } : {}),
        ...(owner ? { userId: owner } : {}),
        turnIndex: chat.turnCount,
        userPrompt: prompt,
        ...(contestantPrompt.summary.length > 0 ? { userAttachments: contestantPrompt.summary } : {}),
        ...(admitted?.message ? { commandInstructions: admitted.message.text } : {}),
        frozenBaseSHA: base.baseCommit,
        ...(base.permanentRef
          ? {
              baseSnapshot: {
                canonicalHead: base.canonicalHead,
                tree: base.baseTree,
                indexTree: base.indexTree,
                permanentRef: base.permanentRef,
              },
            }
          : {}),
        copySnapshot: {
          manifestID: copyManifestID,
          ignoredSeedID,
          resolvedPolicy: copyManifest.resolvedPolicy,
        },
        ...(lowDiskSpace ? { lowDiskSpace } : {}),
        setupTimings: {
          preCreationMs: now.getTime() - sendStartedAt,
          admissionWaitMs,
          freezeMs,
          warmPath,
          warmMs,
          assignmentWaitMs,
        },
        ...(warmPreparation ? { warmPreparation } : {}),
        sourceCanonicalSessionID: sourceID,
        autoAccept,
        canonicalTranscriptHash: transcriptHash,
        pair: [pair.a.assignmentID, pair.b.assignmentID],
        ...(pair.decisionEpoch ? { decisionEpoch: pair.decisionEpoch } : {}),
        placement: placed,
        runIDs: {
          a: operationID({ turnID, operation: "run", side: "a" }),
          b: operationID({ turnID, operation: "run", side: "b" }),
        },
        state: "creating",
        transitionTimestamps: { creating: now },
        finalizedSides: [],
        selectableSides: [],
        comparisonState: "pending",
        createdAt: now,
        updatedAt: now,
      }
      if (activeNormalTurns.active(chat.canonicalSessionID)) {
        yield* discardUnactivatedCopy
        return yield* Effect.fail(new Error("Arena chat has an active normal turn"))
      }
      activatingBattles.add(chat.canonicalSessionID)
      if (activeNormalTurns.active(chat.canonicalSessionID)) {
        activatingBattles.delete(chat.canonicalSessionID)
        yield* discardUnactivatedCopy
        return yield* Effect.fail(new Error("Arena chat has an active normal turn"))
      }
      const activation = yield* promise(() =>
        store.activateTurn(chat._id, turn, {
          previous: {
            branch: chat.arenaBranch,
            head: chat.currentCanonicalSHA,
            sessionID: chat.canonicalSessionID,
            transcriptHash: chat.canonicalTranscriptHash,
            transcriptVersion: chat.canonicalTranscriptVersion,
          },
          branch: base.branch,
          head: base.canonicalHead,
          indexTree: base.indexTree,
          sessionID: sourceID,
          transcriptHash,
          transcriptChanged: chat.canonicalTranscriptHash !== transcriptHash,
        }),
      ).pipe(
        Effect.onError(() => discardUnactivatedCopy.pipe(Effect.ignore)),
        Effect.ensuring(Effect.sync(() => activatingBattles.delete(chat.canonicalSessionID))),
      )
      if (!activation.activated) {
        yield* discardUnactivatedCopy
        return yield* respond(store, chat._id)
      }
      const activeTurn = activation.turn
      // The battle owns the chat now, so a goal the chat was left with must not wake it.
      yield* prompts.endGoal(sourceID, "A battle started in this chat").pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not pause the chat's goal", { chatID: chat._id, cause }),
        ),
      )
      yield* executeBattle(
        store,
        activeTurn,
        {
          ...contestantPrompt.prompt,
          ...(command ? { command } : {}),
          // A goal is each side's own; any other portable text serves both.
          ...(admitted && !admitted.goalID ? { expansions: { a: admitted, b: admitted } } : {}),
        },
        warmForksTrusted,
        autoAccept,
        pruneToolOutputBefore,
      ).pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            // An interrupt comes from the stop watchdog, a stuck-stopping discard, or process
            // shutdown; the caller owns the turn's transition instead of aborting it here.
            if (Cause.hasInterruptsOnly(cause)) return
            const detail = Cause.pretty(cause)
            const current = yield* promise(() => store.turn(activeTurn._id))
            if (current?.warmPreparation?.state === "pending") {
              yield* promise(() =>
                store.updateTurn(activeTurn._id, {
                  warmPreparation: { ...current.warmPreparation!, state: "failed", error: causeMessage(cause) },
                }),
              )
            }
            if (current && !isFinalState(current.state) && current.state !== "creation_failed") {
              if (current.state === "creating" || current.state === "worktrees_ready") {
                yield* promise(() => store.transitionTurn(activeTurn._id, "creation_failed")).pipe(Effect.ignore)
              } else if (current.state === "finalizing" || current.state === "stopping") {
                yield* promise(() => store.transitionTurn(activeTurn._id, "finalization_failed")).pipe(Effect.ignore)
              } else if (current.state === "early_selected") {
                yield* promise(() => store.transitionTurn(activeTurn._id, "application_failed")).pipe(Effect.ignore)
              } else if (current.state === "running") {
                yield* promise(() => store.transitionTurn(activeTurn._id, "interrupted_recovery")).pipe(Effect.ignore)
              }
            }
            if (current?.comparisonState !== "skipped") {
              yield* promise(() =>
                store.updateTurn(activeTurn._id, {
                  comparisonState: "failed",
                  failureReason: detail,
                }),
              ).pipe(Effect.ignore)
            }
            const activeChat = yield* promise(() => store.chat(activeTurn.chatID))
            const failed = yield* promise(() => store.turn(activeTurn._id))
            if (!activeChat || activeChat.activeTurnID !== activeTurn._id || !failed) return
            if (
              failed.state !== "creation_failed" &&
              failed.state !== "finalization_failed" &&
              failed.state !== "interrupted_recovery"
            )
              return
            if (failed.state === "creation_failed") gitCorruption.remember(objectStoreKey(activeChat), detail)
            const aborted = yield* abortUnresolved(
              store,
              failed,
              failed.state,
              activeChat,
              failed.state === "creation_failed" ? setupFailureReason(detail) : "Arena battle failed before resolution",
            )
            if (!aborted) return
            yield* Effect.logError("Arena battle failed", { turnID: activeTurn._id, cause })
          }),
        ),
        (battle) => forkTurnWork(activeTurn._id, battle),
      )
      // The chat holds a pair only for its first turn, which now owns it or went without it.
      // After the battle is running, so nothing here can keep an activated turn from starting.
      if (activeTurn.turnIndex === 0 && currentChat?.initialWarmPreparation) {
        yield* writeWarmRecord(store, { kind: "chat", chatID: chat._id }, undefined).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not clear the first turn's warm record", { chatID: chat._id, cause }),
          ),
        )
      }
      return yield* respond(store, chat._id)
    })

    const startTurn = Effect.fn("Arena.startTurn")(function* (
      id: string,
      userPrompt: string,
      rawParticipantID?: string,
      autoAccept = false,
      attachments: readonly ArenaAttachments.Input[] = [],
    ) {
      // Recovery may finish a promotion and warm its next pair. Run it before taking
      // the same chat lock that warming uses, so startup cannot wait on itself.
      const receivedAt = Date.now()
      const store = yield* available()
      const lock = turnStartLock(id)
      // A skipped decided index starts the admission again on the next one, a few times at most.
      const admission = startTurnUnlocked(
        store,
        id,
        userPrompt,
        rawParticipantID,
        receivedAt,
        autoAccept,
        attachments,
      ).pipe(
        Effect.retry({ times: MAX_DECIDED_TURN_SKIPS, while: (cause) => cause instanceof DecidedTurnIndexError }),
        // The chat's lock is held, so no other admission in this chat has taken a ticket.
        Effect.ensuring(Effect.sync(() => admittingBattles.delete(id))),
      )
      return yield* Effect.gen(function* () {
        const immediate = yield* lock.withPermitsIfAvailable(1)(admission)
        if (Option.isSome(immediate)) return immediate.value
        yield* Effect.logInfo("Arena turn waiting for preparation", { chatID: id })
        waitingStarts.set(id, (waitingStarts.get(id) ?? 0) + 1)
        return yield* lock
          .withPermits(1)(admission)
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const waiting = (waitingStarts.get(id) ?? 1) - 1
                if (waiting > 0) waitingStarts.set(id, waiting)
                else waitingStarts.delete(id)
              }),
            ),
          )
      }).pipe(preparationPhase("admission", { chatID: id }))
    })

    // The control plane commits before our local write. Keep the turn stable across both,
    // including a continuation's restore, rollback and run reset. Contestants finalize independently.
    const decisionLocks = KeyedMutex.makeUnsafe<string>()

    const runDecision = Effect.fnUntraced(function* (
      id: string,
      action: Effect.Effect<ReturnType<typeof project>, unknown>,
      discard = false,
    ) {
      const request: DecisionRequest = { abandoned: false }
      const fiber = yield* action.pipe(
        decisionLocks.withLock(id),
        Effect.provideService(DecisionRequest, request),
        Effect.forkIn(scope),
      )
      // Never detach a queued request that has not submitted anything yet.
      const cancelQueued = Effect.suspend(() => {
        if (request.submitted) return Effect.void
        request.abandoned = true
        return Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid)
      })
      if (!discard) return yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => cancelQueued))
      const settled = yield* Fiber.await(fiber).pipe(
        Effect.timeoutOption(Duration.millis(discardRequestMs())),
        Effect.onInterrupt(() => cancelQueued),
      )
      if (Option.isSome(settled)) {
        return Exit.isSuccess(settled.value) ? settled.value.value : yield* Effect.failCause(settled.value.cause)
      }
      yield* cancelQueued
      if (!request.submitted) return yield* Effect.fail(new Error(DISCARD_NOT_STARTED_MESSAGE))
      return yield* respond(request.submitted.store, request.submitted.chatID)
    })

    // A contestant's run reads complete as soon as its answer lands, but its side joins `finalizedSides`
    // only once its result is committed, a second or more later, and a resume cannot be claimed before
    // then. A turn whose sides have all finished also passes through `finalizing` on its way to the vote.
    // Wait for that transition before admitting a reply, Retry or vote against its result.
    const settledDecisionTurn = Effect.fn("Arena.settledDecisionTurn")(function* (
      store: Store,
      id: string,
      sides: readonly Side[],
      recovering = false,
    ) {
      const deadline = Date.now() + REPLY_SETTLE_TIMEOUT_MS
      while (true) {
        const turn = yield* promise(() => store.turn(id))
        if (!turn) return turn
        if (startedByOtherAccount(turn)) return yield* Effect.fail(new ArenaOtherAccountError())
        if (turn.pendingChoice && !recovering)
          return yield* Effect.fail(new Error("Retry saving the accepted choice first"))
        const runs = sides.length ? yield* promise(() => store.runsForTurn(id)) : []
        const settling =
          turn.state === "finalizing" ||
          (turn.state === "running" && turn.finalizedSides?.length === 2) ||
          (turn.state === "running" &&
            sides.some(
              (side) =>
                runs.find((run) => run.side === side)?.runState === "complete" &&
                !(turn.finalizedSides ?? []).includes(side),
            ))
        if (!settling || Date.now() >= deadline) return turn
        yield* Effect.sleep(Duration.millis(50))
      }
    })

    /**
     * Write a released side's files again before its contestant works in them: its recorded result
     * through the same sync every slot gets, the checkout's ignored content cloned anew, and the
     * result refs its next finalize moves on from (`ArenaUnvotedRelease`). Returns what the copy left
     * out, or nothing for a side whose files were not released. The run still reads as released:
     * the caller clears that once every side is back (`resumeSettledRuns`), and a restore done again
     * only writes the same files again.
     */
    const restoreReleasedRun = Effect.fn("Arena.restoreReleasedRun")(function* (
      store: Store,
      turn: TurnDocument,
      run: RunDocument,
    ) {
      if (!run.filesReleasedAt) return
      if (!run.rawHead || !run.finalCommit || !run.finalTree || !run.finalIndexTree || !run.permanentRef) {
        return yield* Effect.fail(new Error(`Arena side ${run.side.toUpperCase()} has no recorded result to restore`))
      }
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const manifest = yield* copyManifestForTurn(store, turn)
      const started = performance.now()
      const restored = yield* syncSlotContent({
        chat,
        directory: run.worktree,
        ...(run.finalBranch ? { branch: run.finalBranch } : {}),
        base: { frozenHead: run.rawHead, indexTree: run.finalIndexTree, workingTree: run.finalTree },
        manifest,
        observeSlot: Effect.succeed({
          complete: false,
          changed: new Set(),
          reason: "its files were released while the battle waited for a vote",
        }),
        indexRebuilt: true,
      })
      // The sync takes Arena's refs out of the host, and the side's next finalize advances these
      // from the recorded result.
      for (const [ref, value] of [
        [run.permanentRef, run.finalCommit],
        [`${run.permanentRef}-index`, run.finalIndexTree],
      ] as const) {
        const written = yield* git.run(["update-ref", ref, value], { cwd: run.worktree })
        if (written.exitCode !== 0) {
          return yield* Effect.fail(
            new Error(`Could not restore ${ref} in ${run.worktree}: ${written.stderr.toString("utf8").trim()}`),
          )
        }
      }
      yield* Effect.logInfo("Arena restored a released contestant worktree", {
        runID: run._id,
        worktree: run.worktree,
        durationMs: Math.round(performance.now() - started),
      })
      return restored.leftOut
    })

    /**
     * Run contestants that had settled once more, after their sides were claimed back out of the
     * finalized set: a reply resumes them with its message, and a Retry continues each without one
     * (`retries`). Each side's `reset` clears its run for it and returns the cleared run; a side
     * whose files were released gets them back first. The turn then finalizes again once every
     * side has settled. A failed restore can give the voter the previous results back until
     * the first reset. Later failures park the battle for Stop's resolution.
     */
    const resumeSettledRuns = Effect.fn("Arena.resumeSettledRuns")(function* (
      store: Store,
      turn: TurnDocument,
      canonical: string,
      sides: readonly { readonly run: RunDocument; readonly reset: Effect.Effect<RunDocument, Error> }[],
      input: {
        readonly claim: { readonly comparisonID?: string; readonly rollback?: () => Promise<void> }
        readonly retries?: ReadonlyMap<Side, SideRetry>
        readonly prompt: ArenaAttachments.ContestantPrompt | undefined
        readonly agent: string
        readonly failure: { readonly message: string } & Record<string, unknown>
      },
    ) {
      const { message: failureMessage, ...failureContext } = input.failure
      let restoring = true
      const resumedRuns = yield* Effect.gen(function* () {
        // An agent in a deleted folder would work in the developer's checkout.
        for (const { run } of sides) {
          if (!(yield* Effect.promise(() => hasOwnCheckout(run.worktree)))) yield* Effect.fail(filesDeleted(run.side))
        }
        // Every released side gets its files back before any run is reset: a reset deletes the run's
        // transcripts and takes it out of the finished set, so a restore that fails after it would
        // leave a battle that can neither resume nor be retried.
        const markRestored = (run: RunDocument) => promise(() => store.updateRun(run._id, { filesReleasedAt: null }))
        // Emptied as the unvoted release empties it, its `.git` kept: the run stays released. One that
        // cannot be emptied all the way stays released too. Marked restored, it would resume on what
        // the emptying left, and each file it took would read as the contestant's deletion, which a
        // vote then applies to the checkout. What is left there waits for the next restore, which
        // writes the whole worktree again, or for the chat's archive.
        const releaseAgain = (run: RunDocument) =>
          Effect.gen(function* () {
            yield* forgetSlot(run.worktree)
            yield* instances.disposeDirectory(run.worktree)
            if (!(yield* Effect.promise(() => isPoolWorktree(run.worktree)))) return
            yield* Effect.promise(() =>
              ArenaUnvotedRelease.emptyWorktree(run.worktree, join(dirname(run.worktree), TRASH_DIRNAME)),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not empty a side whose restore did not finish", {
                runID: run._id,
                cause,
              }),
            ),
          )
        const released = sides.flatMap(({ run }) => (run.filesReleasedAt ? [run] : []))
        // Never delete a path from the other side's listing. A build can replace an ignored
        // symlink with a directory between copies, making that path point at tracked source.
        const restore = Effect.gen(function* () {
          const [a, b] = yield* Effect.forEach(released, (run) => restoreReleasedRun(store, turn, run))
          return a && b ? differentlyLeftOut(a, b) : []
        })
        yield* Effect.gen(function* () {
          if ((yield* restore).length === 0) return
          // A transient hold may already be gone. Retry once without reusing a partial copy.
          yield* Effect.forEach(released, (run) => forgetSlot(run.worktree), { discard: true })
          const differing = yield* restore
          if (differing.length > 0) {
            const paths = differing.slice(0, 20).join(", ")
            yield* Effect.fail(
              new Error(`Restored sides still differ. Try again once these files stop changing: ${paths}`),
            )
          }
        }).pipe(Effect.onError(() => Effect.forEach(released, releaseAgain, { discard: true })))
        restoring = false
        if (input.claim.rollback) yield* promise(() => store.clearComparison(turn._id, input.claim.comparisonID))
        return yield* Effect.forEach(sides, ({ run, reset }) =>
          (run.filesReleasedAt ? markRestored(run) : Effect.void).pipe(
            Effect.andThen(reset),
            Effect.tap((reset) => bindRun(reset, turn.chatID)),
          ),
        )
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (restoring) {
              if (input.claim.rollback) {
                yield* promise(input.claim.rollback)
              } else {
                const restored = yield* promise(() =>
                  store.restoreRunningReplySides(
                    turn,
                    sides.map(({ run }) => run),
                  ),
                )
                // The other side may have tried to finalize while ours was still claimed.
                if (restored?.finalizedSides?.length === 2) yield* finalizeReadyTurn(store, restored, canonical)
              }
              return yield* Effect.failCause(cause)
            }
            yield* promise(() => store.updateTurn(turn._id, { comparisonState: "failed" }))
            const current = yield* promise(() => store.turn(turn._id))
            if (current?.state === "running") yield* promise(() => store.transitionTurn(turn._id, "finalizing"))
            yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
            yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
            return yield* Effect.failCause(cause)
          }),
        ),
      )
      const continuation = Effect.gen(function* () {
        const outcomes = yield* Effect.forEach(
          resumedRuns,
          (run) =>
            settleSide(
              store,
              turn,
              {
                side: run.side,
                turnID: run.turnID,
                runID: run._id,
                sessionID: SessionID.make(run.rootSessionID),
                retry: input.retries?.get(run.side),
                worktree: { name: `turn-${turn.turnIndex}-${run.side}`, directory: run.worktree },
                assignment: run.assignment,
              },
              input.prompt,
              input.agent,
              true,
            ),
          { concurrency: 2 },
        )
        const current = yield* promise(() => store.turn(turn._id))
        if (outcomes.some(Exit.isFailure)) {
          // A side that is still working settles the turn when it finishes, as the battle's first
          // settlement waits for both sides. Stopping now would show a stopped battle with that
          // side still running and nothing either side could keep.
          const resumedSides = new Set(resumedRuns.map((run) => run.side))
          const working = (["a", "b"] as const).some(
            (side) => !resumedSides.has(side) && !current?.finalizedSides?.includes(side),
          )
          if (current?.state === "running" && working) return
          yield* promise(() => store.updateTurn(turn._id, { comparisonState: "failed" }))
          if (current?.state === "running") yield* promise(() => store.transitionTurn(turn._id, "finalizing"))
          yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
          yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
          yield* cancelStopWatchdog(turn._id)
          return
        }
        yield* finalizeReadyTurn(store, turn, canonical)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (Cause.hasInterruptsOnly(cause)) return
            const current = yield* promise(() => store.turn(turn._id))
            if (current?.state === "running") {
              yield* promise(() => store.transitionTurn(turn._id, "finalizing"))
              yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
              yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
            } else if (current?.state === "finalizing") {
              yield* promise(() => store.transitionTurn(turn._id, "finalization_failed"))
              yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
            } else if (current?.state === "finalization_failed") {
              yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
            } else if (current?.state === "stopping") {
              yield* promise(() => store.transitionTurn(turn._id, "awaiting_stop_resolution"))
            }
            yield* Effect.logError(failureMessage, { turnID: turn._id, ...failureContext, cause })
          }).pipe(Effect.catchCause(() => Effect.logError(failureMessage, { cause }))),
        ),
      )
      yield* forkTurnWork(turn._id, continuation)
    })

    // Keep messages in order while a template runs, without blocking Stop or a vote.
    const replyLocks = KeyedMutex.makeUnsafe<string>()
    const reply = Effect.fn("Arena.reply")(function* (
      id: string,
      userPrompt: string,
      target: ReplyTarget,
      attachments: readonly ArenaAttachments.Input[] = [],
      replyID?: string,
    ) {
      const store = yield* available()
      const text = userPrompt.trim()
      if (!text && attachments.length === 0) return yield* Effect.fail(new Error("Arena reply cannot be empty"))
      const { prompt } = yield* ArenaAttachments.prepare(text, attachments, image.normalize)
      const chatID = yield* replyLocks.withLock(id)(
        admitReply(store, id, target, { ...prompt, replyID, followUpTarget: followUpTarget(target) }, text),
      )
      return yield* respond(store, chatID, true)
    })

    /**
     * `/goal pause` and `/goal clear` change the goal of each side that has one to change, at once:
     * the step that runs goes on, and the side ends after it. They are no message and no steer.
     */
    const controlGoals = Effect.fn("Arena.controlGoals")(function* (
      runs: readonly RunDocument[],
      command: ArenaCommand,
      canonical: string,
    ) {
      const changes = yield* Effect.forEach(runs, (run) =>
        Effect.exit(
          expandForSide({ sessionID: SessionID.make(run.rootSessionID), worktree: run.worktree }, command, canonical),
        ),
      )
      const refused = changes.find(Exit.isFailure)
      if (refused && !changes.some(Exit.isSuccess)) return yield* Effect.failCause(refused.cause)
      yield* Effect.forEach(
        changes,
        (change) => (Exit.isSuccess(change) && change.value ? change.value.commit : Effect.void),
        { discard: true },
      )
    })

    const admitReply = Effect.fn("Arena.admitReply")(function* (
      store: Store,
      id: string,
      target: ReplyTarget,
      prepared: ArenaAttachments.ContestantPrompt,
      text: string,
    ) {
      const requestedSides: readonly Side[] = target === "both" ? ["a", "b"] : [target]
      const turn = yield* decisionLocks.withLock(id)(settledDecisionTurn(store, id, requestedSides))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      if (turn.state !== "running" && turn.state !== "awaiting_vote") {
        return yield* Effect.fail(new Error("Arena replies can only be sent before the battle is resolved"))
      }
      // A concurrent Retry can reopen the same turn while its state still reads running.
      // Check again under the decision lock before committing any part of this reply.
      const superseded = promise(() => store.turn(id)).pipe(
        Effect.map(
          (now) =>
            !now ||
            (now.state !== "running" && now.state !== "awaiting_vote") ||
            !!now.pendingChoice ||
            !!now.resolution ||
            (now.decisionRevision ?? 0) !== (turn.decisionRevision ?? 0),
        ),
      )
      const commitReply = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          if (yield* superseded) return yield* Effect.fail(new Error(REPLY_TOO_LATE))
          return yield* effect
        }).pipe(decisionLocks.withLock(id))

      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const source = yield* sessions.get(SessionID.make(turn.sourceCanonicalSessionID)).pipe(Effect.mapError(error))
      const agent = source.agent ?? "build"
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const selected = requestedSides.map((side) => runs.find((run) => run.side === side))
      if (selected.some((run) => !run)) {
        return yield* Effect.fail(new Error("Arena reply target is unavailable"))
      }
      const canonical = chat.repository.root
      const command = text.startsWith("/")
        ? yield* inDirectory(canonical, prompts.resolveCommand(text)).pipe(Effect.mapError(error))
        : undefined
      const control = goalControl(command)
      if (command && (control === "pause" || control === "clear")) {
        yield* commitReply(controlGoals(selected as RunDocument[], command, canonical))
        return turn.chatID
      }
      // One allowance for replies to one contestant and one for replies to both; each refuses only its own.
      const replyTarget = followUpTarget(target)
      const confirmed = confirmedLimitFor(turn, replyTarget)
      const limit = confirmed ?? (yield* promise(() => checkBattleReply(turn._id, replyTarget)))
      if (limit) {
        if (!confirmed) yield* commitReply(promise(() => store.recordBattleLimit(turn._id, limit, replyTarget)))
        return yield* Effect.fail(new BattleLimitError(limit))
      }
      const selectedRuns = selected as RunDocument[]
      // A reply to both while one side still works and the other has finished goes to each the way
      // it can take it: the finished side resumes and the working side is steered, with one message.
      const finished = selectedRuns.filter((run) => run.runState === "complete")
      const working = selectedRuns.filter((run) => run.runState === "pending")
      if (finished.length + working.length !== selectedRuns.length) {
        return yield* Effect.fail(new Error("Arena reply target cannot take a message right now"))
      }
      if (turn.state === "awaiting_vote" && working.length > 0) {
        return yield* Effect.fail(new Error("Arena replies after the battle finished can only resume contestants"))
      }
      // Checked before anything is claimed, so a refused steer leaves both sides untouched.
      if (working.some((run) => interruptingSteers.has(run._id) || discardingSteers.has(run._id))) {
        return yield* Effect.fail(new Error("Arena steer mutation is already in progress"))
      }
      // A steer would reach the model before the message it follows.
      for (const run of working) {
        const starting = run.startedAt === undefined && parseCommand(turn.userPrompt) !== undefined
        if (starting || (yield* unsentPrompt(run))) {
          const side = run.side.toUpperCase()
          return yield* Effect.fail(
            new Error(`Agent ${side} is still running the command you sent. Send your message once it has started.`),
          )
        }
      }
      // Every side's command runs before any side is claimed or sent to, so one that fails is an error
      // in the composer and reaches nobody. A released side has no files yet: its command runs once
      // they are back (`promptForSide`).
      const expansions: Partial<Record<Side, CommandExpansion>> = {}
      if (command && command.kind !== "compact") {
        let shared: CommandExpansion | undefined
        for (const run of selectedRuns) {
          if (run.filesReleasedAt && !isPortable(command)) continue
          const prepared = shared
            ? { value: shared }
            : yield* unlessHalted(
                superseded,
                expandForSide(
                  { sessionID: SessionID.make(run.rootSessionID), worktree: run.worktree },
                  command,
                  canonical,
                ).pipe(
                  Effect.mapError((cause) =>
                    command.name === "goal" && selectedRuns.length > 1
                      ? new Error(`Side ${run.side.toUpperCase()}: ${cause.message}`)
                      : cause,
                  ),
                ),
              )
          if (!prepared) return yield* Effect.fail(new Error(REPLY_TOO_LATE))
          const expansion = prepared.value
          if (expansion) expansions[run.side] = expansion
          if (isPortable(command) && !expansion?.goalID) shared = expansion
        }
      }
      const prompt: ArenaAttachments.ContestantPrompt = command ? { ...prepared, command, expansions } : prepared
      // A working side's gate is held from this check to its steer's admission, so the side cannot
      // close its turn in between and leave the steer in Core's inbox with no runner to deliver it.
      yield* withSteerGates(
        working.map((run) => run._id),
        Effect.gen(function* () {
          const closing = working.find((run) => closingRuns.has(run._id))
          if (closing) {
            return yield* Effect.fail(new ArenaSideClosingError(closing.side))
          }
          // The command above can outlast the battle, and a steer would wake a side that has settled.
          if (working.length > 0) {
            const now = yield* promise(() => store.turn(turn._id))
            const latest = yield* promise(() => store.runsForTurn(turn._id))
            const open = latest.filter((run) => run.runState === "pending").map((run) => run._id)
            if (now?.state !== "running" || working.some((run) => !open.includes(run._id))) {
              return yield* Effect.fail(new Error(REPLY_TOO_LATE))
            }
          }
          const finishedSides = finished.map((run) => run.side)
          const claimed =
            finished.length === 0
              ? undefined
              : yield* promise(async () =>
                  turn.state === "awaiting_vote"
                    ? store.claimReplyContinuation(turn._id, finishedSides)
                    : store.claimRunningReplyContinuation(turn._id, finishedSides),
                )
          // Nothing goes to either side when the resume cannot be claimed, so both always get the
          // same message, and the reply fails so the app keeps it rather than clearing it as sent.
          if (claimed && !claimed.claimed) {
            return yield* Effect.fail(new Error(REPLY_TOO_LATE))
          }
          if (claimed) {
            yield* resumeSettledRuns(
              store,
              turn,
              chat.repository.root,
              finished.map((run) => ({ run, reset: promise(() => store.resetRunForReply(run._id)) })),
              {
                claim: claimed,
                prompt,
                agent,
                failure: { message: "Arena completed-result reply failed", target },
              },
            )
          }
          if (command?.kind === "compact") {
            yield* Effect.forEach(
              working,
              (run) =>
                inDirectory(
                  run.worktree,
                  prompts.compact({ sessionID: SessionID.make(run.rootSessionID), wait: false }),
                ),
              { discard: true },
            )
            return
          }
          yield* promise(() => store.countSteer(turn._id))
          // One send time for both sides; the inbox stamps delivery, which differs per side.
          const sentAt = Date.now()
          yield* Effect.forEach(
            working,
            (run) => {
              const sessionID = SessionID.make(run.rootSessionID)
              const expansion = expansions[run.side]
              const sent = command
                ? expandedPrompt(prompt, command, expansion, { host: canonical, worktree: run.worktree })
                : prompt
              const goalMessageID = expansion?.goalID ? MessageID.ascending() : undefined
              return allowReading(run.worktree, sessionID, sent.readable).pipe(
                Effect.tap(() =>
                  Effect.sync(() =>
                    recordSideInputs(
                      { rootSessionID: run.rootSessionID, turnID: run.turnID, side: run.side, worktree: run.worktree },
                      sent,
                    ),
                  ),
                ),
                Effect.tap(
                  Effect.fnUntraced(function* () {
                    const goalID = expansion?.goalID
                    if (goalID && goalMessageID) {
                      const previous = yield* prompts.goal(sessionID)
                      queuedGoals.set(goalMessageID, { sessionID, goalID, previous, at: goalsQueued++ })
                    }
                    yield* commitCommand(run._id, sessionID, expansion)
                    if (goalID) yield* promise(() => store.updateRun(run._id, { goal: true }))
                  }),
                ),
                Effect.andThen(startedSystem(run.worktree, SessionID.make(run.rootSessionID), run.promptMessageID)),
                Effect.flatMap((system) =>
                  inDirectory(
                    run.worktree,
                    prompts.steer({
                      sessionID: SessionID.make(run.rootSessionID),
                      ...(goalMessageID && { messageID: goalMessageID }),
                      model: {
                        providerID: ProviderV2.ID.make("arena"),
                        modelID: ModelV2.ID.make(contestant.id),
                      },
                      agent: sent.agent ?? agent,
                      variant: "high",
                      system: system ?? contestantSystemInstruction(run.worktree),
                      parts: sent.parts,
                      ...(sent.files && { files: sent.files }),
                      metadata: {
                        ...sent.metadata,
                        [ARENA_SENT_AT]: sentAt,
                        arenaFollowUp: turn._id,
                        ...(prompt.replyID && { arenaReplyID: prompt.replyID }),
                        ...(prompt.followUpTarget && { arenaFollowUpTarget: prompt.followUpTarget }),
                      },
                    }),
                  ),
                ),
                Effect.onError(() =>
                  goalMessageID ? withdrawGoals([goalMessageID]).pipe(Effect.ignore) : Effect.void,
                ),
              )
            },
            { concurrency: 2, discard: true },
          ).pipe(
            Effect.catchCause((cause) => Effect.logError("Arena reply failed", { turnID: turn._id, target, cause })),
          )
        }),
      ).pipe(commitReply)
      return turn.chatID
    })

    /**
     * Retry every side of the battle that can go on (`battleRetries`), together. A failed side runs
     * again from its last finished step, a side the engine's restart cut off resumes with a note to
     * check its state first, and a side whose model finished but whose result was not saved is only
     * saved again. A side that finished keeps its result, and the vote waits for every retried side.
     */
    const retryBattle = Effect.fn("Arena.retryBattle")(function* (turnID: string) {
      const store = yield* available()
      const chatID = yield* decisionLocks.withLock(turnID)(admitRetry(store, turnID))
      return yield* respond(store, chatID, true)
    })

    const admitRetry = Effect.fn("Arena.admitRetry")(function* (store: Store, turnID: string) {
      const turn = yield* settledDecisionTurn(store, turnID, [])
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${turnID}`))
      // Retry continues the same contestant assignment. The proxy checks paid follow-up calls,
      // while an original answer or a local save can still finish.
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const deleted = new Set<Side>()
      for (const { run } of battleRetries(turn, runs)) {
        if (!(yield* Effect.promise(() => hasOwnCheckout(run.worktree)))) deleted.add(run.side)
      }
      // A side without files has failed for good. The other one goes on, or can be chosen, without it.
      const current = yield* Effect.forEach(runs, (run) =>
        deleted.has(run.side)
          ? promise(() =>
              store.updateRun(run._id, {
                runState: "error",
                error: [run.error, SIDE_FILES_DELETED_MESSAGE].filter(Boolean).join("\n"),
              }),
            )
          : Effect.succeed(run),
      )
      const retries = battleRetries(turn, current)
      if (retries.length === 0) {
        const [side] = deleted
        return yield* Effect.fail(side ? filesDeleted(side) : new Error("This battle cannot be retried"))
      }
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const source = yield* sessions.get(SessionID.make(turn.sourceCanonicalSessionID)).pipe(Effect.mapError(error))
      const sides = retries.map((retry) => retry.run.side)
      const parked = turn.state === "awaiting_stop_resolution" ? "awaiting_stop_resolution" : "awaiting_vote"
      const claimed = yield* promise(async () =>
        turn.state === "running"
          ? store.claimRunningReplyContinuation(turn._id, sides)
          : store.claimReplyContinuation(turn._id, sides, parked),
      )
      if (!claimed.claimed) {
        return yield* Effect.fail(new Error("The battle changed before the retry started. Try again."))
      }
      yield* resumeSettledRuns(
        store,
        turn,
        chat.repository.root,
        retries.map((retry) => ({ run: retry.run, reset: resetForRetry(store, retry.run, retry.action) })),
        {
          claim: claimed,
          retries: new Map(retries.map((retry) => [retry.run.side, sideRetry(turn._id, retry.run, retry.action)])),
          prompt: undefined,
          agent: source.agent ?? "build",
          failure: { message: "Arena battle retry failed", turnID },
        },
      )
      return turn.chatID
    })

    /** Read from the run before its reset clears the failure. */
    function sideRetry(battleID: string, run: RunDocument, action: RetryAction): SideRetry {
      if (action === "resume") return { action, battleID }
      if (action === "save") return { action }
      if (runFailure(run) !== "background_wait") return { action }
      return { action, backgroundWaitAt: (run.completedAt ?? run.updatedAt).getTime() }
    }

    /**
     * Clear a side for its Retry. A resumed side closes the responses the restart cut off. A failed
     * side drops its failed step's messages first, like an automatic retry's partial parts, so the
     * pane does not show a half answer above the new one: 2.0 continues a cut step instead of
     * failing it, so one run can hold a half answer and a continuation note per attempt. A side
     * that is only saved keeps every message, its answer included.
     */
    const resetForRetry = Effect.fn("Arena.resetForRetry")(function* (
      store: Store,
      run: RunDocument,
      action: RetryAction,
    ) {
      if (action === "resume") {
        yield* closeInterruptedResponses(run)
        return yield* promise(() => store.resetRunForReply(run._id))
      }
      if (action === "continue") {
        const root = SessionID.make(run.rootSessionID)
        const abandoned = run.promptMessageID
          ? abandonedAttempts(yield* sessions.canonicalMessages(root), run.promptMessageID)
          : new Set<string>()
        const removed = new Set([
          ...abandoned,
          ...(run.terminalAssistantMessageID ? [run.terminalAssistantMessageID] : []),
        ])
        yield* inDirectory(
          run.worktree,
          Effect.forEach(
            removed,
            (messageID) => sessions.removeMessage({ sessionID: root, messageID: MessageID.make(messageID) }),
            { discard: true },
          ),
        )
      }
      const modelRetry = action === "continue" && runFailure(run) === "model"
      yield* promise(() => store.resetRunForReply(run._id))
      return yield* promise(() =>
        store.updateRun(run._id, {
          manualRetries: (run.manualRetries ?? 0) + 1,
          ...(modelRetry ? { modelRetries: (run.modelRetries ?? 0) + 1 } : {}),
        }),
      )
    })

    const disposeRunSessions = Effect.fn("Arena.disposeRunSessions")(function* (run: RunDocument) {
      const root = SessionID.make(run.rootSessionID)
      const ids = [...(yield* descendants(root)), root]
      yield* Effect.forEach(ids, (sessionID) => sessions.remove(sessionID).pipe(Effect.ignore), {
        discard: true,
      })
      // V2 remembers Auto Accept by session, so releasing a directory must clear its sessions.
      for (const id of ids) clearArenaAutoAccept(id)
      clearToolExecutionEnvironment(root)
    })

    const captureRunServices = Effect.fn("Arena.captureRunServices")(function* (store: Store, run: RunDocument) {
      const services = yield* discoverRunServices(run)
      yield* promise(() => store.updateRun(run._id, { services }))
      return services
    })

    const stopRunServices = Effect.fn("Arena.stopRunServices")(function* (store: Store, run: RunDocument) {
      const captured = yield* captureRunServices(store, run)
      const candidates = [...(run.services ?? []), ...captured].filter((service) => service.kind !== "environment")
      const services = [
        ...new Map(
          candidates.map((service) => [
            service.managedTerminalID
              ? `terminal:${service.managedTerminalID}`
              : `group:${service.processGroupID ?? "unknown"}:${service.command}:${service.relativeCwd}`,
            service,
          ]),
        ).values(),
      ]
      const stopped = yield* promise(() => stopOwnedServices(services, { worktree: run.worktree, graceMs: 250 }))
      yield* promise(() =>
        store.updateRun(run._id, {
          services: [...captured.filter((service) => service.kind === "environment"), ...services],
        }),
      )
      return stopped
    })

    /**
     * End what a stopped run holds besides its worktree: its preview route and its sessions. Returns
     * the services it had, every route inactive, as the record the run keeps of its environment.
     */
    const endRunEnvironment = Effect.fnUntraced(function* (
      store: Store,
      run: RunDocument,
      at: Date,
      keepSessions = false,
    ) {
      yield* promise(() => endOwnership(run.worktree))
      const latest = yield* promise(() => store.run(run._id))
      const historicalPreview = previewRoute(run.worktree)
      const historicalServices = [
        ...(historicalPreview ? [previewEnvironmentService(historicalPreview, at)] : []),
        ...(latest?.services ?? [])
          .filter((service) => service.kind !== "environment")
          .map((service) => ({
            ...service,
            proxyRoutes: service.proxyRoutes.map((route) => ({ ...route, active: false })),
          })),
      ]
      if (!keepSessions) yield* disposeRetainedSessions(run)
      return historicalServices
    })

    const disposeRetainedSessions = (run: RunDocument) =>
      disposeRunSessions(run).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena retained session cleanup failed", { runID: run._id, cause }),
        ),
      )

    /** Delete a run's contestant temp directory once its sessions are gone and nothing writes to it. */
    const removeContestantTmp = (run: RunDocument) =>
      promise(() => rm(ArenaContestant.tmpDirectory(run.rootSessionID), { recursive: true, force: true })).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Arena could not remove a contestant temp directory", { runID: run._id, cause }),
        ),
      )

    const removeStoppedRun = Effect.fn("Arena.removeStoppedRun")(function* (
      store: Store,
      chat: ChatDocument,
      run: RunDocument,
      options?: { readonly background?: boolean; readonly gitless?: boolean; readonly keepSessions?: boolean },
    ) {
      const at = new Date()
      const historicalServices = yield* endRunEnvironment(store, run, at, options?.keepSessions)
      yield* removeContestantTmp(run)
      yield* forgetSlot(run.worktree)
      const withLock = options?.background ? withBackgroundRepositoryMutation : withRepositoryMutation
      // Git cannot run in a checkout that is gone or whose Git is broken (`checkoutGitless`). The worktree
      // lives inside the checkout (`isolatedRoot`), so it went with a checkout that is gone, and the
      // archive deletes it with the rest of the chat's directory otherwise (`retireSlotPool`).
      if (!options?.gitless)
        yield* withLock(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          inDirectory(chat.repository.root, worktrees.remove({ directory: run.worktree, keepBranch: false })),
        ).pipe(gitDeadline("removing the contestant worktree"))
      yield* promise(() =>
        store.updateRun(run._id, {
          retention: "none",
          services: historicalServices,
          worktreeRemovedAt: at,
          projectRegistrationRemovedAt: at,
        }),
      )
    })

    /**
     * Let go of a stopped run's worktree without removing it: the next pair adopts it, and only
     * what changed since is written again. The run gives up everything it held in the directory
     * (its preview route, its sessions, the directory's instance and preparation), so nothing is
     * left writing into it. The run's release marker is written last, since that write is what
     * makes the worktree free; the worktree's watch keeps running until it is adopted.
     */
    const releaseRunSlot = Effect.fn("Arena.releaseRunSlot")(function* (store: Store, run: RunDocument) {
      const at = new Date()
      const historicalServices = yield* endRunEnvironment(store, run, at)
      yield* stopPreparation(run.worktree)
      yield* instances.disposeDirectory(run.worktree)
      markSlotStopped(run.worktree)
      // The run's sessions are gone with the instance, so nothing writes to its temp directory.
      yield* removeContestantTmp(run)
      yield* promise(() =>
        store.updateRun(run._id, {
          retention: "none",
          services: historicalServices,
          worktreeRemovedAt: at,
          projectRegistrationRemovedAt: at,
        }),
      )
    })

    const watchChat = (chatID: string) =>
      Effect.sync(() => {
        watchedChats.set(chatID, (watchedChats.get(chatID) ?? 0) + 1)
      })
    const unwatchChat = (chatID: string) =>
      Effect.sync(() => {
        const open = (watchedChats.get(chatID) ?? 1) - 1
        if (open > 0) {
          watchedChats.set(chatID, open)
          return
        }
        watchedChats.delete(chatID)
        unwatchedSince.set(chatID, Date.now())
      })

    /** The chat's contestant worktrees that hold a loaded instance. */
    const loadedWorktrees = Effect.fnUntraced(function* (chat: ChatDocument) {
      const pool = slotPool(chat)
      const names = yield* Effect.promise(() => readdir(pool).catch(() => [] as string[]))
      const worktrees = names.flatMap((name) =>
        name === TRASH_DIRNAME || hostedWorktree(name) !== undefined ? [] : [join(pool, name)],
      )
      return yield* Effect.filter(worktrees, (directory) => instances.loaded(directory))
    })

    /**
     * Dispose the instances of an idle chat's contestant worktrees. Nothing else changes: a retained
     * winner keeps its services, the warm pair stays trusted, and both boot again at the next send.
     * A worktree still being prepared keeps the whole chat loaded until a later pass.
     */
    const unloadChat = Effect.fnUntraced(function* (store: Store, chatID: string) {
      const chat = yield* promise(() => store.chat(chatID))
      if (!chat || chat.status !== "ready" || watchedChats.has(chatID)) return
      const worktrees = yield* loadedWorktrees(chat)
      if (worktrees.length === 0 || worktrees.some((directory) => preparations.has(directory))) return
      for (const directory of worktrees) {
        // The retained winner's commands (its dev server) run on until the next send releases it, unless
        // the folder had to start them itself.
        if (yield* hostsRunningCommands(directory)) continue
        yield* stopPreparation(directory)
        yield* instances.disposeDirectory(directory, { keepShells: true })
      }
      yield* Effect.logInfo("Arena unloaded an idle chat", { chatID, worktrees: worktrees.length })
    })

    const unloadIdleChats = Effect.fnUntraced(function* () {
      const store = yield* getStore
      const now = Date.now()
      const chats = yield* promise(() => store.chats.find({ status: "ready" }).toArray())
      for (const chat of chats) {
        if (watchedChats.has(chat._id)) continue
        const since = unwatchedSince.get(chat._id)
        if (since === undefined) {
          unwatchedSince.set(chat._id, now)
          continue
        }
        if (now - since < idleUnloadMs() || (yield* loadedWorktrees(chat)).length === 0) continue
        yield* turnStartLock(chat._id).withPermits(1)(unloadChat(store, chat._id))
      }
    })

    /**
     * Stop the servers agents left running in a chat nobody has watched for `unwatchedServersMs`:
     * both sides' of a battle waiting for its vote, or the retained winner's after one. A server
     * something is still connected to, such as a preview open in a browser, keeps running, and so does
     * everything in a chat with a terminal open in one of its worktrees. Nothing else changes: the
     * vote and a reply work as before, and the side's Preview goes away with its server.
     */
    const stopUnwatchedServers = Effect.fn("Arena.stopUnwatchedServers")(function* (store: Store, chatID: string) {
      const wanted = () => watchedChats.has(chatID) || waitingStarts.has(chatID)
      // A battle no client has opened since the engine started has waited since it finished.
      const since = unwatchedSince.get(chatID) ?? 0
      const chat = yield* promise(() => store.chat(chatID))
      if (!chat || chat.status === "archived" || chat.checkoutEvicted || wanted()) return
      if (activeNormalTurns.active(chat.canonicalSessionID)) return
      const turn = chat.activeTurnID ? yield* promise(() => store.turn(chat.activeTurnID!)) : undefined
      if (chat.activeTurnID) {
        const waiting = turn ? ArenaUnvotedRelease.waitingSince(turn, since) : undefined
        if (waiting === undefined || Date.now() - waiting < unwatchedServersMs()) return
      }
      const retained = chat.retainedWinner ? yield* promise(() => store.run(chat.retainedWinner!.runID)) : undefined
      const runs = turn ? yield* promise(() => store.runsForTurn(turn._id)) : retained ? [retained] : []
      const pool = slotPool(chat)
      const real = yield* Effect.promise(() => realpath(pool).catch(() => resolvePath(pool)))
      if (yield* Effect.promise(() => terminalOpenUnder([resolvePath(pool), real]))) return
      let settled = true
      for (const run of runs) {
        if (run.worktreeRemovedAt || run.filesReleasedAt) continue
        const services = yield* captureRunServices(store, run)
        if (!services.some((service) => service.kind === "owned_process")) continue
        if (yield* Effect.promise(() => servicesInUse(services))) {
          settled = false
          continue
        }
        if (wanted()) return
        const stopped = yield* stopRunServices(store, run)
        if (stopped.some((record) => record.status === "failed" || !record.verified)) settled = false
        yield* captureRunServices(store, run)
        yield* Effect.logInfo("Arena stopped an unwatched chat's servers", { chatID, runID: run._id })
      }
      if (settled) serversStopped.set(chatID, since)
    })

    const stopAllUnwatchedServers = Effect.fnUntraced(function* () {
      const store = yield* getStore
      const chats = yield* promise(() =>
        store.chats
          .find({ $or: [{ activeTurnID: { $exists: true } }, { retainedWinner: { $exists: true } }] })
          .toArray(),
      )
      for (const { _id: chatID, status } of chats) {
        const since = unwatchedSince.get(chatID) ?? (status === "ready" ? undefined : 0)
        if (since === undefined || watchedChats.has(chatID) || serversStopped.get(chatID) === since) continue
        if (Date.now() - since < unwatchedServersMs()) continue
        yield* turnStartLock(chatID)
          .withPermits(1)(stopUnwatchedServers(store, chatID))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not stop an unwatched chat's servers", { chatID, cause }),
            ),
          )
      }
    })

    const checkoutRootIdentities = (root: string) => {
      const absolute = resolvePath(root)
      const identities = new Set([absolute])
      try {
        identities.add(resolvePath(realpathSync.native(absolute)))
      } catch {
        // The checkout may already have been removed. Its absolute path still
        // identifies the durable records written before eviction.
      }
      return identities
    }
    const checkoutChats = Effect.fn("Arena.checkoutChats")(function* (store: Store, worktreeRoot: string) {
      const targetIdentities = checkoutRootIdentities(worktreeRoot)
      const chats = yield* promise(() => store.chats.find({}).toArray())
      return chats.filter((chat) => {
        const roots = [chat.canonicalCheckout?.root, chat.repository.root].filter(
          (root): root is string => typeof root === "string",
        )
        return roots.some((root) => {
          for (const identity of checkoutRootIdentities(root)) {
            if (targetIdentities.has(identity)) return true
          }
          return false
        })
      })
    })
    const checkoutChatFilter = (chats: readonly ChatDocument[]) => ({
      _id: { $in: chats.map((chat) => chat._id) },
    })

    const retainedRunMatchesResult = Effect.fn("Arena.retainedRunMatchesResult")(function* (run: RunDocument) {
      if (!run.rawHead || !run.finalCommit || !run.finalTree || !run.finalIndexTree) return false
      // Released while its battle waited for the vote: nothing in it is newer than its result.
      if (run.filesReleasedAt) return true
      const current = yield* Effect.exit(
        withGit(
          snapshotBase({
            canonical: run.worktree,
            sideResult: { tree: run.finalTree, unmergedPaths: run.unmergedPaths },
          }),
        ).pipe(Effect.mapError(error)),
      )
      return (
        Exit.isSuccess(current) &&
        current.value.frozenHead === run.rawHead &&
        current.value.baseTree === run.finalTree &&
        current.value.indexTree === run.finalIndexTree
      )
    })

    const inspectCheckout = Effect.fn("Arena.inspectCheckout")(function* (worktreeRoot: string) {
      const store = yield* available()
      const chats = yield* checkoutChats(store, worktreeRoot)
      if (chats.length === 0) {
        const claimed = yield* promise(() => store.checkoutEviction(worktreeRoot))
        return {
          eligible: true,
          lastActivityAt: null,
          ...(claimed ? { reason: "checkout eviction is already claimed" } : {}),
        } satisfies ArenaCheckoutInspection
      }
      let latest: Date | undefined
      const details = new Map<string, { turns: TurnDocument[]; runs: RunDocument[]; activity?: Date }>()
      for (const chat of chats) {
        const turns = yield* promise(() => store.turnsForChat(chat._id))
        const runs = yield* promise(() => store.runsForChat(chat._id))
        const activity = latestArenaChatActivity(turns, runs)
        details.set(chat._id, { turns, runs, ...(activity ? { activity } : {}) })
        if (activity && (!latest || activity > latest)) latest = activity
        if (chat.checkoutEvicted) continue
        if (chat.status !== "ready" || chat.activeTurnID) {
          return {
            eligible: false,
            lastActivityAt: latest?.toISOString() ?? null,
            reason: `chat ${chat._id} is ${chat.activeTurnID ? "active" : chat.status}`,
          } satisfies ArenaCheckoutInspection
        }
        const retained = chat.retainedWinner
        if (retained) {
          const run = yield* promise(() => store.run(retained.runID))
          if (!run) {
            return {
              eligible: false,
              lastActivityAt: latest?.toISOString() ?? null,
              reason: `chat ${chat._id} retained contestant result is incomplete`,
            } satisfies ArenaCheckoutInspection
          }
          if (!(yield* retainedRunMatchesResult(run)))
            return {
              eligible: false,
              lastActivityAt: latest?.toISOString() ?? null,
              reason: `chat ${chat._id} retained contestant result is incomplete or code is newer than its archived result`,
            } satisfies ArenaCheckoutInspection
        }
      }
      for (const chat of chats) {
        const activity = details.get(chat._id)?.activity
        if (activity && (!chat.lastChatActivityAt || chat.lastChatActivityAt.getTime() !== activity.getTime())) {
          yield* promise(() => store.updateChat({ _id: chat._id }, { $set: { lastChatActivityAt: activity } }))
        }
      }
      return { eligible: true, lastActivityAt: latest?.toISOString() ?? null } satisfies ArenaCheckoutInspection
    })

    const prepareCheckout = Effect.fn("Arena.prepareCheckout")(function* (worktreeRoot: string) {
      const store = yield* available()
      // Every chat's start lock first, in one order, as admission and warm-up take them: no pair
      // is being built while the checkout's worktrees are taken away.
      const chatIDs = (yield* checkoutChats(store, worktreeRoot)).map((chat) => chat._id).toSorted()
      const withStartLocks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        chatIDs.reduceRight((inner, chatID) => turnStartLock(chatID).withPermits(1)(inner), effect)
      yield* withStartLocks(
        checkoutCleanupLock(worktreeRoot).withPermits(1)(
          Effect.gen(function* () {
            const chats = yield* checkoutChats(store, worktreeRoot)
            const lockKey = chats[0]?.canonicalCheckout?.commonGitDir ?? worktreeRoot
            const claimed = yield* withRepositoryMutation(
              lockKey,
              Effect.gen(function* () {
                const current = yield* checkoutChats(store, worktreeRoot)
                for (const chat of current) {
                  if (chat.checkoutEvicted) continue
                  if (chat.status !== "ready" || chat.activeTurnID) {
                    return yield* Effect.fail(
                      new Error(`Arena checkout cannot be evicted while chat ${chat._id} is active`),
                    )
                  }
                  if (activeNormalTurns.active(chat.canonicalSessionID)) {
                    return yield* Effect.fail(
                      new Error(`Arena checkout cannot be evicted while chat ${chat._id} has an active turn`),
                    )
                  }
                  const turns = yield* promise(() => store.turnsForChat(chat._id))
                  if (warmRecordsOf(chat, turns).some((preparation) => preparation.state === "pending")) {
                    return yield* Effect.fail(
                      new Error(`Arena checkout cannot be evicted while chat ${chat._id} is preparing environments`),
                    )
                  }
                }
                yield* promise(() => store.claimCheckoutEviction(worktreeRoot))
                // Eviction, its completion and its release leave `updatedAt` alone, as an environment
                // release does: the chat updated last is the one a restart re-warms (`rewarmLatestPair`).
                yield* promise(() =>
                  store.chats.updateMany(
                    {
                      ...checkoutChatFilter(current),
                      status: "ready",
                      activeTurnID: { $exists: false },
                    },
                    { $set: { checkoutEvicted: true } },
                  ),
                )
                const claimedChats = yield* checkoutChats(store, worktreeRoot)
                if (
                  claimedChats.some((chat) => !chat.checkoutEvicted || chat.activeTurnID || chat.status !== "ready")
                ) {
                  return yield* Effect.fail(new Error("Arena checkout became active while eviction was being prepared"))
                }
                const turns = (yield* Effect.forEach(
                  claimedChats,
                  (chat) => promise(() => store.turnsForChat(chat._id)),
                  {
                    concurrency: 4,
                  },
                )).flat()
                const runs = (yield* Effect.forEach(turns, (turn) => promise(() => store.runsForTurn(turn._id)), {
                  concurrency: 4,
                })).flat()
                return { claimedChats, turns, runs }
              }),
            )
            // A spare still being built or a worktree still being released would race the removals.
            yield* Effect.forEach(claimed.claimedChats, (chat) => endSlotWork(chat._id), {
              concurrency: "unbounded",
              discard: true,
            })
            // Read again: a release that finished during the wait left its worktree to the pool.
            const runs = yield* Effect.forEach(
              claimed.runs,
              (run) => promise(() => store.run(run._id)).pipe(Effect.map((latest) => latest ?? run)),
              { concurrency: 4 },
            )
            yield* Effect.forEach(
              runs.filter((run) => !run.worktreeRemovedAt),
              (run) =>
                Effect.gen(function* () {
                  const stopped = yield* stopRunServices(store, run)
                  if (stopped.some((item) => item.status === "failed" || !item.verified)) {
                    return yield* Effect.fail(new Error(`Arena could not stop services for ${run._id}`))
                  }
                  const turn = claimed.turns.find((candidate) => candidate._id === run.turnID)
                  const chat = turn
                    ? claimed.claimedChats.find((candidate) => candidate._id === turn.chatID)
                    : undefined
                  if (chat?.retainedWinner?.runID === run._id) {
                    const latest = yield* promise(() => store.run(run._id))
                    if (!latest || !(yield* retainedRunMatchesResult(latest))) {
                      return yield* Effect.fail(
                        new Error(`Arena retained contestant code changed while checkout eviction was preparing`),
                      )
                    }
                  }
                  if (chat) yield* removeStoppedRun(store, chat, run)
                }),
              { concurrency: 1, discard: true },
            )
            const warmRecords = claimed.claimedChats.map((chat) => ({
              chatID: chat._id,
              records: warmRecordsOf(
                chat,
                claimed.turns.filter((turn) => turn.chatID === chat._id),
              ),
            }))
            for (const { chatID, records } of warmRecords) {
              for (const { generation } of records) {
                distrustWarmPair(store, chatID, generation)
                warmMarks.delete(warmPairKey(chatID, generation))
              }
              yield* discardWarmSeal(store, chatID)
            }
            const warmSlots = unusedWarmSlots(
              warmRecords.flatMap((chat) => chat.records),
              runs,
            )
            yield* Effect.forEach(
              [...new Set(warmSlots.map((slot) => slot.directory))],
              (directory) =>
                forgetSlot(directory).pipe(
                  Effect.andThen(inDirectory(worktreeRoot, worktrees.remove({ directory, keepBranch: false }))),
                  Effect.mapError(error),
                ),
              { concurrency: 1 },
            )
            yield* disposeWarmSessions(warmSlots.map((slot) => slot.forkedSessionID))
            // These records name the pairs just removed, inside a checkout cleanup deletes next. An archive
            // that removed them again ran Git in the deleted folder and failed (#307).
            for (const turn of claimed.turns.filter((candidate) => candidate.warmPreparation)) {
              yield* writeWarmRecord(store, { kind: "turn", turn }, undefined)
            }
            // Released worktrees nobody adopted yet, spares, and anything else each chat left.
            yield* Effect.forEach(claimed.claimedChats, (chat) => retireSlotPool(store, chat), { discard: true })
            yield* promise(() =>
              store.chats.updateMany(checkoutChatFilter(claimed.claimedChats), {
                $set: { checkoutEvicted: true },
                // A first pair's record goes with its worktrees; the chat prepares another once restored.
                $unset: { retainedWinner: "", warmGeneration: "", initialWarmPreparation: "" },
              }),
            )
          }),
        ),
      )
    })

    const releaseCheckout = Effect.fn("Arena.releaseCheckout")(function* (worktreeRoot: string) {
      const store = yield* available()
      yield* checkoutCleanupLock(worktreeRoot).withPermits(1)(
        Effect.gen(function* () {
          const chats = yield* checkoutChats(store, worktreeRoot)
          yield* promise(() => store.chats.updateMany(checkoutChatFilter(chats), { $unset: { checkoutEvicted: "" } }))
          yield* promise(() => store.releaseCheckoutEviction(worktreeRoot))
        }),
      )
    })

    /**
     * Give back an idle chat's contestant worktrees and keep the chat. Archive takes the same
     * things and the chat with them; here the chat stays ready, and its next send builds a pair
     * from nothing the way its first battle did.
     *
     * Anything that could still need the worktrees keeps them: a battle or an agent turn in
     * progress, a pair being prepared, a retained winner whose files moved past its recorded
     * result, a terminal open in one of them, and a chat the app shows (`watchChat`) or a send is
     * waiting for: its worktrees are what the user is looking at or about to battle in. The servers
     * the agents left running there, such as a preview the winner started to check its build, are
     * stopped as the next send would stop them: one of those holds the chat's largest copy for as
     * long as it lives.
     *
     * The chat and its start lock are looked at again before each step that stops or removes
     * something, so a chat opened or sent to meanwhile keeps what is left. The deletes, the slow
     * part, run after the lock is let go.
     */
    const releaseChatEnvironments = Effect.fn("Arena.releaseChatEnvironments")(function* (
      store: Store,
      chatID: string,
      /** False when the caller holds another chat's start lock: a busy chat is skipped, not waited for. */
      waitForLock = true,
    ) {
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        waitForLock
          ? turnStartLock(chatID).withPermits(1)(effect)
          : turnStartLock(chatID)
              .withPermitsIfAvailable(1)(effect)
              .pipe(
                Effect.map((done) =>
                  Option.getOrElse(done, () => ({ kind: "kept", reason: "a send to the chat is starting" }) as const),
                ),
              )
      const outcome = yield* locked(
        Effect.gen(function* () {
          const kept = (reason: string): EnvironmentRelease => ({ kind: "kept", reason })
          const wanted = () =>
            watchedChats.has(chatID)
              ? "the app shows the chat"
              : waitingStarts.has(chatID)
                ? "a send to the chat is waiting"
                : undefined
          const chat = yield* promise(() => store.chat(chatID))
          if (!chat || chat.status !== "ready" || chat.activeTurnID || chat.checkoutEvicted) {
            return kept(`the chat is ${chat?.activeTurnID ? "active" : (chat?.status ?? "missing")}`)
          }
          // Another trim may have released it while this one waited for the lock.
          const pool = slotPool(chat)
          const entries = yield* Effect.promise(() => readdir(pool).catch(() => [] as string[]))
          if (!entries.some((name) => name !== TRASH_DIRNAME)) return { kind: "absent" } as EnvironmentRelease
          const shown = wanted()
          if (shown) return kept(shown)
          if (activeNormalTurns.active(chat.canonicalSessionID)) return kept("the chat's agent is working")
          const turns = yield* promise(() => store.turnsForChat(chat._id))
          if (warmRecordsOf(chat, turns).some((record) => record.state === "pending")) {
            return kept("its worktrees are being prepared")
          }
          if (chat.retainedWinner) {
            const retained = yield* promise(() => store.run(chat.retainedWinner!.runID))
            const present = retained && !retained.worktreeRemovedAt
            if (!retained || (present && !(yield* retainedRunMatchesResult(retained)))) {
              return kept("the retained winner has changes its result does not hold")
            }
          }
          const real = yield* Effect.promise(() => realpath(pool).catch(() => resolvePath(pool)))
          const identities = [resolvePath(pool), real]
          // Checked before anything is stopped, so a terminal keeps what runs in it too.
          if (yield* Effect.promise(() => terminalOpenUnder(identities))) {
            return kept("a terminal is open in one of its worktrees")
          }
          const opened = wanted()
          if (opened) return kept(opened)
          for (const run of yield* promise(() => store.runsForChat(chat._id))) {
            if (run.worktreeRemovedAt) continue
            const stopped = yield* stopRunServices(store, run)
            if (stopped.some((record) => record.status === "failed" || !record.verified)) {
              return kept("its services could not be stopped")
            }
          }
          // The engine's own processes in the pool go with their instances: a language server a
          // retained winner's instance started works in its worktree until the next send.
          yield* Effect.forEach(
            entries.filter((name) => name !== TRASH_DIRNAME && hostedWorktree(name) === undefined),
            (name) => instances.disposeDirectory(join(pool, name)),
            { discard: true },
          )
          const inPool = (listed: readonly WorkingProcess[]) =>
            listed.some((entry) =>
              identities.some((identity) => (namesBelow(identity, entry.directory)?.length ?? 0) > 0),
            )
          let listed = yield* Effect.promise(() => processDirectories())
          if (listed && inPool(listed)) {
            // A disposed instance's language server can still be exiting.
            yield* Effect.sleep(Duration.millis(SLOT_PROCESS_RELIST_MS))
            listed = yield* Effect.promise(() => processDirectories())
          }
          if (!listed) return kept("its processes could not be listed")
          // Something no run started and no terminal holds, such as a process in a free worktree.
          if (inPool(listed)) return kept("a process is still working in one of its worktrees")
          // Past here the worktrees go; a chat wanted now keeps them and starts its instances again.
          const reached = wanted()
          if (reached) return kept(reached)

          // A spare still being built or a worktree still being released would race the removals.
          yield* endSlotWork(chat._id)
          const runs = yield* promise(() => store.runsForChat(chat._id))
          for (const run of runs.filter((candidate) => !candidate.worktreeRemovedAt)) {
            const stopped = yield* stopRunServices(store, run)
            if (stopped.some((record) => record.status === "failed" || !record.verified)) {
              return kept("its services could not be stopped")
            }
            yield* removeStoppedRun(store, chat, run)
          }
          const records = warmRecordsOf(chat, turns)
          for (const { generation } of records) {
            distrustWarmPair(store, chat._id, generation)
            warmMarks.delete(warmPairKey(chat._id, generation))
          }
          const warmSlots = unusedWarmSlots(records, runs)
          yield* withRepositoryMutation(
            chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
            Effect.forEach(
              new Set(warmSlots.map((slot) => slot.directory)),
              (directory) =>
                forgetSlot(directory).pipe(
                  Effect.andThen(inDirectory(chat.repository.root, worktrees.remove({ directory, keepBranch: false }))),
                  Effect.mapError(error),
                ),
              { concurrency: 1, discard: true },
            ),
          )
          yield* disposeWarmSessions(warmSlots.map((slot) => slot.forkedSessionID))
          // The records name directories that are gone; the environment report shows none.
          for (const turn of turns.filter((candidate) => candidate.warmPreparation)) {
            yield* writeWarmRecord(store, { kind: "turn", turn }, undefined)
          }
          if (chat.initialWarmPreparation) yield* writeWarmRecord(store, { kind: "chat", chatID: chat._id }, undefined)
          yield* vacateSlotPool(chat)
          // `updatedAt` stays: after a restart the chat updated last is the one whose pair is
          // prepared again (`rewarmLatestPair`), and a release is no sign the user is working there.
          yield* promise(() =>
            store.updateChat(
              { _id: chat._id },
              { $unset: { retainedWinner: "", warmGeneration: "", initialWarmPreparation: "" } },
            ),
          )
          return { kind: "released", chat } as EnvironmentRelease
        }),
      )
      if (outcome.kind !== "released") return outcome
      // The worktrees are already given up; what is not deleted now, startup deletes.
      yield* drainReleasedPool(store, outcome.chat).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not delete a released chat's worktrees", { chatID, cause }),
        ),
      )
      return outcome
    })

    /**
     * Delete the files of a battle that has waited `unvotedReleaseMs` for its vote with its chat
     * closed, keeping what the vote, a reply and a retry need (`ArenaUnvotedRelease`). The same
     * things keep it as keep an idle chat's worktrees (`releaseChatEnvironments`), checked under
     * the chat's start lock before anything is stopped and again before anything is deleted. Free
     * worktrees in the pool, a spare or the previous winner's, go whole: the pair after the vote is
     * built again.
     */
    const releaseUnvotedBattle = Effect.fn("Arena.releaseUnvotedBattle")(function* (store: Store, chatID: string) {
      const outcome = yield* turnStartLock(chatID).withPermits(1)(
        Effect.gen(function* () {
          const kept = (reason: string) => ({ kind: "kept" as const, reason })
          const wanted = () =>
            watchedChats.has(chatID)
              ? "the app shows the chat"
              : waitingStarts.has(chatID)
                ? "a send to the chat is waiting"
                : undefined
          const chat = yield* promise(() => store.chat(chatID))
          if (!chat?.activeTurnID || chat.status === "archived" || chat.checkoutEvicted) {
            return kept("the chat has no battle waiting")
          }
          const turn = yield* promise(() => store.turn(chat.activeTurnID!))
          const since = turn ? ArenaUnvotedRelease.waitingSince(turn, unwatchedSince.get(chatID)) : undefined
          if (!turn || since === undefined || Date.now() - since < ArenaUnvotedRelease.unvotedReleaseMs()) {
            return kept("the battle has not waited long enough")
          }
          const shown = wanted()
          if (shown) return kept(shown)
          if (activeNormalTurns.active(chat.canonicalSessionID)) return kept("the chat's agent is working")
          const runs = yield* promise(() => store.runsForTurn(turn._id))
          if (runs.every((run) => run.filesReleasedAt)) return { kind: "absent" as const }
          if (!ArenaUnvotedRelease.resultsRecorded(runs)) return kept("a side's result is not recorded whole")
          const pool = slotPool(chat)
          const identities = [
            resolvePath(pool),
            yield* Effect.promise(() => realpath(pool).catch(() => resolvePath(pool))),
          ]
          if (yield* Effect.promise(() => terminalOpenUnder(identities))) {
            return kept("a terminal is open in one of its worktrees")
          }
          for (const run of runs) {
            const stopped = yield* stopRunServices(store, run)
            if (stopped.some((record) => record.status === "failed" || !record.verified)) {
              return kept("its services could not be stopped")
            }
          }
          yield* endSlotWork(chat._id)
          const entries = yield* Effect.promise(() => readdir(pool).catch(() => [] as string[]))
          const worktreesInPool = entries.flatMap((name) =>
            name === TRASH_DIRNAME || hostedWorktree(name) !== undefined ? [] : [join(pool, name)],
          )
          for (const directory of worktreesInPool) {
            yield* stopPreparation(directory)
            yield* instances.disposeDirectory(directory)
          }
          const inPool = (listed: readonly WorkingProcess[]) =>
            listed.some((entry) => identities.some((identity) => namesBelow(identity, entry.directory) !== undefined))
          let listed = yield* Effect.promise(() => processDirectories())
          if (listed && inPool(listed)) {
            // A disposed instance's language server can still be exiting.
            yield* Effect.sleep(Duration.millis(SLOT_PROCESS_RELIST_MS))
            listed = yield* Effect.promise(() => processDirectories())
          }
          if (!listed) return kept("its processes could not be listed")
          if (inPool(listed)) return kept("a process is still working in one of its worktrees")
          const reached = wanted()
          if (reached) return kept(reached)

          const owned = new Set(runs.map((run) => directoryIdentity(run.worktree)))
          const trash = join(pool, TRASH_DIRNAME)
          const at = new Date()
          for (const run of runs) {
            if (run.filesReleasedAt) continue
            yield* forgetSlot(run.worktree)
            yield* Effect.promise(() => ArenaUnvotedRelease.emptyWorktree(run.worktree, trash))
            yield* promise(() => store.updateRun(run._id, { filesReleasedAt: at }))
          }
          yield* retireLitter(
            chat,
            worktreesInPool.filter((directory) => !owned.has(directoryIdentity(directory))),
            "Arena could not retire a free worktree of an unvoted battle",
          )
          return { kind: "released" as const, chat }
        }),
      )
      if (outcome.kind !== "released") return outcome
      yield* sweepSlotTrash(outcome.chat, { wait: true }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not delete an unvoted battle's files", { chatID, cause }),
        ),
      )
      yield* Effect.logInfo("Arena released the files of a battle nobody voted on", { chatID })
      return outcome
    })

    /**
     * Keep contestant worktrees for the `keep` chats with the latest battle activity and release
     * every other chat's, oldest first. The worktrees are what makes the next send start warm;
     * an older chat is more likely to hold disk than to be sent to. A chat that cannot release
     * them now (`releaseChatEnvironments`) keeps them until a later trim.
     *
     * With `volumeOf`, only chats whose worktrees are on that path's volume count: a full disk is
     * freed only by releasing what is on it.
     */
    const trimEnvironments = Effect.fn("Arena.trimEnvironments")(function* (
      keep: number,
      volumeOf?: string,
      /** A send making room for itself: its own chat is left out, and busy chats are skipped. */
      sending?: string,
    ) {
      const store = yield* available()
      const chats = (yield* promise(() => store.chats.find({}).toArray())).filter(
        (chat) => chat.status !== "archived" && !chat.checkoutEvicted && chat._id !== sending,
      )
      const deviceOf = (path: string) =>
        Effect.promise(() =>
          realpath(path)
            .then((real) => lstat(real))
            .then((stats) => stats.dev)
            .catch(() => undefined),
        )
      const device = volumeOf === undefined ? undefined : yield* deviceOf(volumeOf)
      if (volumeOf !== undefined && device === undefined) return { chats: 0, released: 0, kept: 0 }
      let released = 0
      let kept = 0
      // A battle that waited long enough for its vote gives up its files whatever the limit says:
      // only ready chats are released below.
      for (const chat of chats) {
        if (!chat.activeTurnID) continue
        const turn = yield* promise(() => store.turn(chat.activeTurnID!))
        const since = turn ? ArenaUnvotedRelease.waitingSince(turn, unwatchedSince.get(chat._id)) : undefined
        if (since === undefined || Date.now() - since < ArenaUnvotedRelease.unvotedReleaseMs()) continue
        if (device !== undefined && (yield* deviceOf(slotPool(chat))) !== device) continue
        const outcome = yield* releaseUnvotedBattle(store, chat._id).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed({ kind: "kept" as const, reason: `its release failed: ${Cause.pretty(cause)}` }),
          ),
        )
        if (outcome.kind === "released") released += 1
        if (outcome.kind === "kept") {
          yield* Effect.logInfo("Arena kept the files of a battle waiting for its vote", {
            chatID: chat._id,
            reason: outcome.reason,
          })
        }
      }
      const holding: Array<{ readonly chat: ChatDocument; readonly activity: number }> = []
      for (const chat of chats) {
        const entries = yield* Effect.promise(() => readdir(slotPool(chat)).catch(() => [] as string[]))
        if (!entries.some((name) => name !== TRASH_DIRNAME)) continue
        if (device !== undefined && (yield* deviceOf(slotPool(chat))) !== device) continue
        const turns = yield* promise(() => store.turnsForChat(chat._id))
        const runs = yield* promise(() => store.runsForChat(chat._id))
        // A battle whose files are released holds only its hosts, and takes no place in the limit.
        const active = runs.filter((run) => run.turnID === chat.activeTurnID)
        if (active.length > 0 && active.every((run) => run.filesReleasedAt)) continue
        const activity = latestArenaChatActivity(turns, runs) ?? chat.createdAt
        holding.push({ chat, activity: activity.getTime() })
      }
      holding.sort((left, right) => right.activity - left.activity || left.chat._id.localeCompare(right.chat._id))
      for (const { chat } of holding.slice(Math.max(0, keep)).reverse()) {
        const outcome = yield* releaseChatEnvironments(store, chat._id, sending === undefined).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed<EnvironmentRelease>({ kind: "kept", reason: `its release failed: ${Cause.pretty(cause)}` }),
          ),
        )
        if (outcome.kind === "released") released += 1
        if (outcome.kind !== "kept") continue
        kept += 1
        yield* Effect.logInfo("Arena kept a chat's worktrees past the limit", {
          chatID: chat._id,
          reason: outcome.reason,
        })
      }
      if (released > 0) {
        yield* Effect.logInfo("Arena released idle chats' worktrees", {
          released,
          kept,
          keep,
          ...(volumeOf ? { volumeOf } : {}),
        })
      }
      return { chats: holding.length, released, kept } satisfies ArenaEnvironmentTrim
    })

    /**
     * Delete the worktree pools no Arena home owns under `checkouts` and this store's chats'
     * checkouts, after marking every pool those chats keep as this home's so another home's sweep
     * leaves them alone (`ArenaOrphanPools`).
     */
    const removeOrphanPools = Effect.fn("Arena.removeOrphanPools")(function* (checkouts: readonly string[]) {
      const store = yield* available()
      const chats = yield* promise(() => store.chats.find({}).toArray())
      const sweep = yield* Effect.promise(() =>
        ArenaOrphanPools.sweepOrphanPools({
          home: resolvePath(arenaDirectory()),
          chats: chats.map((chat) => ({
            id: chat._id,
            checkout: chat.repository.root,
            archived: chat.status === "archived",
          })),
          checkouts,
          working: processDirectories,
        }),
      )
      if (sweep.unlisted) {
        yield* Effect.logWarning("Arena left orphaned worktree pools: processes could not be listed", {
          pools: sweep.pools.map((pool) => pool.directory).join(", "),
        })
      }
      for (const pool of sweep.pools) {
        const detail = {
          pool: pool.directory,
          reason: pool.reason,
          ...(pool.owner ? { home: pool.owner.home, chatID: pool.owner.chatID } : {}),
        }
        if (pool.result === "removed") yield* Effect.logInfo("Arena removed an orphaned worktree pool", detail)
        else if (pool.result === "stuck")
          yield* Effect.logWarning("Arena could not move an orphaned worktree pool away", detail)
        else if (!sweep.unlisted)
          yield* Effect.logInfo("Arena kept an orphaned worktree pool a process works in", detail)
      }
      for (const directory of sweep.staged) yield* Effect.logInfo("Arena removed a clone left staged", { directory })
      return { removed: sweep.pools.filter((pool) => pool.result === "removed").length }
    })

    /** Whether the retained winner still accepts connections on a port it was given or opened. */
    const retainedWinnerServing = Effect.fn("Arena.retainedWinnerServing")(function* (
      store: Store,
      chat: ChatDocument,
    ) {
      const retained = chat.retainedWinner
      if (!retained) return false
      const run = yield* promise(() => store.run(retained.runID))
      if (!run || run.worktreeRemovedAt) return false
      const ports = [
        ...Object.values(run.portAliases ?? {}),
        ...(run.services ?? []).flatMap((service) => service.listeners.map((listener) => listener.port)),
      ].filter((port): port is number => typeof port === "number")
      return yield* promise(() => anyListening(ports))
    })

    // One release per chat at a time: a send that follows a background release waits for it before
    // starting its own, rather than stopping and removing the same run twice.
    const retainedReleases = new Map<string, Fiber.Fiber<unknown, unknown>>()
    // The loser a chat's last vote is letting go of, for archive and eviction to wait on.
    const slotReleases = new Map<string, Fiber.Fiber<unknown, unknown>>()
    // The spare worktree a chat's first turn is building, one per chat, with where it lands.
    const spareCreations = new Map<string, { readonly fiber: Fiber.Fiber<void>; readonly directory: string }>()

    /**
     * Wait, up to `limit`, for the chat's spare creation and its retained winner's and loser's
     * releases, the jobs that change which of its worktrees are free. A spare still being built
     * after that is returned as reserved, so nothing takes it half made; a release still running
     * has not marked its worktree released, so it is not free yet anyway.
     */
    const settleSlotWork = Effect.fnUntraced(function* (chatID: string, limit: Duration.Input) {
      const spare = spareCreations.get(chatID)
      const jobs = [spare?.fiber, retainedReleases.get(chatID), slotReleases.get(chatID)].filter(
        (fiber): fiber is Fiber.Fiber<unknown, unknown> => fiber !== undefined,
      )
      // Together, so the limit bounds the whole wait rather than each job's.
      yield* Effect.forEach(jobs, (fiber) => Fiber.await(fiber).pipe(Effect.timeoutOption(limit)), {
        concurrency: "unbounded",
        discard: true,
      })
      const reserved = new Set<string>()
      if (spare && spare.fiber.pollUnsafe() === undefined) reserved.add(spare.directory)
      return reserved
    })

    /**
     * For archive and eviction, which take every worktree the chat has: wait as warm-up does,
     * then stop a spare that is still being built, since nothing will adopt it.
     */
    const endSlotWork = Effect.fnUntraced(function* (chatID: string) {
      yield* settleSlotWork(chatID, Duration.seconds(30))
      const spare = spareCreations.get(chatID)
      if (spare) yield* Fiber.interrupt(spare.fiber)
    })

    /**
     * Give a chat's first vote a third worktree to adopt. The next pair needs two free worktrees
     * while the retained winner keeps its own until the next send, and the first turn has only
     * its two, so one more is built while the user reads the results rather than after the vote.
     * It is synced to this turn's base; the warm-up that adopts it syncs it to the next one.
     * Nothing waits on it and nothing fails with it.
     */
    const ensureSpareSlot = Effect.fn("Arena.ensureSpareSlot")(function* (
      store: Store,
      turn: TurnDocument,
      name: string,
    ) {
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat || chat.status !== "battle_active" || chat.activeTurnID !== turn._id) return
      const entries = yield* Effect.promise(() => readdir(slotPool(chat), { withFileTypes: true }).catch(() => []))
      // Arena's own worktrees only: a contestant's `git worktree add ../x` must not stand in for a spare.
      const linked = yield* Effect.forEach(
        entries.filter((entry) => entry.isDirectory() && hostedWorktree(entry.name) === undefined),
        (entry) => Effect.promise(() => isPoolWorktree(join(slotPool(chat), entry.name))),
      )
      if (linked.filter(Boolean).length >= SLOT_POOL_TARGET) return
      const target = yield* spareTargetForTurn(store, chat, turn)
      if (target) yield* buildSpareSlot(chat, target, name)
    })

    /** A spare synced to `turn`'s base, or undefined when the turn has no copy manifest. */
    const spareTargetForTurn = Effect.fnUntraced(function* (store: Store, chat: ChatDocument, turn: TurnDocument) {
      const manifestID = turn.copySnapshot?.manifestID
      if (!manifestID) return undefined
      const manifest = yield* copyManifestByID(store, manifestID, turn._id)
      return {
        base: {
          frozenHead: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
          indexTree: turn.baseSnapshot?.indexTree ?? turn.frozenBaseSHA,
          workingTree: turn.baseSnapshot?.tree ?? turn.frozenBaseSHA,
        },
        manifest,
        branch: (chat.canonicalCheckout?.branch ?? chat.arenaBranch) || undefined,
        turnID: turn._id,
      } satisfies SpareTarget
    })

    /**
     * Build a worktree at `name` that nothing owns yet, synced to `target`: claimed under the
     * repository lock, synced outside it. Returns its directory. A failure is logged, what it left
     * is retired, and nothing is returned.
     */
    const buildSpareSlot = Effect.fnUntraced(function* (chat: SlotOwner, target: SpareTarget, name: string) {
      if (yield* criticalVolume(chat.repository.root)) return
      const { base, manifest, branch } = target
      const commonGitDir = yield* canonicalCommonDir(chat)
      const context = { chatID: chat._id, ...(target.turnID ? { turnID: target.turnID } : {}) }
      const started = performance.now()
      let directory: string | undefined
      const outcome = yield* Effect.exit(
        Effect.gen(function* () {
          // Only the host copy and the registration need the lock; a vote arriving now waits
          // on the lock for its promotion, so the checkout and the clones run after it.
          const info = yield* withBackgroundRepositoryMutation(
            chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
            Effect.gen(function* () {
              const metadataFingerprint = yield* promise(() => hostMetadataFingerprint(commonGitDir))
              return yield* claimSlot({
                chat,
                name,
                branch,
                head: base.frozenHead,
                baseTree: base.workingTree,
                metadataFingerprint,
              })
            }),
          )
          directory = info.directory
          const adoptMs = Math.round(performance.now() - started)
          const synced = yield* syncSlotContent({
            chat,
            directory: info.directory,
            branch,
            base,
            manifest,
            observeSlot: Effect.succeed({
              complete: false,
              changed: new Set(),
              reason: "a new worktree has no history",
            }),
          })
          yield* logSlotSync(context, info.directory, {
            syncPath: "created",
            syncMs: Math.round(performance.now() - started),
            adoptMs,
            ...synced.timings,
          })
        }),
      )
      if (Exit.isSuccess(outcome)) return directory
      yield* Effect.logWarning("Arena spare worktree creation failed", { ...context, name, cause: outcome.cause })
      yield* retireSlot(chat, directory ?? join(isolatedRoot(chat.repository.root), name)).pipe(Effect.ignore)
      return undefined
    })

    /** Build the chat's spare in the background once `after` completes; it counts as underway from now. */
    const forkSpareSlot = Effect.fnUntraced(function* (
      store: Store,
      turn: TurnDocument,
      canonical: string,
      after: Effect.Effect<void> = Effect.void,
    ) {
      if (spareCreations.has(turn.chatID)) return
      const name = `${chatSlug(turn.chatID)}/${spareName(randomBytes(4).toString("hex"))}`
      const fiber = yield* after.pipe(
        Effect.andThen(ensureSpareSlot(store, turn, name)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena spare worktree creation failed", { chatID: turn.chatID, cause }),
        ),
        Effect.forkIn(scope),
      )
      spareCreations.set(turn.chatID, { fiber, directory: join(isolatedRoot(canonical), name) })
      fiber.addObserver(() => {
        if (spareCreations.get(turn.chatID)?.fiber === fiber) spareCreations.delete(turn.chatID)
      })
    })

    // Each repository's spare pair for its next new chat, by `directoryIdentity` of the checkout:
    // the ready worktrees, the build filling them and whether a send waits for it, and whether
    // what an earlier process left was cleared. Kept per store, as trust is (`trustedWarmPairs`),
    // so a restart starts it over.
    type ProjectSpareBuild = { readonly fiber: Fiber.Fiber<void>; readonly prewarm: boolean }
    const projectSpareStates = new WeakMap<
      Store,
      {
        readonly ready: Map<string, string[]>
        readonly builds: Map<string, ProjectSpareBuild>
        readonly cleared: Set<string>
      }
    >()
    const projectSpareState = (store: Store) => {
      const existing = projectSpareStates.get(store)
      if (existing) return existing
      const created = {
        ready: new Map<string, string[]>(),
        builds: new Map<string, ProjectSpareBuild>(),
        cleared: new Set<string>(),
      }
      projectSpareStates.set(store, created)
      return created
    }

    /**
     * A ready spare for a new chat's first send in this repository, taken so nothing else adopts it.
     * Undefined when spares are off or none is ready.
     */
    const takeProjectSpare = (store: Store, chat: ChatDocument) => {
      if (!projectSparesEnabled()) return undefined
      return projectSpareState(store).ready.get(directoryIdentity(chat.repository.root))?.shift()
    }

    /**
     * Fill a repository's spare pair, synced to `target`, `concurrency` worktrees at a time.
     * Without a copy-on-write clone a new chat's first send copies every ignored root into two new
     * worktrees, 8.7s per side for 14k files on Windows; adopting a spare moves it in, and its scan
     * keeps every root that has not changed (4.0s).
     * The records that let it keep them are this process's (`slotStates`), so what an earlier
     * process left in the directory is retired before the first build.
     */
    const ensureProjectSpares = Effect.fn("Arena.ensureProjectSpares")(function* (
      store: Store,
      owner: SlotOwner,
      target: SpareTarget,
      concurrency: number,
    ) {
      const state = projectSpareState(store)
      const key = directoryIdentity(owner.repository.root)
      const root = join(isolatedRoot(owner.repository.root), PROJECT_SPARE_DIRNAME)
      const ready = state.ready.get(key) ?? []
      state.ready.set(key, ready)
      if (!state.cleared.has(key)) {
        state.cleared.add(key)
        const entries = yield* Effect.promise(() => readdir(root, { withFileTypes: true }).catch(() => []))
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === TRASH_DIRNAME || hostedWorktree(entry.name) !== undefined) continue
          yield* retireSlot(owner, join(root, entry.name)).pipe(Effect.ignore)
        }
      }
      const free = yield* Effect.promise(() =>
        statfs(owner.repository.root).then(
          (stats) => Number(stats.bavail) * Number(stats.bsize),
          () => Number.POSITIVE_INFINITY,
        ),
      )
      while (ready.length < PROJECT_SPARE_TARGET && free >= PROJECT_SPARE_MIN_FREE_BYTES) {
        const built = yield* Effect.forEach(
          Array.from({ length: Math.min(concurrency, PROJECT_SPARE_TARGET - ready.length) }),
          () => buildSpareSlot(owner, target, `${PROJECT_SPARE_DIRNAME}/spare-${randomBytes(4).toString("hex")}`),
          { concurrency: "unbounded" },
        )
        const directories = built.filter((directory) => directory !== undefined)
        ready.push(...directories)
        if (directories.length < built.length) break
      }
      const trash = yield* Effect.promise(() => lstat(join(root, TRASH_DIRNAME)).catch(() => undefined))
      if (trash?.isDirectory()) yield* worktrees.sweepTrash(root)
    })

    /** Run `build` in the background unless the repository's pair is full or already being filled. */
    const forkProjectSpareBuild = Effect.fnUntraced(function* (
      store: Store,
      owner: SlotOwner,
      build: Effect.Effect<void, unknown>,
      prewarm = false,
    ) {
      const state = projectSpareState(store)
      const key = directoryIdentity(owner.repository.root)
      if (state.builds.has(key) || (state.ready.get(key)?.length ?? 0) >= PROJECT_SPARE_TARGET) return
      const fiber = yield* build.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena project spare creation failed", { chatID: owner._id, cause }),
        ),
        Effect.forkIn(scope),
      )
      state.builds.set(key, { fiber, prewarm })
      fiber.addObserver(() => {
        if (state.builds.get(key)?.fiber === fiber) state.builds.delete(key)
      })
    })

    /**
     * Wait for a prewarm still building the repository's spare pair. It builds both worktrees at
     * once and began before this send, so its pair is ready sooner than the send could copy its
     * own. Waited for outside the repository lock, which its claims take; a stuck build is waited
     * for no longer than PROJECT_PREWARM_WAIT_MS.
     */
    const awaitProjectPrewarm = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      if (!projectSparesEnabled()) return
      const build = projectSpareState(store).builds.get(directoryIdentity(chat.repository.root))
      if (!build?.prewarm) return
      yield* Fiber.await(build.fiber).pipe(Effect.timeoutOption(Duration.millis(PROJECT_PREWARM_WAIT_MS)))
    })

    const forkProjectSpares = Effect.fnUntraced(function* (
      store: Store,
      turn: TurnDocument,
      after: Effect.Effect<void> = Effect.void,
    ) {
      if (!projectSparesEnabled()) return
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return
      yield* forkProjectSpareBuild(
        store,
        chat,
        after.pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const target = yield* spareTargetForTurn(store, chat, turn)
              if (target) yield* ensureProjectSpares(store, chat, target, 1)
            }),
          ),
        ),
      )
    })

    /**
     * Build a repository's spare pair before its first battle, from the checkout as it stands,
     * both worktrees at once. The app opens a chat only when its first prompt is sent, so a new
     * project's first send would otherwise copy every ignored root into both sides while the user
     * waits; the daemon asks for this when a project is added. Returns at once: nothing waits on
     * the build and nothing fails with it. A repository with chats gets its pair from their
     * battles (`forkProjectSpares`).
     */
    const prewarmProject = Effect.fn("Arena.prewarmProject")(function* (directory: string) {
      if (!projectSparesEnabled()) return
      if (yield* criticalVolume(directory)) return
      const store = yield* available()
      const inspected = yield* Effect.exit(withGit(inspectCanonical(directory)))
      if (Exit.isFailure(inspected)) {
        yield* Effect.logInfo("Arena skipped a project prewarm", { directory, cause: inspected.cause })
        return
      }
      const checkout = inspected.value
      // Unresolved conflicts leave no index tree, and a battle cannot start until they are resolved.
      if (!checkout.indexTree || !checkout.head) return
      if (yield* promise(() => store.checkoutEviction(checkout.root))) return
      const owner: SlotOwner = {
        _id: `project:${directoryIdentity(checkout.root)}`,
        repository: { root: checkout.root },
        canonicalCheckout: { commonGitDir: checkout.commonGitDir, branch: checkout.branch },
      }
      const indexTree = checkout.indexTree
      yield* forkProjectSpareBuild(
        store,
        owner,
        Effect.gen(function* () {
          const policy = yield* promise(() => arenaCopyConfiguration(checkout.root))
          const manifest = yield* promise(() =>
            createIgnoredContentSnapshot({
              canonical: checkout.root,
              policy,
              scan: watcherBackendUnavailable() !== undefined,
            }),
          )
          yield* ensureProjectSpares(
            store,
            owner,
            {
              // The index rather than the working tree: a send syncs whatever the checkout holds then.
              base: { frozenHead: checkout.head, indexTree, workingTree: indexTree },
              manifest: { ...manifest, manifestID: `${owner._id}|copy-manifest` },
              branch: checkout.branch,
            },
            PROJECT_SPARE_TARGET,
          )
        }).pipe(
          // The build's syncs follow the checkout under the owner's key; no chat stops it later.
          Effect.ensuring(promise(() => journal.stop(owner._id)).pipe(Effect.ignore)),
        ),
        true,
      )
    })

    /**
     * A restart takes every spare's records with it. The repository of the latest chat that
     * battled gets its pair again, synced to that chat's last turn: a new chat there is as likely
     * a next send as the latest chat itself. Other repositories wait for their next battle.
     */
    const respareLatestRepository = Effect.fnUntraced(function* (store: Store) {
      if (!projectSparesEnabled()) return
      const chats = yield* promise(() => store.chats.find({}).toArray())
      const latest = chats
        .filter((chat) => chat.status !== "archived" && !chat.checkoutEvicted && chat.turnCount > 0)
        .toSorted((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())[0]
      if (!latest) return
      const [turn] = yield* promise(() =>
        store.turns.find({ chatID: latest._id }).sort({ turnIndex: -1 }).limit(1).toArray(),
      )
      yield* Effect.logInfo("Arena rebuilding the latest repository's spare pair after a restart", {
        chatID: latest._id,
        turnID: turn?._id,
        manifestID: turn?.copySnapshot?.manifestID,
      })
      if (turn?.copySnapshot?.manifestID) yield* forkProjectSpares(store, turn)
    })

    const releaseRetainedInBackground = Effect.fn("Arena.releaseRetainedInBackground")(function* (
      store: Store,
      chat: ChatDocument,
      release: Effect.Effect<void, unknown>,
    ) {
      const runID = chat.retainedWinner?.runID
      if (!runID) return
      const fiber = yield* release.pipe(
        // A failed release fails no turn. The run is marked so the next send retries it, whether or not
        // a newer winner has taken the chat's retained slot by then.
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena retained winner release failed", { chatID: chat._id, runID, cause }).pipe(
            Effect.andThen(
              promise(() => store.run(runID)).pipe(
                Effect.flatMap((run) =>
                  run && !run.worktreeRemovedAt
                    ? promise(() => store.updateRun(runID, { retention: "cleanup_failed" }))
                    : Effect.void,
                ),
                Effect.ignore,
              ),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => retainedReleases.delete(chat._id))),
        Effect.forkIn(scope),
      )
      retainedReleases.set(chat._id, fiber)
    })

    const consumeRetainedWinner = Effect.fn("Arena.consumeRetainedWinner")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
      omissions: readonly CopyOmission[],
    ) {
      const retained = chat.retainedWinner
      if (!retained) return
      const run = yield* promise(() => store.run(retained.runID))
      if (!run) return yield* Effect.fail(new Error(`Arena retained winner is missing: ${retained.runID}`))
      yield* promise(() =>
        store.updateChat(
          { _id: chat._id, "retainedWinner.runID": retained.runID },
          { $set: { "retainedWinner.state": "stopping", updatedAt: new Date() } },
        ),
      )
      const stopped = yield* stopRunServices(store, run)
      const transition = buildEnvironmentTransition({
        id: `${turn._id}|environment-transition`,
        previousWinningRunID: run._id,
        stopRecords: stopped,
        copyOmissions: omissions,
      })
      yield* promise(() =>
        store.updateTurn(turn._id, {
          transitionEventID: transition.id,
          transitionEvent: transition,
        }),
      )
      const failures = stopped.filter((record) => record.status === "failed" || !record.verified)
      if (failures.length > 0) {
        yield* promise(() =>
          store.updateChat(
            { _id: chat._id, "retainedWinner.runID": retained.runID },
            { $set: { "retainedWinner.state": "cleanup_failed", updatedAt: new Date() } },
          ),
        )
        yield* promise(() => store.updateRun(run._id, { retention: "cleanup_failed" }))
        return yield* Effect.fail(
          new Error(
            `Arena could not stop ${failures.length} retained winner service${failures.length === 1 ? "" : "s"}`,
          ),
        )
      }
      // Released, not removed: the next pair adopts its worktree.
      yield* releaseRunSlot(store, run)
      yield* promise(() =>
        store.updateChat(
          { _id: chat._id, "retainedWinner.runID": retained.runID },
          { $unset: { retainedWinner: "" }, $set: { updatedAt: new Date() } },
        ),
      )
    })

    const hasFailedCleanup = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      const turns = yield* promise(() => store.turnsForChat(chat._id))
      const runs = yield* Effect.forEach(turns, (turn) => promise(() => store.runsForTurn(turn._id)), {
        concurrency: 4,
      })
      return runs
        .flat()
        .some(
          (run) =>
            run.retention === "cleanup_failed" && run._id !== chat.retainedWinner?.runID && !run.worktreeRemovedAt,
        )
    })

    /** Earlier turns' runs whose cleanup failed and whose worktree is still on disk. */
    const failedPriorRuns = Effect.fnUntraced(function* (store: Store, chat: ChatDocument, currentTurnID: string) {
      const turns = yield* promise(() => store.turnsForChat(chat._id))
      const priorRuns = yield* Effect.forEach(
        turns.filter((candidate) => candidate._id !== currentTurnID),
        (candidate) => promise(() => store.runsForTurn(candidate._id)),
        { concurrency: 4 },
      )
      return priorRuns
        .flat()
        .filter(
          (run) =>
            run.retention === "cleanup_failed" && run._id !== chat.retainedWinner?.runID && !run.worktreeRemovedAt,
        )
    })

    /** Rereads a failed run under its lock; undefined once another caller finished it. */
    const latestFailedRun = Effect.fnUntraced(function* (store: Store, runID: string) {
      const latest = yield* promise(() => store.run(runID))
      if (!latest || latest.retention !== "cleanup_failed" || latest.worktreeRemovedAt) return undefined
      return latest
    })

    const stopFailedRun = Effect.fnUntraced(function* (store: Store, run: RunDocument) {
      const stopped = yield* stopRunServices(store, run)
      const failures = stopped.filter((record) => record.status === "failed" || !record.verified)
      if (failures.length === 0) return
      const error = `Arena could not stop ${failures.length} previously losing service${failures.length === 1 ? "" : "s"}`
      yield* promise(() => store.updateTurn(run.turnID, { cleanup: { state: "failed", error } }))
      return yield* Effect.fail(new Error(error))
    })

    /** Stops what earlier failed runs still serve; fails while any service will not stop. */
    const stopFailedRunServices = Effect.fn("Arena.stopFailedRunServices")(function* (
      store: Store,
      chat: ChatDocument,
      currentTurnID: string,
    ) {
      const failed = yield* failedPriorRuns(store, chat, currentTurnID)
      yield* Effect.forEach(
        failed,
        (run) =>
          runCleanupLocks.withLock(run._id)(
            Effect.gen(function* () {
              const latest = yield* latestFailedRun(store, run._id)
              if (latest) yield* stopFailedRun(store, latest)
            }),
          ),
        { concurrency: 1, discard: true },
      )
    })

    const retryFailedRunCleanups = Effect.fn("Arena.retryFailedRunCleanups")(function* (
      store: Store,
      chat: ChatDocument,
      currentTurnID: string,
    ) {
      const failed = yield* failedPriorRuns(store, chat, currentTurnID)
      let remaining = 0
      yield* Effect.forEach(
        failed,
        (run) =>
          runCleanupLocks
            .withLock(run._id)(
              Effect.gen(function* () {
                const latest = yield* latestFailedRun(store, run._id)
                if (!latest) return
                yield* stopFailedRun(store, latest)
                yield* removeStoppedRun(store, chat, latest, { background: true })
                const turnRuns = yield* promise(() => store.runsForTurn(latest.turnID))
                const stillFailed = turnRuns.some(
                  (candidate) => candidate.retention === "cleanup_failed" && !candidate.worktreeRemovedAt,
                )
                if (!stillFailed) {
                  yield* promise(() => store.updateTurn(latest.turnID, { cleanup: { state: "complete" } }))
                }
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  remaining += 1
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("Arena could not retry failed worktree cleanup", {
                      chatID: chat._id,
                      turnID: run.turnID,
                      runID: run._id,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        { concurrency: 1, discard: true },
      )
      return remaining
    })

    /**
     * Keep retrying stranded worktree removals for a chat in the background until Git answers
     * again, so a folder left behind by a Git timeout does not sit on disk until restart.
     */
    const scheduleFailedCleanupRetry = Effect.fnUntraced(function* (store: Store, chatID: string) {
      if (failedCleanupRetries.has(chatID)) return
      const base = failedCleanupRetryMs()
      const max = Math.max(base, FAILED_CLEANUP_RETRY_MAX_MS)
      let delay = base
      let fiber: Fiber.Fiber<void, never> | undefined
      fiber = yield* Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(Duration.millis(delay))
          const current = yield* promise(() => store.chat(chatID))
          if (!current || current.status === "archived" || current.checkoutEvicted) return
          if (!(yield* hasFailedCleanup(store, current))) return
          const remaining = yield* retryFailedRunCleanups(store, current, current.activeTurnID ?? "").pipe(limitGit)
          if (remaining === 0 && !(yield* hasFailedCleanup(store, current))) return
          if (remaining > 0) delay = Math.min(max, delay * 2)
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Arena failed cleanup retry stopped", { chatID, cause }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (fiber && failedCleanupRetries.get(chatID) === fiber) failedCleanupRetries.delete(chatID)
          }),
        ),
        Effect.interruptible,
        Effect.forkIn(scope),
      )
      failedCleanupRetries.set(chatID, fiber)
    })

    const kickFailedCleanupRetry = (store: Store, chat: ChatDocument, currentTurnID: string) =>
      retryFailedRunCleanups(store, chat, currentTurnID).pipe(
        Effect.flatMap((remaining) => (remaining > 0 ? scheduleFailedCleanupRetry(store, chat._id) : Effect.void)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not retry failed worktree cleanups", {
            chatID: chat._id,
            cause,
          }).pipe(Effect.andThen(scheduleFailedCleanupRetry(store, chat._id))),
        ),
        limitGit,
        Effect.forkIn(scope),
      )

    const reuseWarmPairForTurn = Effect.fn("Arena.reuseWarmPairForTurn")(function* (
      store: Store,
      chat: ChatDocument,
      base: SnapshotBase,
      copyConfiguration: unknown,
      manifestID: string,
    ) {
      if (chat.warmGeneration !== chat.turnCount) return undefined
      const found = yield* warmRecordFor(store, chat)
      const preparation = found?.preparation.state === "ready" ? found.preparation : undefined
      const a = preparation?.worktrees.a
      const b = preparation?.worktrees.b
      if (!found || !preparation || !a || !b) return undefined
      const ownerTurnID = found.owner.kind === "turn" ? found.owner.turn._id : undefined
      // A pair a restart left untrusted is trusted again when its seal still holds, and then
      // checked against the checkout below like any other.
      yield* restoreSealedPair(store, chat, { owner: found.owner, preparation })
      const decided = yield* Effect.exit(
        Effect.gen(function* () {
          // The whole starting point, not only the commit that encodes HEAD and the working tree:
          // an index or branch the checkout changed since warm-up is as much a change as a file.
          const sameBase = (slot: WarmWorktreeRecord) =>
            slot.sourceHead === base.frozenHead &&
            slot.sourceCommit === base.baseCommit &&
            slot.sourceIndexTree === base.indexTree &&
            slot.sourceWorkingTree === base.baseTree &&
            (slot.branch || undefined) === (base.branch || undefined)
          if (!sameBase(a) || !sameBase(b)) return "the checkout's git state changed since warm-up"
          if (a.copyManifestID !== b.copyManifestID) return "the warm sides were copied from different manifests"
          const sourceManifest = yield* copyManifestByID(store, a.copyManifestID, ownerTurnID)
          const directories = [a.directory, b.directory]
          const roots = copiedDirectoryRoots(sourceManifest)
          const watched =
            sourceManifest.scan && watcherBackendUnavailable() !== undefined
              ? undefined
              : warmPairIsUsable(store, chat._id, chat.turnCount, directories, roots)
          if (watched && !watched.usable) return watched.reason
          // Independent reads of the checkout and of both worktrees, the scan of their copied
          // roots among them where no watch answers, so the send waits for the slowest rather
          // than their sum.
          const [usable, metadata, unchanged, heldA, heldB] = yield* Effect.all(
            [
              watched
                ? Effect.succeed(watched)
                : scannedPairIsUsable(
                    store,
                    chat._id,
                    chat.turnCount,
                    sourceManifest.canonicalRoot,
                    directories,
                    roots,
                  ),
              promise(() => hostMetadataFingerprint(base.commonGitDir)),
              promise(() =>
                matchesIgnoredContentSnapshot({
                  canonical: base.root,
                  policy: copyConfiguration,
                  manifest: sourceManifest,
                }),
              ),
              slotHoldsManifest(a.directory, sourceManifest),
              slotHoldsManifest(b.directory, sourceManifest),
            ],
            { concurrency: "unbounded" },
          )
          if (!usable.usable) return usable.reason
          if ([a, b].some((slot) => slotStates.get(slotKey(slot.directory))?.metadataFingerprint !== metadata)) {
            return "the checkout's git config, hooks or info changed since warm-up"
          }
          if (!unchanged) return "the checkout's ignored roots changed since warm-up"
          if (heldA ?? heldB) return heldA ?? heldB
          const copyManifest = { ...sourceManifest, manifestID }
          return {
            copyManifest,
            warmPreparation: {
              generation: chat.turnCount,
              state: "ready" as const,
              worktrees: {
                a: { ...a, copyManifestID: manifestID },
                b: { ...b, copyManifestID: manifestID },
              },
            },
          }
        }),
      )
      if (Exit.isSuccess(decided) && typeof decided.value !== "string") return decided.value
      yield* Effect.logInfo("Arena warm pair cannot be reused", {
        chatID: chat._id,
        generation: chat.turnCount,
        reason: Exit.isSuccess(decided) ? decided.value : Cause.pretty(decided.cause),
      })
      return undefined
    })

    /** Reserve the existing pair for the admitted turn; its environment finishes beside the prompt. */
    const claimWarmPairForRefresh = Effect.fn("Arena.claimWarmPairForRefresh")(function* (
      store: Store,
      chat: ChatDocument,
    ) {
      if (chat.warmGeneration !== chat.turnCount) return undefined
      const found = yield* warmRecordFor(store, chat)
      const preparation = found?.preparation.state === "ready" ? found.preparation : undefined
      if (!found || !preparation?.worktrees.a || !preparation.worktrees.b) return undefined
      distrustWarmPair(store, chat._id, chat.turnCount)
      // Admission holds the start lock. Only the new turn owns the pending refresh; leaving a
      // pending record on the previous turn would keep the checkout from ever being evicted.
      return { ...preparation, state: "pending" as const }
    })

    /**
     * Admission and warming share the per-chat start lock. Keep this check inside the
     * repository lock as a safeguard against externally changed/recovered chat state:
     * adopting a worktree already in use would take it from underneath its run.
     */
    const warmPairIsSuperseded = Effect.fn("Arena.warmPairIsSuperseded")(function* (
      store: Store,
      chatID: string,
      generation: number,
      yieldToPrompts: boolean,
    ) {
      const current = yield* promise(() => store.chat(chatID))
      return (
        current?.activeTurnID !== undefined ||
        current?.status === "battle_active" ||
        current?.status === "archived" ||
        current?.checkoutEvicted === true ||
        current?.turnCount !== generation ||
        // A prompt sent to the agent since the first pair began: it is waiting on this lock.
        ((generation === 0 || yieldToPrompts) && activeNormalTurns.active(current.canonicalSessionID))
      )
    })

    /**
     * The next turn's pair, prepared while the user reads the result, or for a chat's first turn
     * while the user writes the prompt. Each side adopts a worktree an earlier turn let go of (the
     * loser, the previous winner, or the spare) and is synced to the checkout as it is now, so
     * only what changed is written; a side with nothing to adopt is created. The result is
     * published only once both sides are verified and forked into.
     */
    const prepareWarmPair = Effect.fn("Arena.prepareWarmPair")(function* (
      store: Store,
      chat: ChatDocument,
      owner: WarmOwner,
      /** Stand down for a prompt sent to the chat's agent meanwhile, whatever the generation. */
      yieldToPrompts = false,
    ) {
      const generation = owner.kind === "turn" ? owner.turn.turnIndex + 1 : 0
      const existing = owner.kind === "turn" ? owner.turn.warmPreparation : chat.initialWarmPreparation
      // A ready pair this process did not prepare, one left by a restart, is prepared again in
      // place: its two worktrees are free once the record below replaces it.
      const replaced = existing?.generation === generation && existing.state === "ready" ? existing : undefined
      if (replaced && isWarmPairTrusted(store, chat._id, generation)) return
      if (yield* criticalVolume(chat.repository.root)) return
      // The turn this work is logged under; the first pair has none.
      const turnID = owner.kind === "turn" ? owner.turn._id : undefined
      const pending = { generation, state: "pending" as const, worktrees: {} }
      // An artifact is written once per ID, and the first pair can be prepared again after a
      // failure or a stand-down, so each of its attempts stores its manifest under an ID of its own
      // and removes it when the attempt leaves nothing that refers to it.
      const manifestID = turnID
        ? `${turnID}|warm-${generation}-copy-manifest`
        : `${chat._id}|warm-${generation}-${randomBytes(4).toString("hex")}-copy-manifest`
      const discardAttemptManifest = turnID
        ? Effect.void
        : promise(() => store.artifacts.deleteOne({ _id: manifestID })).pipe(Effect.ignore)
      const key = warmPairKey(chat._id, generation)
      distrustWarmPair(store, chat._id, generation)
      warmMarks.delete(key)
      yield* writeWarmRecord(store, owner, pending)
      if (replaced) {
        // Nothing refers to the replaced pair's forks and manifest any more. A turn's manifest ID
        // is the one this attempt stores under, and a store keeps the first artifact written
        // under an ID, so the old one has to go before the new one is stored.
        const replacedSlots = Object.values(replaced.worktrees)
        yield* disposeWarmSessions(replacedSlots.map((slot) => slot?.forkedSessionID))
        const replacedManifests = new Set(replacedSlots.flatMap((slot) => (slot ? [slot.copyManifestID] : [])))
        yield* Effect.forEach(
          replacedManifests,
          (id) => promise(() => store.artifacts.deleteOne({ _id: id })).pipe(Effect.ignore),
          { discard: true },
        )
      }
      const lock = chat.canonicalCheckout?.commonGitDir ?? chat.repository.root
      const startedAt = performance.now()
      let superseded = false
      // Every worktree this attempt adopted or created: after a failure none is in a known state.
      const touched = new Set<string>()
      const forkedSessions: string[] = []
      const outcome = yield* Effect.exit(
        Effect.gen(function* () {
          // Listed while the snapshot is taken rather than under the lock. The processes that
          // matter, a shell left in a released worktree, were there before this began.
          const working = yield* Effect.forkChild(
            Effect.promise(async () => {
              const runs = await store.runsForChat(chat._id).catch(() => [])
              const owned = new Set(runs.flatMap((run) => (run.worktreeRemovedAt ? [] : [basename(run.worktree)])))
              return slotPoolProcesses(slotPool(chat), owned)
            }),
          )
          // Followed from before the snapshot, so the manifest's identities are covered.
          yield* promise(() => journal.begin(chat._id, chat.repository.root, []))
          const base = yield* withBackgroundRepositoryMutation(
            lock,
            withGit(snapshotBase({ canonical: chat.repository.root })),
          ).pipe(Effect.mapError(error))
          const configuration = yield* promise(() => arenaCopyConfiguration(base.root))
          const raw = yield* promise(() =>
            createIgnoredContentSnapshot({
              canonical: base.root,
              policy: configuration,
              scan: watcherBackendUnavailable() !== undefined,
            }),
          )
          const manifest: CopyManifest = { ...raw, manifestID }
          const roots = copiedDirectoryRoots(manifest)
          yield* promise(() => journal.retarget(chat._id, roots))
          yield* promise(() => journal.renew(chat._id))
          // Taken before either side clones anything, so a write to the checkout that either
          // clone could have missed is still reported at the send.
          const warmMark = journal.mark(chat._id)
          yield* promise(() =>
            store.storeArtifact({
              _id: manifestID,
              ...(turnID ? { turnID } : {}),
              kind: "other",
              mimeType: "application/json",
              encoding: "json",
              compression: "none",
              data: encoder.encode(JSON.stringify(manifest)),
              createdAt: new Date(manifest.createdAt),
            }),
          )
          // The spare and the previous winner's release decide which worktrees are free.
          const reserved = yield* settleSlotWork(chat._id, Duration.seconds(5))
          const listed = yield* Fiber.join(working)
          const branch = base.branch || undefined
          const snapshot = { frozenHead: base.frozenHead, indexTree: base.indexTree, workingTree: base.baseTree }
          const targets = {
            a: join(isolatedRoot(chat.repository.root), contestantWorktreeName(chat._id, generation, "a")),
            b: join(isolatedRoot(chat.repository.root), contestantWorktreeName(chat._id, generation, "b")),
          }
          const newSlot: Effect.Effect<RootObservation> = Effect.succeed({
            complete: false,
            changed: new Set(),
            reason: "a new worktree has no history",
          })
          // Only the pool scan and the host copies take the repository lock: a host is a copy of the
          // checkout's git directory, which a promotion or a snapshot in another chat of the same
          // repository writes. The file sync, the instances and the forks touch only this chat's
          // pool and sessions, which the start lock the caller holds keeps to this preparation, so a
          // vote, a send or an agent prompt in another chat does not wait for them.
          const claimed = yield* withBackgroundRepositoryMutation(
            lock,
            Effect.gen(function* () {
              if (yield* warmPairIsSuperseded(store, chat._id, generation, yieldToPrompts)) {
                superseded = true
                return yield* Effect.fail(new Error("Arena warm preparation stood down for a turn that started"))
              }
              // Taken before the host copies, so a change that lands during them reads as a change.
              const metadataFingerprint = yield* promise(() => hostMetadataFingerprint(base.commonGitDir))
              const free = yield* scanSlotPool(store, chat, reserved, listed)
              const sources = assignSlots(free, targets, directoryIdentity)

              const claimSide = Effect.fnUntraced(function* (side: Side) {
                const name = contestantWorktreeName(chat._id, generation, side)
                const from = sources[side]
                const started = performance.now()
                if (from) {
                  touched.add(targets[side])
                  const adopted = yield* Effect.exit(
                    adoptSlot({
                      chat,
                      from,
                      to: targets[side],
                      name,
                      branch,
                      head: base.frozenHead,
                      baseTree: snapshot.workingTree,
                      roots,
                      metadataFingerprint,
                    }),
                  )
                  if (Exit.isSuccess(adopted)) {
                    return {
                      side,
                      name,
                      from,
                      started,
                      adoptMs: Math.round(performance.now() - started),
                      info: adopted.value.info,
                      observeSlot: adopted.value.observeSlot,
                      indexRebuilt: !adopted.value.info.indexKept,
                    }
                  }
                  if (Cause.hasInterrupts(adopted.cause)) return yield* Effect.failCause(adopted.cause)
                  // Whatever the adopt left is in no known state; it goes, and this side starts over.
                  yield* Effect.logWarning("Arena could not adopt a worktree; creating one instead", {
                    chatID: chat._id,
                    turnID,
                    side,
                    from,
                    cause: adopted.cause,
                  })
                  yield* retireSlot(chat, from).pipe(Effect.ignore)
                  yield* retireSlot(chat, targets[side]).pipe(Effect.ignore)
                }
                touched.add(targets[side])
                const info = yield* claimSlot({
                  chat,
                  name,
                  branch,
                  head: base.frozenHead,
                  baseTree: snapshot.workingTree,
                  metadataFingerprint,
                })
                touched.add(info.directory)
                return {
                  side,
                  name,
                  from: undefined,
                  started,
                  adoptMs: Math.round(performance.now() - started),
                  info,
                  observeSlot: newSlot,
                  indexRebuilt: undefined,
                }
              })

              const sides = yield* Effect.forEach(["a", "b"] as const, claimSide, { concurrency: 2 })
              return { metadataFingerprint, free, sources, sides }
            }),
          )

          const syncSide = Effect.fnUntraced(function* (slot: (typeof claimed.sides)[number]) {
            const context = { chatID: chat._id, turnID, side: slot.side }
            const synced = yield* Effect.exit(
              syncSlotContent({
                chat,
                directory: slot.info.directory,
                branch,
                base: snapshot,
                manifest,
                observeSlot: slot.observeSlot,
                indexRebuilt: slot.indexRebuilt,
              }),
            )
            if (Exit.isSuccess(synced)) {
              const sync: SlotSyncTimings = {
                syncPath: slot.from ? "adopted" : "created",
                syncMs: Math.round(performance.now() - slot.started),
                adoptMs: slot.adoptMs,
                ...synced.value.timings,
              }
              yield* logSlotSync(
                slot.from ? { ...context, from: slot.from } : context,
                slot.info.directory,
                sync,
                synced.value.reasons,
              )
              return { side: slot.side, info: slot.info, sync, leftOut: synced.value.leftOut }
            }
            if (!slot.from || Cause.hasInterrupts(synced.cause)) return yield* Effect.failCause(synced.cause)
            // An adopted worktree that did not sync is in no known state; this side starts over.
            yield* Effect.logWarning("Arena could not adopt a worktree; creating one instead", {
              ...context,
              from: slot.from,
              cause: synced.cause,
            })
            const started = performance.now()
            const info = yield* withBackgroundRepositoryMutation(
              lock,
              Effect.gen(function* () {
                yield* retireSlot(chat, slot.info.directory).pipe(Effect.ignore)
                const created = yield* claimSlot({
                  chat,
                  name: slot.name,
                  branch,
                  head: base.frozenHead,
                  baseTree: snapshot.workingTree,
                  metadataFingerprint: claimed.metadataFingerprint,
                })
                touched.add(created.directory)
                return created
              }),
            )
            const adoptMs = Math.round(performance.now() - started)
            const created = yield* syncSlotContent({
              chat,
              directory: info.directory,
              branch,
              base: snapshot,
              manifest,
              observeSlot: newSlot,
            })
            const sync: SlotSyncTimings = {
              syncPath: "created",
              syncMs: Math.round(performance.now() - started),
              adoptMs,
              ...created.timings,
            }
            yield* logSlotSync(context, info.directory, sync, created.reasons)
            return { side: slot.side, info, sync, leftOut: created.leftOut }
          })

          const prepared = yield* Effect.forEach(claimed.sides, syncSide, { concurrency: 2 })
          // After the adopts: one racing them could delete an old host before its index moved.
          yield* sweepSlotTrash(chat)
          const [preparedA, preparedB] = prepared
          if (!preparedA || !preparedB) return yield* Effect.fail(new Error("Warm pair preparation lost a side"))
          const contentFingerprint = yield* matchPairContent({
            context: { chatID: chat._id, turnID },
            sides: [
              { directory: preparedA.info.directory, leftOut: preparedA.leftOut },
              { directory: preparedB.info.directory, leftOut: preparedB.leftOut },
            ],
            manifest,
          })
          // Both worktrees are verified, so their instances can start booting now, alongside the
          // mirror and the forks, rather than after the pair is published. A failure below retires
          // the worktrees, which stops these first.
          yield* Effect.forEach(
            prepared,
            (slot) => prepareContestant(slot.info.directory, { chatID: chat._id, turnID, side: slot.side }),
            { discard: true },
          )
          const records = prepared.map(
            (slot) =>
              ({
                side: slot.side,
                name: basename(slot.info.directory),
                directory: slot.info.directory,
                ...(branch ? { branch } : {}),
                sourceHead: base.frozenHead,
                sourceCommit: base.baseCommit,
                sourceIndexTree: base.indexTree,
                sourceWorkingTree: base.baseTree,
                copyManifestID: manifestID,
                contentFingerprint,
                ready: true,
                sync: slot.sync,
              }) satisfies WarmWorktreeRecord,
          )
          // A fresh host holds exactly the checkout's refs minus Arena's own, so this mirror
          // should find nothing to do; it also copies `origin`. A failure here only costs the
          // send a full mirror.
          const mirrorWarmHost = (slot: WarmWorktreeRecord) =>
            withGit(
              mirrorCanonicalRefs({
                canonical: chat.repository.root,
                host: hostRepoPath(slot.directory),
                worktree: slot.directory,
              }),
            ).pipe(
              preparationPhase("mirror-refs", { chatID: chat._id, turnID, side: slot.side }),
              Effect.as({ ...slot, refsMirrored: true }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Arena warm ref mirror failed; the send mirrors in full", {
                  chatID: chat._id,
                  side: slot.side,
                  cause,
                }).pipe(Effect.as(slot)),
              ),
            )
          // The mirror reads the checkout's refs, so it takes the lock again, as the retirements do.
          const mirrored = yield* withBackgroundRepositoryMutation(
            lock,
            Effect.gen(function* () {
              const mirrored = yield* Effect.forEach(records, mirrorWarmHost, { concurrency: 2 })
              // One free worktree is enough to spare; the rest would only be watched and kept.
              const unused = claimed.free.filter(
                (directory) => directory !== claimed.sources.a && directory !== claimed.sources.b,
              )
              yield* Effect.forEach(
                unused.slice(1),
                (directory) =>
                  retireSlot(chat, directory).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Arena could not retire a surplus worktree", {
                        chatID: chat._id,
                        directory,
                        cause,
                      }),
                    ),
                  ),
                { discard: true },
              )
              return mirrored
            }),
          )
          // Forked under the start lock the caller holds, so a send to this chat waits for a ready
          // pair instead of taking directories a fork is still writing into.
          const [a, b] = yield* prepareWarmSessions(store, chat, generation, mirrored, (id) => forkedSessions.push(id))
          if (!a || !b) return yield* Effect.fail(new Error("Warm pair preparation lost a side"))
          // Publish readiness before the caller hands the start lock to a waiting send, so it can
          // claim this pair as soon as its snapshot is ready.
          yield* writeWarmRecord(store, owner, { generation, state: "ready", worktrees: { a, b } })
          if (warmMark) warmMarks.set(key, warmMark)
          trustWarmPair(store, chat._id, generation)
          yield* sealWarmPair(store, chat._id, generation, manifest, { a, b }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not seal a warm pair", { chatID: chat._id, generation, cause }),
            ),
            Effect.forkIn(scope),
          )
          yield* promise(() =>
            store.updateChat({ _id: chat._id }, { $set: { warmGeneration: generation, updatedAt: new Date() } }),
          )
          return { a, b }
        }),
      )
      if (superseded) {
        // The turn that superseded this builds its own pair. Leave no warm record: the turn
        // then prepares both sides, which is the fallback a missing pair already has, and the
        // readiness strip stays quiet because nothing failed. A first pair that stood down for
        // the agent's own prompt is prepared again the next time the chat is opened.
        yield* writeWarmRecord(store, owner, undefined)
        distrustWarmPair(store, chat._id, generation)
        yield* disposeWarmSessions(forkedSessions)
        yield* discardAttemptManifest
        // This attempt began the journal; a chat that is gone has no turn to keep it for.
        const current = yield* promise(() => store.chat(chat._id))
        if (current?.status === "archived" || current?.checkoutEvicted) {
          yield* promise(() => journal.stop(chat._id)).pipe(Effect.ignore)
        }
        yield* Effect.logInfo("Arena warm preparation stood down for a turn that started", {
          chatID: chat._id,
          turnID,
          generation,
        })
        return
      }
      if (Exit.isFailure(outcome)) {
        yield* withBackgroundRepositoryMutation(
          lock,
          Effect.forEach(touched, (directory) => retireSlot(chat, directory).pipe(Effect.ignore), {
            concurrency: 2,
            discard: true,
          }),
        )
        yield* Effect.logWarning("Arena warm pair failed", { chatID: chat._id, generation, cause: outcome.cause })
        yield* writeWarmRecord(store, owner, { ...pending, state: "failed", error: causeMessage(outcome.cause) })
        distrustWarmPair(store, chat._id, generation)
        warmMarks.delete(key)
        yield* disposeWarmSessions(forkedSessions)
        yield* discardAttemptManifest
        yield* promise(() =>
          store.updateChat({ _id: chat._id }, { $set: { warmGeneration: generation, updatedAt: new Date() } }),
        )
        return
      }
      yield* Effect.logInfo("Arena warm pair prepared", {
        chatID: chat._id,
        turnID,
        generation,
        durationMs: Math.round(performance.now() - startedAt),
        sides: JSON.stringify({ a: outcome.value.a.sync, b: outcome.value.b.sync }),
      })
      // The pair moved the previous turn's worktrees to new paths.
      yield* discardSnapshotRepositories(store, chat._id)
    })

    /**
     * Warming stays after completion, in the detached vote task. Serialize it with admission
     * before either path snapshots or claims this generation. A submission that arrives during
     * warming reuses the completed pair; if admission wins, skip warming before copying anything.
     * The generation check also prevents delayed housekeeping from warming an obsolete turn.
     */
    const prepareWarmPairAfterCompletion = Effect.fn("Arena.prepareWarmPairAfterCompletion")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
    ) {
      yield* turnStartLock(chat._id)
        .withPermits(1)(
          Effect.gen(function* () {
            const current = yield* promise(() => store.chat(chat._id))
            if (
              !current ||
              current.status !== "ready" ||
              current.activeTurnID ||
              current.checkoutEvicted ||
              current.turnCount !== turn.turnIndex + 1
            )
              return
            yield* prepareWarmPair(store, current, { kind: "turn", turn })
          }),
        )
        .pipe(
          preparationPhase("warm", { chatID: chat._id, turnID: turn._id }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena warm preparation failed", { chatID: chat._id, turnID: turn._id, cause }),
          ),
        )
    })

    // A chat's first pair while it is being prepared, so opening the chat again joins it.
    const initialWarmUps = new Map<string, Fiber.Fiber<void>>()
    // Chats whose first pair failed in this process: failures in a row, and when the next try may start.
    const initialWarmRetries = new Map<string, { readonly failures: number; readonly at: number }>()

    /**
     * Whether a chat's first turn still wants a pair: nothing sent, nothing in the way of a send,
     * and no pair ready. A conflicted trunk refuses the send, so it gets no pair either. Nor does
     * a chat whose agent is working: the checkout is half edited, the transcript is still being
     * written, and the agent's next edits would leave the pair stale.
     */
    const wantsInitialWarmPair = (chat: ChatDocument) =>
      chat.turnCount === 0 &&
      chat.status === "ready" &&
      !chat.activeTurnID &&
      !chat.checkoutEvicted &&
      !chat.trunkConflicts?.length &&
      !activeNormalTurns.active(chat.canonicalSessionID) &&
      chat.initialWarmPreparation?.state !== "ready"

    /**
     * Prepare a chat's first pair once it has been open a moment without a send, so its first
     * send reuses a pair as every later one does. Opening or subscribing never waits on this, and
     * a failure only leaves that send to build its own pair. Like the warm-up after a vote it runs
     * under the start lock, so a send arriving meanwhile waits for the pair and then reuses it.
     */
    const warmInitialPair = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      if (!initialWarmEnabled()) return
      // A pending record is a warm-up or a send's refresh running now; one a stopped process left
      // is cleared at startup.
      if (!wantsInitialWarmPair(chat) || chat.initialWarmPreparation?.state === "pending") return
      const chatID = chat._id
      if (initialWarmUps.has(chatID)) return
      if ((initialWarmRetries.get(chatID)?.at ?? 0) > Date.now()) return
      const owner: WarmOwner = { kind: "chat", chatID }
      const fiber = yield* Effect.sleep(Duration.millis(INITIAL_WARM_DELAY_MS)).pipe(
        Effect.andThen(
          turnStartLock(chatID)
            .withPermits(1)(
              Effect.gen(function* () {
                const current = yield* promise(() => store.chat(chatID))
                if (!current || !wantsInitialWarmPair(current)) return
                const checkout = current.canonicalCheckout?.root ?? current.repository.root
                if (yield* promise(() => store.checkoutEviction(checkout))) return
                const attempt = yield* Effect.exit(prepareWarmPair(store, current, owner))
                // A stand-down leaves no record and is no failure; the next open simply tries again.
                const state = (yield* warmRecordFor(store, current))?.preparation.state
                if (state === "ready") initialWarmRetries.delete(chatID)
                else if (state === "failed" || Exit.isFailure(attempt)) {
                  const failures = (initialWarmRetries.get(chatID)?.failures ?? 0) + 1
                  const wait = Math.min(INITIAL_WARM_RETRY_MS * 2 ** (failures - 1), INITIAL_WARM_RETRY_MAX_MS)
                  initialWarmRetries.set(chatID, { failures, at: Date.now() + wait })
                }
                if (Exit.isFailure(attempt)) return yield* Effect.failCause(attempt.cause)
              }),
            )
            .pipe(preparationPhase("warm", { chatID })),
        ),
        Effect.catchCause((cause) => Effect.logWarning("Arena initial warm preparation failed", { chatID, cause })),
        Effect.forkIn(scope),
      )
      initialWarmUps.set(chatID, fiber)
      fiber.addObserver(() => {
        if (initialWarmUps.get(chatID) === fiber) initialWarmUps.delete(chatID)
      })
    })

    /**
     * The chat's next pair when a restart left it ready but untrusted and nothing is about to use
     * or change it: the chat is idle the way a send is admitted, and the pair is its next turn's.
     */
    const restartedWarmPair = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      const idle =
        chat.status === "ready" &&
        !chat.activeTurnID &&
        !chat.checkoutEvicted &&
        !chat.trunkConflicts?.length &&
        !activeNormalTurns.active(chat.canonicalSessionID)
      if (!idle || chat.warmGeneration !== chat.turnCount) return undefined
      if (yield* promise(() => store.checkoutEviction(chat.canonicalCheckout?.root ?? chat.repository.root))) {
        return undefined
      }
      // The canonical session moves to the winner at every vote, so a pass on it came after the
      // last battle: the user is working with the agent, whose next edits would leave the pair
      // stale.
      if (yield* promise(() => store.latestSingleAgentRating(chat.canonicalSessionID))) return undefined
      const found = yield* warmRecordFor(store, chat)
      if (found?.preparation.state !== "ready" || isWarmPairTrusted(store, chat._id, chat.turnCount)) return undefined
      return found
    })

    /**
     * A restart leaves every ready pair untrusted, and a send refreshes an untrusted pair its seal
     * does not vouch for (`restoreSealedPair`): a new host, a new fork, and a clone of every
     * ignored root this process has no record of. The chat worked in last is the one most likely
     * to be sent to next, so its pair is trusted from its seal now, or else prepared again in the
     * background, and that send reuses it. Only that chat: an older one is less
     * likely to be sent to than to hold up, while its host copies take the repository lock, a
     * vote or a prompt in the chat the user is in. The others keep their pairs for a refresh at
     * their next send. Like the warm-up after a vote it runs under the start lock, so a send
     * arriving meanwhile waits for the pair and then reuses it; unlike it, it stands down for a
     * prompt to the chat's agent that comes before its build claims the two worktrees.
     */
    const rewarmLatestPair = Effect.fnUntraced(function* (store: Store) {
      const chats = yield* promise(() => store.chats.find({}).toArray())
      const latest = chats
        .filter((chat) => chat.status !== "archived")
        .toSorted((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())[0]
      // A chat that did not recover warms nothing until it does.
      if (!latest || unrecovered.has(latest._id) || !(yield* restartedWarmPair(store, latest))) return
      const chatID = latest._id
      yield* Effect.sleep(Duration.millis(RESTART_REWARM_DELAY_MS))
      yield* turnStartLock(chatID)
        .withPermits(1)(
          Effect.gen(function* () {
            const current = yield* promise(() => store.chat(chatID))
            const found = current ? yield* restartedWarmPair(store, current) : undefined
            if (!current || !found) return
            const generation = current.turnCount
            if (yield* restoreSealedPair(store, current, found)) {
              // Booted now, as a warm-up would have, so the send prompts contestants that are ready.
              for (const side of ["a", "b"] as const) {
                const directory = found.preparation.worktrees[side]?.directory
                if (directory) yield* prepareContestant(directory, { chatID, side })
              }
              return
            }
            yield* Effect.logInfo("Arena re-warming the latest pair after a restart", { chatID, generation })
            yield* prepareWarmPair(store, current, found.owner, true)
            // A stand-down leaves no record.
            const outcome = (yield* warmRecordFor(store, current))?.preparation.state ?? "stood down"
            yield* Effect.logInfo("Arena re-warmed the latest pair after a restart", { chatID, generation, outcome })
          }),
        )
        .pipe(preparationPhase("warm", { chatID }))
    })

    const retainWinnerAndStopLoser = Effect.fn("Arena.retainWinnerAndStopLoser")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
      winner: RunDocument,
      runs: readonly RunDocument[],
      /** False when recovery finishes a cleanup a quit cut off: it is not new work in the chat. */
      touch = true,
    ) {
      if (!winner.finalCommit) return yield* Effect.fail(new Error("Arena winner has no final commit"))
      const services = yield* captureRunServices(store, winner)
      const current = yield* promise(() => store.turn(turn._id))
      if (current?.applyBaseChoice === "discard_winner") return
      yield* promise(() =>
        store.updateRun(winner._id, {
          services,
          retention: "retained_until_next_send",
        }),
      )
      yield* promise(() =>
        store.updateChat(
          { _id: chat._id, activeTurnID: turn._id },
          {
            $set: {
              retainedWinner: {
                runID: winner._id,
                worktree: winner.worktree,
                resultRef: `${refRoot(turn)}/selected`,
                state: "live",
              },
              ...(touch ? { updatedAt: new Date() } : {}),
            },
          },
        ),
      )

      const loser = runs.find((run) => run.side !== winner.side)
      if (!loser) {
        yield* promise(() => store.updateTurn(turn._id, { cleanup: { state: "complete" } }))
        return
      }
      // The loser's run is over, so its instance and its services are all that can still write
      // into the worktree. Stopping them here starts the settle window of the worktree's watch
      // while the winner is still being applied, instead of when the warm-up adopts it.
      // Stopping the loser's services stays inline: its port is the next turn's side-B port,
      // so a server still holding it has to be gone before anything dispatches. Unlinking its
      // worktree does not — that is a 5 GB tree nobody is waiting on, and it used to sit
      // between the vote and the chat becoming ready.
      const loserCleanup = yield* Effect.exit(
        trackOperation(
          store,
          turn._id,
          "releasing_loser",
          Effect.gen(function* () {
            yield* stopPreparation(loser.worktree)
            yield* instances.disposeDirectory(loser.worktree)
            const instanceStoppedAt = Date.now()
            const stopped = yield* stopRunServices(store, loser)
            const failures = stopped.filter((record) => record.status === "failed" || !record.verified)
            if (failures.length > 0) {
              yield* promise(() => store.updateRun(loser._id, { retention: "cleanup_failed" }))
              return yield* Effect.fail(
                new Error(`Arena could not stop ${failures.length} losing service${failures.length === 1 ? "" : "s"}`),
              )
            }
            return { instanceStoppedAt, stoppedCount: stopped.length }
          }),
        ),
      )
      if (Exit.isFailure(loserCleanup)) {
        yield* promise(() =>
          store.updateTurn(turn._id, { cleanup: { state: "failed", error: Cause.pretty(loserCleanup.cause) } }),
        )
        yield* scheduleFailedCleanupRetry(store, turn.chatID)
        return
      }
      const { instanceStoppedAt, stoppedCount } = loserCleanup.value
      // With no service to stop, the instance was the last writer; the scan that found nothing
      // does not have to count against the settle window.
      markSlotStopped(loser.worktree, stoppedCount === 0 ? instanceStoppedAt : Date.now())
      // Left `pending` for `removeLoserWorktree`, which runs once the chat is `ready`.
      yield* promise(() => store.updateTurn(turn._id, { cleanup: { state: "pending" } }))
      return loser
    })

    /**
     * The other half of the loser's cleanup, split off so it runs after `completeTurn`: the
     * loser lets go of its worktree, which the next pair then adopts. Ordering, not forking: the
     * tail of a promotion is already detached from the vote, and the warm-up that follows needs
     * the worktree released.
     *
     * A release that fails is reported after the fact rather than holding the turn open. The
     * worktree then stays owned, and the next pair is built without it.
     */
    const removeLoserWorktree = Effect.fn("Arena.removeLoserWorktree")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
      loser: RunDocument,
    ) {
      // In the service's scope and tracked, so archive and eviction wait for it rather than
      // remove the worktree while it is being released.
      const release = yield* releaseRunSlot(store, loser).pipe(Effect.forkIn(scope))
      slotReleases.set(chat._id, release)
      release.addObserver(() => {
        if (slotReleases.get(chat._id) === release) slotReleases.delete(chat._id)
      })
      const removal = yield* Fiber.await(release)
      if (Exit.isFailure(removal)) {
        yield* Effect.logWarning("Arena losing worktree release failed", {
          turnID: turn._id,
          runID: loser._id,
          cause: removal.cause,
        })
      }
      yield* promise(() =>
        store.updateTurn(turn._id, {
          cleanup: Exit.isFailure(removal)
            ? { state: "failed", error: Cause.pretty(removal.cause) }
            : { state: "complete" },
        }),
      )
    })

    // Discard never writes the checkout. Even when inspection fails, release the active
    // turn so Git repair can be verified on the next send or poll.
    const releaseDiscardedTurn = Effect.fn("Arena.releaseDiscardedTurn")(function* (
      store: Store,
      turn: TurnDocument,
      chat: ChatDocument,
    ) {
      let inspectionError: string | undefined
      const canonical = yield* withGit(inspectCanonical(chat.repository.root)).pipe(
        gitDeadline("checking the checkout after discard"),
        Effect.catch((cause) => {
          inspectionError = error(cause).message
          return Effect.logWarning("Arena could not refresh the checkout after discard", {
            turnID: turn._id,
            cause,
          }).pipe(Effect.as(undefined))
        }),
      )
      if (turn.state !== "discarded") yield* promise(() => store.transitionTurn(turn._id, "discarded"))
      // The refresh this turn's send claimed, left pending by a restart, is never finished once the
      // battle is discarded, and release and eviction wait while it is (`warmRecordsOf`). Only the
      // forked sessions no run took over go (`unusedWarmSlots`).
      const discarded = yield* promise(() => store.turn(turn._id))
      const stale = discarded?.warmPreparation
      if (discarded && stale?.state === "pending" && stale.generation === discarded.turnIndex) {
        const runs = yield* promise(() => store.runsForChat(chat._id))
        yield* writeWarmRecordNow(store, { kind: "turn", turn: discarded }, undefined)
        yield* disposeWarmSessions(unusedWarmSlots([stale], runs).map((slot) => slot.forkedSessionID))
      }
      const released = yield* promise(() =>
        store.completeTurn({
          chatID: chat._id,
          turnID: turn._id,
          // Discard did not change the checkout; keep the last known state when Git cannot read it.
          canonicalSHA: canonical?.head ?? chat.currentCanonicalSHA,
          canonicalSessionID: chat.canonicalSessionID,
          ...(canonical?.branch ? { branch: canonical.branch } : {}),
          ...(canonical
            ? { detached: canonical.detached, indexTree: canonical.indexTree, trunkConflicts: canonical.conflicts }
            : {}),
          completedAt: new Date(),
        }),
      )
      if (
        inspectionError &&
        (ArenaGitCorruption.isCorruption(inspectionError) || ArenaGitCorruption.accessFailed(inspectionError))
      ) {
        yield* blockCanonicalCheckout(store, released, inspectionError)
      }
    })

    /**
     * End a battle that failed before anyone decided it: record the abort, settle both sides, remove
     * their worktrees and give the chat back. False when another caller recorded a different
     * decision first.
     *
     * A battle that failed while it was being created is recorded before the control plane answers,
     * so an unreachable service cannot leave it stuck, and its pair is never stored or named
     * (`identitiesRevealed`). The control plane still resolves it in the background, which stops the
     * assignments routing.
     */
    const abortUnresolved = Effect.fn("Arena.abortUnresolved")(function* (
      store: Store,
      turn: TurnDocument,
      expectedState: AbortableState,
      chat: ChatDocument,
      reason: string,
    ) {
      const reveal = expectedState !== "creation_failed" && !battleNeverSetUp(turn)
      const resolved = reveal ? yield* promise(() => resolvedPlacement(turn, "aborted")) : undefined
      // A Retry from another window can bring back a battle whose discard the control plane holds.
      if (resolved?.decision === "discard") {
        yield* discardCommitted(store, turn._id, resolved)
        return true
      }
      if (resolved && resolved.decision !== "aborted") {
        return yield* Effect.fail(new Error(`Arena battle was already resolved as ${resolved.decision}`))
      }
      const aborted = yield* promise(() =>
        store.recordAbort({
          turnID: turn._id,
          expectedState,
          reason,
          ...(resolved ? { models: resolved.models } : {}),
          at: new Date(),
        }),
      )
      if (!aborted.recorded && aborted.turn.resolution?.kind !== "aborted") return false
      if (resolved && identitiesRevealed(aborted.turn.resolution)) {
        yield* revealTelemetry(aborted.turn, resolved.metrics)
        yield* settleAbandonedRuns(store, turn, "interrupted", reason)
      } else {
        yield* promise(() => modelsForDecision(turn, "aborted")).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena could not resolve a battle that never started", { turnID: turn._id, cause }),
          ),
          Effect.forkIn(scope),
        )
        yield* releaseTelemetry(turn)
        yield* settleAbandonedRuns(
          store,
          turn,
          "error",
          reason === LOW_DISK_CODE
            ? "The disk filled up while preparing the battle. Free some space and try again."
            : reason === ArenaGitCorruption.code
              ? ArenaGitCorruption.message
              : reason === ArenaGitCorruption.transferCode
                ? ArenaGitCorruption.transferMessage
                : "Arena battle could not start",
        )
      }
      yield* promise(() => store.transitionTurn(turn._id, "discarding"))
      yield* cleanup(store, turn, chat.repository.root)
      yield* releaseDiscardedTurn(store, turn, chat)
      return true
    })

    /**
     * Stop and settle the sides an abandoned battle left pending. A side's first prompt can be in
     * flight before its worktree exists, and a run left `pending` reads as working forever.
     */
    const settleAbandonedRuns = Effect.fnUntraced(function* (
      store: Store,
      turn: TurnDocument,
      runState: "error" | "interrupted" | "stopped",
      message: string,
    ) {
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      yield* Effect.forEach(
        runs.filter((run) => run.runState === "pending"),
        (run) =>
          Effect.gen(function* () {
            yield* cancelRun(run.worktree, SessionID.make(run.rootSessionID), { shells: true }).pipe(
              Effect.timeoutOption(Duration.seconds(5)),
              Effect.ignore,
            )
            yield* closeInterruptedResponses(run).pipe(Effect.ignore)
            yield* promise(() =>
              store.updateRun(run._id, {
                runState,
                durationMs: null,
                selectable: false,
                ...(runState === "stopped" ? {} : { error: message }),
                completedAt: new Date(),
                finalizedAt: new Date(),
              }),
            )
          }),
        { concurrency: 2, discard: true },
      )
    })

    const abandonStoppedSaves = Effect.fnUntraced(function* (store: Store, turn: TurnDocument) {
      if (!turn.transitionTimestamps.stopping) return
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      if (runs.every((run) => run.finalizedAt)) return
      yield* cancelStopWatchdog(turn._id)
      yield* interruptTurnFibers(store, turn._id)
      yield* settleAbandonedRuns(store, turn, "stopped", "Arena stopped saving after the battle was decided")
      const remaining = yield* promise(() => store.runsForTurn(turn._id))
      yield* Effect.forEach(
        remaining.filter((run) => !run.finalizedAt),
        (run) =>
          Effect.gen(function* () {
            const at = new Date()
            yield* promise(() =>
              store.updateRun(run._id, { applicability: "blocked", selectable: false, finalizedAt: at }),
            )
            yield* promise(() => store.markRunFinalized({ turnID: turn._id, side: run.side, selectable: false, at }))
          }),
        { discard: true },
      )
    })

    const cleanup = Effect.fn("Arena.cleanup")(function* (store: Store, turn: TurnDocument, _canonical: string) {
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const runs = yield* ensureArchives(store, turn)
      // Releasing a run resets its turn's event numbering, so a queue still draining keeps its runs.
      const currentRecorder = recorder
      yield* awaitRecorder(turn._id, () => runs.forEach((run) => currentRecorder?.unregister(run._id)))
      const failures = yield* Effect.forEach(
        runs,
        (run) =>
          Effect.gen(function* () {
            const stopped = yield* stopRunServices(store, run)
            const stopFailures = stopped.filter((record) => record.status === "failed" || !record.verified)
            if (stopFailures.length > 0) {
              yield* promise(() => store.updateRun(run._id, { retention: "cleanup_failed" }))
              return yield* Effect.fail(new Error("Arena could not verify service shutdown"))
            }
            yield* removeStoppedRun(store, chat, run)
          }).pipe(
            Effect.as(undefined),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const latest = yield* promise(() => store.run(run._id))
                // A removal Git never finished reads as an owned worktree, so no pool sweep retires
                // it. The marker puts it on the retry path (`retryFailedRunCleanups`) instead.
                if (latest && !latest.worktreeRemovedAt)
                  yield* promise(() => store.updateRun(run._id, { retention: "cleanup_failed" }))
                yield* Effect.logWarning("Arena worktree cleanup failed", {
                  turnID: turn._id,
                  runID: run._id,
                  cause,
                })
                return { runID: run._id, error: Cause.pretty(cause) }
              }),
            ),
          ),
        { concurrency: 2 },
      )
      const errors = failures.filter((failure) => failure !== undefined)
      if (turn.applyBaseChoice === "discard_winner" && turn.appliedSide) {
        const winner = runs.find((run) => run.side === turn.appliedSide)
        if (winner) {
          yield* promise(() =>
            store.chats.updateOne(
              { _id: chat._id, activeTurnID: turn._id, "retainedWinner.runID": winner._id },
              { $unset: { retainedWinner: "" }, $set: { updatedAt: new Date() } },
            ),
          )
        }
      }
      yield* promise(() =>
        store.updateTurn(turn._id, {
          cleanup: errors.length
            ? {
                state: "failed",
                error: errors.map((failure) => `${failure.runID}: ${failure.error}`).join("\n"),
              }
            : { state: "complete" },
        }),
      )
      if (errors.length > 0) yield* scheduleFailedCleanupRetry(store, chat._id)
    })

    /**
     * Finish a parked promotion by discarding the selected result itself. A review parks after the
     * winner's transcript is grafted, so this path must not graft it again and must not run Git
     * promotion. The canonical transcript is read after cleanup
     * so messages the developer sent while the divergence was paused remain in the conversation.
     */
    const discardWinner = Effect.fn("Arena.discardWinner")(function* (store: Store, turn: TurnDocument) {
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const runs = yield* ensureArchives(store, turn)
      const winner = turn.appliedSide ? runs.find((run) => run.side === turn.appliedSide) : undefined

      // Write this before cleanup. If the daemon stops after the claim but before cleanup, startup
      // recovery sees the durable discarded marker and cannot fall through to Git application.
      yield* promise(() =>
        store.updateTurn(turn._id, {
          gitApplication: {
            state: "discarded",
            reason: "The winning result was discarded; the canonical checkout was left untouched.",
            ...(winner?.finalCommit ? { resultCommit: winner.finalCommit } : {}),
            ...(turn.gitApplication?.baseCommit ? { baseCommit: turn.gitApplication.baseCommit } : {}),
          },
        }),
      )
      yield* promise(() => store.transitionTurn(turn._id, "discarding"))
      yield* cleanup(store, turn, chat.repository.root)

      const messages = yield* sessions
        .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
        .pipe(Effect.mapError(error))
      yield* recordCanonicalTranscript(store, chat._id, messages)
      yield* releaseDiscardedTurn(store, turn, chat)
      return yield* respond(store, chat._id)
    })

    /**
     * Close the responses an engine restart cut off, the way a stop closes them: unfinished tool
     * calls end interrupted and the message ends aborted. A resumed loop then replays what the
     * response did without running its unfinished calls again, and the pane stops showing it live.
     */
    const closeInterruptedResponses: (run: RunDocument) => Effect.Effect<void, Error> = Effect.fn(
      "Arena.closeInterruptedResponses",
    )(function* (run: RunDocument) {
      const root = SessionID.make(run.rootSessionID)
      const ids = [root, ...(yield* descendants(root).pipe(Effect.mapError(error)))]
      yield* inDirectory(
        run.worktree,
        Effect.forEach(
          ids,
          (sessionID) =>
            Effect.gen(function* () {
              const messages = yield* sessions.messages({ sessionID })
              for (const message of messages) {
                if (message.info.role !== "assistant" || message.info.time.completed) continue
                const end = Date.now()
                for (const part of message.parts) {
                  if (part.type !== "tool") continue
                  if (part.state.status !== "pending" && part.state.status !== "running") continue
                  const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
                  yield* sessions.updatePart({
                    ...part,
                    state: {
                      ...part.state,
                      status: "error",
                      error: "Tool execution aborted",
                      metadata: { ...metadata, interrupted: true },
                      time: { start: "time" in part.state ? part.state.time.start : end, end },
                    },
                  })
                }
                yield* sessions.updateMessage({
                  ...message.info,
                  error:
                    message.info.error ??
                    SessionV1.AbortedError.Schema.make({ name: "MessageAbortedError", data: { message: "Aborted" } }),
                  time: { ...message.info.time, completed: end },
                })
              }
            }),
          { discard: true },
        ),
      ).pipe(Effect.mapError(error))
    })

    /**
     * Take a battle the engine's restart cut off back to the vote, as if both sides had settled: a
     * side that had finished keeps its result, and one that was working is committed as
     * interrupted, and the voter retries the battle (`retryBattle`). See `canReopenInterruptedBattle`.
     */
    const reopenInterruptedTurn = Effect.fn("Arena.reopenInterruptedTurn")(function* (
      store: Store,
      turn: TurnDocument,
      runs: readonly RunDocument[],
      canonical: string,
      verify = false,
    ) {
      if (turn.state !== "interrupted_recovery") {
        yield* promise(() => store.transitionTurn(turn._id, "interrupted_recovery"))
      }
      yield* Effect.forEach(
        runs.filter((run) => !run.finalizedAt),
        (saved) =>
          Effect.gen(function* () {
            const runtime: SideRuntime = {
              side: saved.side,
              turnID: saved.turnID,
              runID: saved._id,
              sessionID: SessionID.make(saved.rootSessionID),
              worktree: { name: `turn-${turn.turnIndex}-${saved.side}`, directory: saved.worktree },
              assignment: saved.assignment,
            }
            // Finalization had already committed and archived this side's finished result; only
            // its settlement was lost.
            const finished = saved.runState === "complete" && saved.archiveComplete === true && !!saved.finalCommit
            // Its contestant had finished too, and only the save waited for a file.
            const held = !finished && savedWhileHeld(saved)
            if (held) yield* finalizeSide(store, turn, runtime, Exit.void, true, "complete")
            else if (!finished) {
              yield* closeInterruptedResponses(saved)
              yield* finalizeSide(
                store,
                turn,
                runtime,
                Exit.fail(new Error(INTERRUPTED_RUN_MESSAGE)),
                true,
                "interrupted",
              )
            }
            const settled = yield* promise(() => store.run(saved._id))
            const selectable =
              (finished || held) && !!settled?.finalCommit && !!settled.finalTree && !!settled.permanentRef
            yield* promise(() =>
              store.updateRun(saved._id, {
                selectable,
                finalizedAt: new Date(),
                ...(held ? { waitingForFile: null } : {}),
              }),
            )
            yield* promise(() =>
              store.markRunFinalized({ turnID: turn._id, side: saved.side, selectable, at: new Date() }),
            )
          }).pipe(
            // Committed anyway, so the voter can still resume the side or discard the battle.
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
                yield* Effect.logWarning("Arena could not settle an interrupted side", {
                  turnID: turn._id,
                  runID: saved._id,
                  cause,
                })
                yield* promise(() =>
                  store.updateRun(saved._id, {
                    ...(savedWhileHeld(saved)
                      ? { runState: "error", error: `${RESULT_NOT_SAVED_MESSAGE}\n${finalizationErrorDetail(cause)}` }
                      : { runState: "interrupted", error: Cause.pretty(cause) }),
                    durationMs: null,
                    selectable: false,
                    completedAt: saved.completedAt ?? new Date(),
                    finalizedAt: new Date(),
                  }),
                )
                yield* promise(() =>
                  store.markRunFinalized({ turnID: turn._id, side: saved.side, selectable: false, at: new Date() }),
                )
              }),
            ),
          ),
        { concurrency: 2, discard: true },
      )
      yield* promise(() => store.transitionTurn(turn._id, "finalizing"))
      if (verify) {
        const latest = yield* promise(() => store.turn(turn._id))
        if (!latest?.pendingChoice)
          yield* promise(() => store.updateTurn(turn._id, { pendingChoice: { verify: true } }))
      }
      yield* openVote(store, turn, canonical)
    })

    /**
     * Engines before `reopenInterruptedTurn` parked a battle their restart cut off as a stopped one,
     * with its working sides never settled, and the voter could only keep one as it was or discard
     * it. Reopen such a battle to the vote so those sides can be resumed. Every side is settled
     * here, so a battle is reopened once.
     */
    const reopenParkedInterruptedTurn = Effect.fn("Arena.reopenParkedInterruptedTurn")(function* (
      store: Store,
      turn: TurnDocument,
    ) {
      if (turn.resolution || turn.transitionTimestamps.stopping) return
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      if (!runs.some((run) => run.runState === "interrupted" && !run.finalizedAt)) return
      yield* Effect.forEach(
        runs.filter((run) => !run.finalizedAt),
        (run) =>
          Effect.gen(function* () {
            yield* closeInterruptedResponses(run).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Arena could not close an interrupted side's responses", { runID: run._id, cause }),
              ),
            )
            const selectable = run.selectable === true
            yield* promise(() => store.updateRun(run._id, { selectable, finalizedAt: new Date() }))
            yield* promise(() =>
              store.markRunFinalized({ turnID: turn._id, side: run.side, selectable, at: new Date() }),
            )
          }),
        { concurrency: 2, discard: true },
      )
      yield* promise(() => store.transitionTurn(turn._id, "awaiting_vote"))
      yield* Effect.logInfo("Arena reopened a battle an earlier restart had parked", { turnID: turn._id })
    })

    const recoveringSaves = new Set<string>()
    const recoverSavesInBackground = <A, E>(turn: TurnDocument, recover: Effect.Effect<A, E>) =>
      Effect.suspend(() => {
        recoveringSaves.add(turn._id)
        return forkTurnWork(
          turn._id,
          recover.pipe(
            limitGit,
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.void
              return Effect.logWarning("Arena could not finish saving an interrupted battle", {
                turnID: turn._id,
                cause,
              }).pipe(Effect.andThen(Effect.sync(() => unrecovered.add(turn.chatID))))
            }),
            Effect.ensuring(Effect.sync(() => recoveringSaves.delete(turn._id))),
            Effect.interruptible,
          ),
        )
      }).pipe(Effect.uninterruptible)

    /**
     * End a battle the previous process left before both contestants' files were in place, as a setup
     * that failed: its sides hold part of the project or none of it, and choosing one applied the
     * rest as deletions. Engines before this parked such a battle for a choice, so a turn can also
     * arrive here from a later state. True when it was ended here.
     */
    const endBattleNeverSetUp = Effect.fn("Arena.endBattleNeverSetUp")(function* (
      store: Store,
      turn: TurnDocument,
      chat: ChatDocument,
    ) {
      if (!battleNeverSetUp(turn) || (turn.resolution && turn.resolution.kind !== "aborted")) return false
      if (recoveringSaves.has(turn._id)) return true
      let state: AbortableState
      switch (turn.state) {
        case "creating":
          state = "creation_failed"
          break
        // A Retry of a battle an earlier engine parked.
        case "running":
        case "finalizing":
        case "stopping":
          state = "interrupted_recovery"
          break
        case "interrupted_recovery":
        case "finalization_failed":
        case "awaiting_vote":
        case "awaiting_stop_resolution":
          state = turn.state
          break
        default:
          return false
      }
      const claimed =
        state === turn.state ? turn : (yield* promise(() => store.claimTransition(turn._id, turn.state, state))).turn
      const reason = setupFailureReason(turn.failureReason)
      // Recorded before any call is let through, so no window can still choose a side. The rest goes in
      // the background: removing the worktrees can take a while, and recovery gates every call.
      yield* promise(() => store.recordAbort({ turnID: turn._id, expectedState: state, reason, at: new Date() }))
      yield* recoverSavesInBackground(claimed, abortUnresolved(store, claimed, state, chat, reason))
      return true
    })

    /**
     * Wait again for the file a side's save waited for when the previous process quit, as the Retry
     * that would do the same. Not in a battle whose other side Retry would run: only the voter spends
     * on a model again.
     */
    const waitAgainForHeldFile = Effect.fn("Arena.waitAgainForHeldFile")(function* (store: Store, turnID: string) {
      const turn = yield* promise(() => store.turn(turnID))
      if (!turn) return
      const retries = battleRetries(turn, yield* promise(() => store.runsForTurn(turnID)))
      if (!retries.some(({ run }) => run.waitingForFile) || retries.some(({ action }) => action !== "save")) return
      yield* decisionLocks.withLock(turnID)(admitRetry(store, turnID))
    })

    const verifyRecoveredBallot = (store: Store, turn: TurnDocument): Effect.Effect<void> =>
      resumePendingChoice(store, turn._id, turn.chatID).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not verify a recovered choice", { turnID: turn._id, cause }),
        ),
        Effect.andThen(waitAgainForHeldFile(store, turn._id)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not wait again for a side's open file", { turnID: turn._id, cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      )

    const recoverExecutingTurn = Effect.fn("Arena.recoverExecutingTurn")(function* (
      store: Store,
      turn: TurnDocument,
      canonical: string,
      liveStop = false,
    ) {
      if (recoveringSaves.has(turn._id)) return
      if (turn.state === "early_selected" && turn.resolution?.kind === "early" && turn.appliedSide) {
        const appliedSide = turn.appliedSide
        const finish = Effect.gen(function* () {
          const runs = yield* promise(() => store.runsForTurn(turn._id))
          const unfinished = runs.filter((run) => !run.finalizedAt)
          yield* Effect.forEach(
            unfinished,
            (saved) =>
              Effect.gen(function* () {
                const runtime: SideRuntime = {
                  side: saved.side,
                  turnID: saved.turnID,
                  runID: saved._id,
                  sessionID: SessionID.make(saved.rootSessionID),
                  worktree: {
                    name: `turn-${turn.turnIndex}-${saved.side}`,
                    directory: saved.worktree,
                  },
                  assignment: saved.assignment,
                }
                yield* cancelRun(runtime.worktree.directory, runtime.sessionID).pipe(limitGit)
                const settled = yield* Effect.exit(
                  finalizeSide(
                    store,
                    turn,
                    runtime,
                    Exit.fail(new Error("Arena process restarted after an early selection")),
                    true,
                    "interrupted",
                  ),
                )
                if (Exit.isFailure(settled)) return
                yield* promise(() => store.updateRun(saved._id, { selectable: false, finalizedAt: new Date() }))
                yield* promise(() =>
                  store.markRunFinalized({
                    turnID: turn._id,
                    side: saved.side,
                    selectable: false,
                    at: new Date(),
                  }),
                )
              }),
            { concurrency: 2, discard: true },
          )
          yield* promote(store, turn, appliedSide)
        }).pipe(unlimitGit, Effect.mapError(error))
        yield* applyInBackground(store, turn, finish)
        return
      }
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const unfinished = runs.some((run) => !run.finalizedAt)
      if (canReopenInterruptedBattle(turn, runs)) {
        if (!unfinished) return yield* reopenInterruptedTurn(store, turn, runs, canonical)
        if (turn.state !== "interrupted_recovery") {
          const claimed = yield* promise(() => store.claimTransition(turn._id, turn.state, "interrupted_recovery"))
          if (!claimed.claimed) return
          turn = claimed.turn
        }
        yield* recoverSavesInBackground(
          turn,
          reopenInterruptedTurn(store, turn, runs, canonical, true).pipe(
            Effect.andThen(verifyRecoveredBallot(store, turn)),
          ),
        )
        return
      }
      if (turn.activeOperations?.length && operationTrackerFor(store).snapshot(turn._id).length === 0) {
        yield* promise(() => store.updateTurn(turn._id, { activeOperations: [] }))
      }
      const stoppedTurn = isStoppingBattle(turn) || turn.transitionTimestamps.stopping !== undefined
      const decisionAlreadyOpen = turn.state === "awaiting_stop_resolution"
      if (turn.state !== "interrupted_recovery" && !decisionAlreadyOpen) {
        const claimed = yield* promise(() => store.claimTransition(turn._id, turn.state, "interrupted_recovery"))
        if (!claimed.claimed) return
      }
      if (liveStop && runs.some((run) => run.runState === "pending")) {
        // Interruption stops Arena's fibers. Try canceling Core's separate session runners too,
        // but don't let a runner that won't close block recovery.
        yield* trackOperation(store, turn._id, "stopping_agents", cancelWorkingRuns(store, turn._id)).pipe(
          Effect.timeoutOption(Duration.seconds(5)),
        )
      }
      const recovered = new Map<Side, ComparisonSide>()
      const recoverRun = (saved: RunDocument) =>
        Effect.gen(function* () {
          const runtime: SideRuntime = {
            side: saved.side,
            turnID: saved.turnID,
            runID: saved._id,
            sessionID: SessionID.make(saved.rootSessionID),
            worktree: { name: `turn-${turn.turnIndex}-${saved.side}`, directory: saved.worktree },
            assignment: saved.assignment,
          }
          // A side that already finished or settled keeps its result, state, and timing.
          // Overwriting it on stop-recovery or restart wiped out a completed side's outcome.
          const settledState =
            saved.runState === "complete" || saved.runState === "error" || saved.runState === "stopped"
          if (saved.finalizedAt || (settledState && saved.archiveComplete === true && hasCurrentResult(saved))) {
            if (!saved.finalizedAt) {
              const selectable =
                saved.selectable === true ||
                (saved.runState === "complete" && !!saved.finalCommit && !!saved.finalTree && !!saved.permanentRef)
              yield* promise(() => store.updateRun(saved._id, { selectable, finalizedAt: new Date() }))
              yield* promise(() =>
                store.markRunFinalized({ turnID: turn._id, side: saved.side, selectable, at: new Date() }),
              )
            }
            if (!stoppedTurn && saved.finalCommit && turn.comparisonState !== "complete") {
              const input = yield* comparisonInput(store, turn, saved.side).pipe(Effect.option)
              if (Option.isSome(input)) recovered.set(saved.side, input.value)
            }
            return
          }

          yield* closeInterruptedResponses(saved)
          const fallbackState: RunDocument["runState"] = stoppedTurn ? "stopped" : "interrupted"
          const nextState: RunDocument["runState"] = settledState ? saved.runState : fallbackState
          const interrupted = stoppedTurn ? undefined : "Arena process restarted while the contestant was executing"
          const nextError = settledState ? saved.error : interrupted
          if (hasCurrentResult(saved)) {
            if (!settledState) {
              yield* promise(() =>
                store.updateRun(saved._id, {
                  runState: nextState,
                  durationMs: null,
                  ...(nextError ? { error: nextError } : {}),
                  completedAt: saved.completedAt ?? new Date(),
                }),
              )
            }
            yield* trackOperation(
              store,
              turn._id,
              "archiving_transcripts",
              archive(store, turn, runtime, nextState, nextError),
            )
          } else {
            yield* finalizeSide(
              store,
              turn,
              runtime,
              !settledState && nextError ? Exit.fail(new Error(nextError)) : Exit.void,
              true,
              nextState,
            )
          }
          const refreshed = yield* promise(() => store.run(saved._id))
          const selectable =
            nextState === "complete" && !!refreshed?.finalCommit && !!refreshed.finalTree && !!refreshed.permanentRef
          yield* promise(() => store.updateRun(saved._id, { selectable, finalizedAt: new Date() }))
          yield* promise(() =>
            store.markRunFinalized({ turnID: turn._id, side: saved.side, selectable, at: new Date() }),
          )
          // The summary reads the side back from the archive just written, as it would after a vote.
          // A side it cannot read, such as one whose transcript was over the artifact limit, gets
          // no summary; its result is finalized above and stays selectable.
          if (!stoppedTurn && turn.comparisonState !== "complete") {
            const input = yield* comparisonInput(store, turn, saved.side).pipe(Effect.option)
            if (Option.isSome(input)) recovered.set(saved.side, input.value)
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
              yield* promise(() =>
                store.updateRun(saved._id, {
                  ...(saved.runState === "pending"
                    ? { runState: stoppedTurn ? "stopped" : "interrupted", durationMs: null }
                    : {}),
                  selectable: false,
                  ...(!saved.finalCommit ? { applicability: "blocked" as const } : {}),
                  error: saved.error ?? `${RESULT_NOT_SAVED_MESSAGE}\n${finalizationErrorDetail(cause)}`,
                  completedAt: saved.completedAt ?? new Date(),
                  finalizedAt: new Date(),
                }),
              )
              yield* promise(() =>
                store.markRunFinalized({ turnID: turn._id, side: saved.side, selectable: false, at: new Date() }),
              )
              yield* Effect.logWarning("Arena could not archive an interrupted side", {
                turnID: turn._id,
                runID: saved._id,
                cause,
              })
            }),
          ),
        )
      const settle = Effect.gen(function* () {
        const verify = !liveStop && !decisionAlreadyOpen && unfinished
        const open = Effect.gen(function* () {
          if (verify) {
            const latest = yield* promise(() => store.turn(turn._id))
            if (latest?.state !== "interrupted_recovery" || latest.resolution) return
            if (!latest.pendingChoice)
              yield* promise(() => store.updateTurn(turn._id, { pendingChoice: { verify: true } }))
          }
          return yield* promise(() =>
            store.claimTransition(turn._id, "interrupted_recovery", "awaiting_stop_resolution"),
          )
        })
        const settled = yield* verify ? stopRecoveryLocks.withLock(turn._id)(open) : open
        if (!settled?.claimed) return
        if (verify) yield* verifyRecoveredBallot(store, settled.turn)
        const a = recovered.get("a")
        const b = recovered.get("b")
        if (!stoppedTurn && a && b && turn.comparisonState !== "complete") {
          yield* startUtility(store, turn, a, b, canonical).pipe(
            Effect.catchCause((cause) =>
              promise(() => store.updateTurn(turn._id, { comparisonState: "failed" })).pipe(
                Effect.andThen(
                  Effect.logWarning("Arena interrupted comparison failed", {
                    turnID: turn._id,
                    cause,
                  }),
                ),
              ),
            ),
            unlimitGit,
            Effect.forkIn(scope),
          )
        } else if (stoppedTurn || !a || !b) {
          yield* promise(() => store.updateTurn(turn._id, { comparisonState: interruptedComparisonState(turn) }))
        }
      })
      const recover = Effect.forEach(runs, recoverRun, { concurrency: 2, discard: true }).pipe(Effect.andThen(settle))
      if (!unfinished) return yield* recover
      // Startup and the watchdog must release their gates before Git waits on the worktree.
      yield* recoverSavesInBackground(turn, recover)
    }, limitGit)

    /**
     * A pending pair was being prepared or refreshed when the previous process stopped, and
     * nothing will finish it: its record goes, so the send builds its pair as with none and the
     * chat's first pair is prepared again when the chat is opened. Left, it would keep the first
     * pair from ever being prepared and the checkout from being evicted. Worktrees it had reached
     * stay in the pool, free for the next warm-up to adopt and sync. Cleared for a chat whose
     * checkout is missing too, since nothing else would clear it once the checkout is back.
     * A finished turn's record still pending goes too: nothing finishes it now, and release and
     * eviction wait while any record of the chat is pending (`warmRecordsOf`). A turn that has not
     * finished keeps its record, since recovery may still settle that turn. Such a record can be
     * the refresh a send claimed, whose worktrees and forked sessions became that turn's runs, so
     * only the forked sessions no run took over go (`unusedWarmSlots`). The chat's seal describes
     * the next pair, so clearing an earlier record keeps it.
     */
    const clearInterruptedWarmPair = Effect.fnUntraced(function* (store: Store, chat: ChatDocument) {
      let runs: readonly RunDocument[] | undefined
      for (const turn of yield* promise(() => store.turnsForChat(chat._id))) {
        const stale = turn.warmPreparation
        if (!isFinalState(turn.state) || stale?.state !== "pending" || stale.generation === chat.turnCount) continue
        runs ??= yield* promise(() => store.runsForChat(chat._id))
        yield* writeWarmRecordNow(store, { kind: "turn", turn }, undefined)
        yield* disposeWarmSessions(unusedWarmSlots([stale], runs).map((slot) => slot.forkedSessionID))
        yield* Effect.logInfo("Arena cleared a finished turn's warm record still pending", {
          chatID: chat._id,
          turnID: turn._id,
          generation: stale.generation,
        })
      }
      const found = yield* warmRecordFor(store, chat)
      if (found?.preparation.state !== "pending") return false
      yield* writeWarmRecord(store, found.owner, undefined)
      yield* disposeWarmSessions(Object.values(found.preparation.worktrees).map((slot) => slot?.forkedSessionID))
      yield* Effect.logInfo("Arena warm pair was interrupted by the daemon stopping", {
        chatID: chat._id,
        generation: found.preparation.generation,
      })
      return true
    })

    /**
     * The next pair as the previous process left it. A ready pair was not watched while the
     * daemon was down, so it is kept untrusted: the next send trusts it again only when its seal
     * still holds (`restoreSealedPair`), and otherwise brings it to its base where it stands (a
     * fresh host and the same sync as warm-up), which is exact whatever happened meanwhile. Only a
     * pair that is structurally gone is removed.
     */
    const reconcileWarmPair = Effect.fn("Arena.reconcileWarmPair")(function* (store: Store, chat: ChatDocument) {
      if (yield* clearInterruptedWarmPair(store, chat)) return
      if (chat.warmGeneration !== chat.turnCount) return
      const found = yield* warmRecordFor(store, chat)
      const preparation = found?.preparation.state === "ready" ? found.preparation : undefined
      const a = preparation?.worktrees.a
      const b = preparation?.worktrees.b
      if (!found || !preparation || !a || !b) return
      distrustWarmPair(store, chat._id, chat.turnCount)
      const reconciled = yield* Effect.exit(
        Effect.gen(function* () {
          if (a.directory === b.directory || a.copyManifestID !== b.copyManifestID) {
            return yield* Effect.fail(new Error("Persisted warm pair identity does not match"))
          }
          const manifest = yield* copyManifestByID(
            store,
            a.copyManifestID,
            found.owner.kind === "turn" ? found.owner.turn._id : undefined,
          )
          if (manifest.canonicalRoot !== chat.repository.root) {
            return yield* Effect.fail(new Error("Persisted warm pair belongs to a different trunk worktree"))
          }
          for (const slot of [a, b]) {
            const link = yield* Effect.promise(() => lstat(join(slot.directory, ".git")).catch(() => undefined))
            if (!link?.isFile()) {
              return yield* Effect.fail(new Error(`Warm side ${slot.side.toUpperCase()} is no longer a worktree`))
            }
          }
        }),
      )
      if (Exit.isSuccess(reconciled)) {
        yield* Effect.logInfo("Arena warm pair was not observed while the daemon was down", {
          chatID: chat._id,
          generation: chat.turnCount,
        })
        return
      }
      yield* withRepositoryMutation(
        chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
        Effect.forEach([a, b], (slot) => retireSlot(chat, slot.directory).pipe(Effect.ignore), {
          concurrency: 1,
          discard: true,
        }),
      )
      yield* Effect.logWarning("Arena warm pair failed", {
        chatID: chat._id,
        generation: chat.turnCount,
        cause: reconciled.cause,
      })
      yield* writeWarmRecord(store, found.owner, {
        ...preparation,
        state: "failed",
        error: causeMessage(reconciled.cause),
      })
      yield* disposeWarmSessions([a.forkedSessionID, b.forkedSessionID])
    })

    const reconcileComparisons = Effect.fn("Arena.reconcileComparisons")(function* (store: Store) {
      if (reconciledComparisonStores.has(store)) return
      const turns = (yield* promise(() => store.turns.find({}).toArray())).filter(
        (turn) => turn.comparisonState === "pending" || turn.comparisonState === "running",
      )
      yield* Effect.forEach(
        turns,
        (turn) =>
          Effect.gen(function* () {
            const comparison = yield* promise(() => store.comparisons.findOne({ turnID: turn._id }))
            const comparisonState = interruptedComparisonState(turn, comparison ?? undefined)
            if (comparison?.state === "complete" || comparison?.state === "failed") {
              yield* promise(() =>
                store.updateTurn(turn._id, {
                  comparisonState,
                  comparisonID: comparison._id,
                }),
              )
              return
            }
            if (comparison) {
              yield* promise(() =>
                store.updateComparison(comparison._id, {
                  state: "failed",
                  error: "Arena utility comparison was interrupted by a process restart",
                }),
              )
            }
            yield* promise(() =>
              store.updateTurn(turn._id, {
                comparisonState,
                ...(comparison ? { comparisonID: comparison._id } : {}),
              }),
            )
          }),
        { concurrency: 1, discard: true },
      )
      reconciledComparisonStores.add(store)
    })

    /**
     * Rebuild analytics rows that are missing or were computed against an older
     * definition. The write that produces them at vote time is a forked fiber, and a
     * fiber killed when the scope closes is interrupted rather than failed, so it
     * leaves no error behind — a daemon restart between the vote and the write loses
     * the row silently and nothing ever retries. Everything the row is derived from
     * is durable, so the repair is to recompute rather than to make the write
     * synchronous and let analytics delay a vote.
     *
     * Bounded per startup: this is catch-up work, not a migration that has to finish
     * before the daemon is useful, and the query is a no-op once it has.
     */
    const reconcileBattleMetrics = Effect.fn("Arena.reconcileBattleMetrics")(function* (store: Store) {
      const stale = yield* promise(() => store.staleBattleMetrics(battleMetricsSchemaVersion, 200))
      if (stale.length === 0) return
      yield* Effect.logInfo("Arena rebuilding battle metrics", { turns: stale.length })
      let rebuilt = 0
      yield* Effect.forEach(
        stale,
        (turn) =>
          recordBattleMetrics(store, turn._id).pipe(
            Effect.andThen(Effect.sync(() => void (rebuilt += 1))),
            // One unreadable turn must not stop the rest of the catch-up.
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not rebuild battle metrics", { turnID: turn._id, cause }),
            ),
          ),
        { concurrency: 1, discard: true },
      )
      yield* Effect.logInfo("Arena rebuilt battle metrics", { rebuilt, of: stale.length })
    })

    /** The part of startup recovery that is not one chat's. It returns every chat. */
    const beginRecovery = Effect.fn("Arena.beginRecovery")(function* (store: Store) {
      // First, so a shell the last engine left running cannot write into a worktree this recovery
      // commits, and no Resume can start while it still runs.
      const stopped = yield* stopOrphanShellsOnce
      yield* recordStoppedShells(store, stopped.stopped, stopped.stoppedAt, (sessionID) =>
        sessions.get(SessionID.make(sessionID)).pipe(Effect.map((session) => session.parentID)),
      )
      yield* reconcileComparisons(store)
      const chats = yield* promise(() => store.chats.find({}).toArray())
      // A restart can follow a crash that left one of Arena's refs empty or naming a lost object, and
      // git then fails every fetch into that repository. Repaired first, since recovering an
      // interrupted turn below imports its results.
      const repositories = new Map(
        chats.map((chat) => [chat.canonicalCheckout?.commonGitDir ?? chat.repository.root, chat.repository.root]),
      )
      yield* Effect.forEach(
        repositories.values(),
        (root) =>
          withGit(removeBrokenPrivateRefs(root)).pipe(
            gitDeadline("checking repository refs after restart"),
            Effect.tap((removed) =>
              removed.length > 0
                ? Effect.logWarning("Arena removed refs a crash left broken", { root, refs: removed.join(", ") })
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Arena could not check a repository's refs", { root, cause }),
            ),
          ),
        { discard: true },
      )
      return chats
    })

    // On older turns the pending branch is the destination. For an apply without a switch
    // that is also the source. Never take the source from the checkout at Retry time.
    const restoreInterruptedApply = Effect.fn("Arena.restoreInterruptedApply")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
      winner: RunDocument | undefined,
    ) {
      const branch = winner?.branchChanged ? chat.arenaBranch : turn.gitApplication?.branch
      const partial: PartialApply = turn.applyCheckout ?? {
        ...(branch ? { expectedBranch: branch } : { expectedDetached: true }),
        ...(winner?.branchChanged && winner.finalBranch ? { targetBranch: winner.finalBranch } : {}),
      }
      const refused = yield* withRepositoryMutation(
        chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
        withGit(
          recoverFailedPromotion({
            canonical: chat.repository.root,
            safetyRef: `${refRoot(turn)}/public-safety`,
            ...partial,
          }),
        ),
      ).pipe(
        Effect.asVoid,
        Effect.catch((cause) => (cause instanceof PublicEditsAtRiskError ? Effect.succeed(cause) : Effect.fail(cause))),
        Effect.mapError(error),
      )
      if (!refused) return true
      yield* promise(() =>
        store.updateTurn(turn._id, {
          gitApplication: { ...turn.gitApplication, state: "manual", reason: refused.message, partial },
        }),
      )
      yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
      return false
    })

    // With `only`, that chat's part alone, so nothing else of the pass reruns while the app is in use.
    recoverInterrupted = Effect.fn("Arena.recoverInterrupted")(function* (store: Store, only?: ChatDocument) {
      const chats = only ? [only] : yield* beginRecovery(store)
      const pending: TurnDocument[] = []
      yield* Effect.forEach(
        chats,
        (chat) =>
          Effect.gen(function* () {
            // An earlier pass that failed after this chat left its apply running. It owns the
            // chat until it ends, cleanup included: a second recovery would reset the checkout under
            // it, apply again, or clear the warm pair it is preparing.
            if (backgroundApplies.has(chat._id)) return
            // An archive the previous process did not finish leaves worktrees or trash in the pool.
            // In the background: nothing waits on an archived chat, and recovery gates every call.
            if (chat.status === "archived") {
              yield* retireSlotPool(store, chat).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Arena could not clear an archived chat's worktrees", { chatID: chat._id, cause }),
                ),
                Effect.forkIn(scope),
              )
              return
            }
            const currentChat =
              (chat.status === "ready" || chat.status === "blocked") && !chat.checkoutEvicted
                ? yield* reconcileCanonicalAvailability(store, chat)
                : chat
            if (currentChat.status === "blocked") {
              yield* clearInterruptedWarmPair(store, currentChat)
              return
            }
            if (currentChat.status === "ready") {
              if (currentChat.activeTurnID) return
              const turns = yield* promise(() => store.turnsForChat(currentChat._id))
              yield* reconcileWarmPair(store, currentChat)
              // Trees a previous process moved aside and did not finish deleting.
              yield* sweepSlotTrash(currentChat)
              // Worktrees a failed cleanup left behind (a Git timeout, a service that would not
              // stop) go here too, so they do not wait for the developer's next send. If Git is
              // still hung at startup, keep retrying in the background until it recovers.
              yield* kickFailedCleanupRetry(store, currentChat, "")
              const stranded = turns.at(-1)
              if (
                stranded?.state !== "cleanup_pending" ||
                stranded.cleanup?.state !== "complete" ||
                stranded.resultingCanonicalSHA !== currentChat.currentCanonicalSHA ||
                !stranded.canonicalUserMessageID
              )
                return
              yield* ensureArchives(store, stranded)
              const messages = yield* sessions
                .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
                .pipe(Effect.mapError(error))
              yield* recordCanonicalTranscript(store, currentChat._id, messages, false)
              yield* promise(() => store.transitionTurn(stranded._id, "complete"))
              return
            }
            if (currentChat.status !== "battle_active") return
            if (!currentChat.activeTurnID) {
              yield* promise(() =>
                store.updateChat(
                  { _id: currentChat._id, status: "battle_active", activeTurnID: { $exists: false } },
                  { $set: { status: "failed", updatedAt: new Date() } },
                ),
              )
              return
            }
            const turn = yield* promise(() => store.turn(currentChat.activeTurnID!))
            if (!turn) {
              yield* promise(() =>
                store.updateChat(
                  {
                    _id: currentChat._id,
                    status: "battle_active",
                    activeTurnID: currentChat.activeTurnID,
                  },
                  { $set: { status: "failed", updatedAt: new Date() } },
                ),
              )
              return
            }

            if (needsDiscardCleanup(turn)) {
              yield* finishDiscard(store, turn, currentChat).pipe(
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    const latest = yield* promise(() => store.turn(turn._id))
                    if (!latest || !needsDiscardCleanup(latest)) return yield* Effect.fail(cause)
                    return yield* Effect.logWarning("Arena discard cleanup failed", { turnID: turn._id, cause })
                  }),
                ),
              )
              return
            }

            // The previous process stopped while ending a battle that never started. Recovery would
            // park it for Keep or Discard, which names the pair; it ends as it would have.
            if (turn.state === "creation_failed") {
              gitCorruption.remember(objectStoreKey(currentChat), turn.failureReason)
              yield* abortUnresolved(
                store,
                turn,
                "creation_failed",
                currentChat,
                setupFailureReason(turn.failureReason),
              )
              return
            }
            if (yield* endBattleNeverSetUp(store, turn, currentChat)) return
            if (
              turn.state === "creating" ||
              turn.state === "worktrees_ready" ||
              turn.state === "running" ||
              turn.state === "early_selected" ||
              turn.state === "finalizing" ||
              turn.state === "stopping" ||
              turn.state === "finalization_failed" ||
              turn.state === "interrupted_recovery"
            ) {
              yield* recoverExecutingTurn(store, turn, chat.repository.root)
              if (isStoppingBattle(turn) && recoveringSaves.has(turn._id)) yield* startStopWatchdog(store, turn._id)
              return
            }

            if (turn.state === "awaiting_stop_resolution") {
              // A Keep is recorded before the turn leaves this state, and Keep refuses a turn that
              // already holds a resolution, so a restart in between is finished here.
              // In the background, like the apply below: recovery gates every call.
              if (turn.resolution?.kind === "stopped" && turn.appliedSide) {
                yield* applyInBackground(store, turn, promote(store, turn, turn.appliedSide).pipe(unlimitGit))
                return
              }
              if (turn.transitionTimestamps.stopping) {
                const runs = yield* promise(() => store.runsForTurn(turn._id))
                if (runs.some((run) => !run.finalizedAt)) {
                  yield* recoverExecutingTurn(store, turn, chat.repository.root)
                  return
                }
              }
              yield* reopenParkedInterruptedTurn(store, turn)
              return
            }

            if (turn.state === "application_failed" && turn.gitApplication?.state === "conflicted") {
              yield* ensureArchives(store, turn)
              if (!turn.resolution || turn.resolution.kind === "aborted" || !turn.appliedSide) return
              const claimed = yield* promise(() => store.claimTransition(turn._id, "application_failed", "applying"))
              if (claimed.claimed) {
                yield* applyInBackground(store, turn, promote(store, claimed.turn, turn.appliedSide).pipe(unlimitGit))
              }
              return
            }

            if (turn.state === "applying") {
              if (turn.applyBaseChoice === "discard_winner") {
                yield* discardWinner(store, turn)
                return
              }
              const runs = yield* ensureArchives(store, turn)
              if (!turn.resolution || turn.resolution.kind === "aborted" || !turn.appliedSide) {
                yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
                return
              }
              const winner = runs.find((run) => run.side === turn.appliedSide)
              if (turn.gitApplication?.state === "applied" && turn.resultingCanonicalSHA) {
                yield* promise(() => store.transitionTurn(turn._id, "canonicalizing"))
                yield* promise(() => store.transitionTurn(turn._id, "canonicalization_failed"))
                const retry = yield* promise(() => store.turn(turn._id))
                if (!retry) return yield* Effect.fail(new Error(`Arena turn not found: ${turn._id}`))
                // Claimed first, as a Retry claims it: the chat answers while this runs, and a turn left
                // `canonicalization_failed` would offer a Retry that starts a second one.
                const claimed = yield* promise(() =>
                  store.claimTransition(turn._id, "canonicalization_failed", "canonicalizing"),
                )
                if (claimed.claimed) {
                  yield* applyInBackground(store, turn, promote(store, retry, turn.appliedSide).pipe(unlimitGit))
                }
                return
              }
              if (
                turn.gitApplication?.state === "conflicted" ||
                turn.gitApplication?.state === "manual" ||
                turn.gitApplication?.state === "blocked" ||
                turn.gitApplication?.state === "failed"
              ) {
                yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
                return
              }
              if (!(yield* restoreInterruptedApply(store, chat, turn, winner))) return
              const failed = yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
              const claimed = yield* promise(() => store.claimTransition(turn._id, "application_failed", "applying"))
              // In the background, as after a vote: recovery gates every call, so applying here left
              // the reopened chat with nothing of its battle until the apply finished. Recovery's Git
              // limit ends with recovery, so the apply has none, as after a vote.
              if (claimed.claimed) {
                yield* applyInBackground(store, turn, promote(store, failed, turn.appliedSide).pipe(unlimitGit))
              }
              return
            }

            if (turn.state === "canonicalizing") {
              yield* ensureArchives(store, turn)
              yield* promise(() => store.transitionTurn(turn._id, "canonicalization_failed"))
              return
            }

            if (turn.state === "cleanup_pending") {
              if (!turn.resultingCanonicalSHA || !turn.canonicalUserMessageID) return
              const runs = yield* ensureArchives(store, turn)
              const winner = runs.find((run) => run.side === turn.appliedSide)
              if (!winner) return yield* Effect.fail(new Error("Arena recovery could not find the selected run"))
              const finish = (found: typeof runs, selected: NonNullable<typeof winner>) =>
                Effect.gen(function* () {
                  // Work a quit cut off is not new work in the chat, so its tries leave the chat's time
                  // alone. A chat whose cleanup keeps failing would otherwise sort as the latest one at
                  // every try and every restart, and take the re-warm from the chat last worked in.
                  // Completing the turn still marks the chat as changed.
                  const loser = yield* retainWinnerAndStopLoser(store, chat, turn, selected, found, false)
                  const messages = yield* sessions
                    .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
                    .pipe(Effect.mapError(error))
                  yield* recordCanonicalTranscript(store, chat._id, messages, false)
                  const canonical = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
                  yield* promise(() => store.transitionTurn(turn._id, "complete"))
                  yield* promise(() =>
                    store.completeTurn({
                      chatID: chat._id,
                      turnID: turn._id,
                      canonicalSHA: canonical.head,
                      canonicalSessionID: chat.canonicalSessionID,
                      ...(canonical.branch ? { branch: canonical.branch } : {}),
                      detached: canonical.detached,
                      indexTree: canonical.indexTree,
                      trunkConflicts: canonical.conflicts,
                      completedAt: new Date(),
                    }),
                  )
                  return loser
                })
              // The rest stops the loser, reads Git and prepares the next warm pair. In the background,
              // as after a vote: recovery gates every call.
              yield* applyInBackground(
                store,
                turn,
                Effect.gen(function* () {
                  // Until the turn completes, a cleanup that fails (the project folder moved away while
                  // it ran) is tried again, as a failed worktree removal is. The turn has no failed state
                  // to offer a Retry from, so it waited for a restart even once the folder was back.
                  let delay = failedCleanupRetryMs()
                  let attempt = finish(runs, winner)
                  while (true) {
                    const finished = yield* Effect.exit(attempt)
                    if (Exit.isSuccess(finished)) {
                      if (finished.value) yield* removeLoserWorktree(store, chat, turn, finished.value)
                      const refreshedTurn = yield* promise(() => store.turn(turn._id))
                      if (refreshedTurn) yield* prepareWarmPairAfterCompletion(store, chat, refreshedTurn)
                      return
                    }
                    // Stopped with the engine, as the failed worktree removals are.
                    if (Cause.hasInterruptsOnly(finished.cause)) return
                    yield* Effect.logWarning("Arena will try a failed cleanup again", {
                      turnID: turn._id,
                      cause: finished.cause,
                    })
                    // Archive takes the turn while it waits here (`archiveChat`).
                    failedCleanups.add(chat._id)
                    yield* Effect.sleep(Duration.millis(delay))
                    // The next try waits for an archive that took the turn: one that succeeds ends the tries
                    // below, one that fails leaves the turn to them.
                    while (archiving.has(chat._id)) yield* Effect.sleep(Duration.millis(25))
                    // In the same step as archive's check, so a try never starts under an archive.
                    failedCleanups.delete(chat._id)
                    delay = Math.min(Math.max(failedCleanupRetryMs(), FAILED_CLEANUP_RETRY_MAX_MS), delay * 2)
                    const current = yield* promise(() => store.turn(turn._id))
                    const currentChat = yield* promise(() => store.chat(chat._id))
                    if (
                      current?.state !== "cleanup_pending" ||
                      !currentChat ||
                      currentChat.status === "archived" ||
                      currentChat.activeTurnID !== turn._id
                    )
                      return
                    const found = yield* promise(() => store.runsForTurn(turn._id))
                    const selected = found.find((run) => run.side === turn.appliedSide)
                    if (!selected)
                      return yield* Effect.fail(new Error("Arena recovery could not find the selected run"))
                    attempt = finish(found, selected)
                  }
                }).pipe(unlimitGit),
              )
              return
            }

            if (turn.state === "discarding") {
              yield* cleanup(store, turn, chat.repository.root)
              const messages = yield* sessions
                .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
                .pipe(Effect.mapError(error))
              yield* recordCanonicalTranscript(store, chat._id, messages)
              yield* releaseDiscardedTurn(store, turn, chat)
              return
            }

            if (turn.state === "discarded") {
              yield* releaseDiscardedTurn(store, turn, chat)
              return
            }
            if (turn.state === "complete") {
              if (turn.canonicalUserMessageID) {
                const messages = yield* sessions
                  .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
                  .pipe(Effect.mapError(error))
                yield* recordCanonicalTranscript(store, chat._id, messages)
              }
              const canonical = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
              yield* promise(() =>
                store.completeTurn({
                  chatID: chat._id,
                  turnID: turn._id,
                  canonicalSHA: canonical.head,
                  canonicalSessionID: chat.canonicalSessionID,
                  ...(canonical.branch ? { branch: canonical.branch } : {}),
                  detached: canonical.detached,
                  indexTree: canonical.indexTree,
                  trunkConflicts: canonical.conflicts,
                  completedAt: new Date(),
                }),
              )
            }
          }).pipe(
            Effect.tap(() => reconcileRewoundTurns(store, chat._id)),
            // Gate a surviving ballot inside its chat's recovery. A failed read or write must
            // leave only this chat unavailable, and a later retry must install the same gate.
            Effect.tap(() =>
              Effect.gen(function* () {
                if (chat.status !== "battle_active" || !chat.activeTurnID || backgroundApplies.has(chat._id)) return
                const turn = yield* promise(() => store.turn(chat.activeTurnID!))
                // Another account's ballot waits for that account: checking it would draw a pair under this one.
                if (
                  !turn ||
                  turn.resolution ||
                  (turn.state !== "awaiting_vote" && turn.state !== "awaiting_stop_resolution") ||
                  startedByOtherAccount(turn)
                )
                  return
                if (!turn.pendingChoice) yield* promise(() => store.updateTurn(turn._id, { pendingChoice: { verify: true } }))
                pending.push(turn)
              }),
            ),
            Effect.tap(() => Effect.sync(() => unrecovered.delete(chat._id))),
            Effect.catchCause((cause) =>
              Effect.logError("Arena startup recovery failed", {
                chatID: chat._id,
                detail: Cause.pretty(cause),
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    unrecovered.add(chat._id)
                    // The startup pass counts as a try, so a read right after it waits like any other.
                    recoveryTriedAt.set(chat._id, Date.now())
                  }),
                ),
              ),
            ),
          ),
        { concurrency: 1, discard: true },
      )
      if (pending.length) {
        const recovery = yield* Effect.forEach(
          pending,
          (turn) =>
            resumePendingChoice(store, turn._id, turn.chatID).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Arena could not verify a pending choice", { turnID: turn._id, cause }),
              ),
            ),
          { concurrency: 3, discard: true },
        ).pipe(unlimitGit, Effect.forkIn(scope))
        // A slow or offline control plane must not block unrelated chats.
        yield* Fiber.await(recovery).pipe(Effect.timeoutOption(Duration.seconds(1)))
      }
      if (only) return
      // In the background: recovery gates every call, and a failure only leaves the send to refresh.
      yield* rewarmLatestPair(store).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not re-warm the latest pair after a restart", { cause }),
        ),
        // After the re-warm, so the two do not share the disk while the app reads its chats.
        Effect.andThen(Effect.sleep(Duration.millis(RESTART_REWARM_DELAY_MS))),
        Effect.andThen(respareLatestRepository(store)),
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not rebuild the latest repository's spare pair", { cause }),
        ),
        // Recovery's Git limit ends with recovery; this is ordinary preparation.
        unlimitGit,
        Effect.forkIn(scope),
      )
      // Every chat's, including those released before this was cleaned up after each turn.
      yield* discardSnapshotRepositories(store)
      // Last: the chats above may have just resolved turns of their own. Catch-up only, so a failure
      // is logged rather than failing recovery, which every Arena call waits on.
      yield* reconcileBattleMetrics(store).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Arena could not reconcile battle metrics", { cause }),
        ),
      )
      if (idleUnloadStarted) return
      idleUnloadStarted = true
      // Wakes every second but passes at most once a minute, or once per threshold when it is shorter.
      let lastPass = 0
      yield* Effect.suspend(() => {
        if (Date.now() - lastPass < Math.min(60_000, idleUnloadMs())) return Effect.void
        lastPass = Date.now()
        return unloadIdleChats().pipe(
          Effect.catchCause((cause) => Effect.logWarning("Arena could not unload idle chats", { cause })),
          Effect.andThen(stopAllUnwatchedServers()),
          Effect.catchCause((cause) => Effect.logWarning("Arena could not stop unwatched servers", { cause })),
        )
      }).pipe(Effect.andThen(Effect.sleep("1 second")), Effect.forever, unlimitGit, Effect.forkIn(scope))
    })

    // Copies the winner's messages for this turn into the chat's canonical session. The canonical
    // session is created once and never relocated, so a contestant's conversation is grafted onto it
    // rather than replacing it. Paths are rewritten on the way in because the contestant worktree the
    // transcript refers to is removed moments later by cleanup.
    //
    // The id bookkeeping mirrors Session.fork: assistant parentID has to be remapped through idMap or
    // the copied thread loses its structure.
    const graft = Effect.fn("Arena.graft")(function* (
      store: Store,
      chat: ChatDocument,
      turn: TurnDocument,
      winner: RunDocument,
    ) {
      const boundary = winner.promptMessageID
      if (!boundary) return
      // Already copied. The drop below cannot tell the winner's transcript from anything written
      // after it, and a parked promotion is exactly when something is: the prompt asking an agent
      // to resolve the conflict, and the whole conversation that resolves it, all sorting after
      // the anchor. Retrying used to delete that along with the copy it was replacing, so the
      // work that cleared the conflict vanished from the chat the moment it succeeded.
      if (turn.canonicalGraftedAt) return
      const canonical = SessionID.make(chat.canonicalSessionID)

      // A graft interrupted partway leaves the prompt message recorded but the rest of the turn
      // missing. Retrying has to drop that remnant first, otherwise the retry appends a second copy
      // alongside the first. Safe only because the marker above sends a finished graft home: an
      // interrupted one is joined before the turn can park, so nobody else has written here yet.
      const anchor = turn.canonicalUserMessageID
      if (anchor) {
        const existing = yield* sessions.messages({ sessionID: canonical }).pipe(Effect.mapError(error))
        yield* Effect.forEach(
          existing.filter((message) => message.info.id >= anchor),
          (message) =>
            sessions.removeMessage({
              sessionID: canonical,
              messageID: MessageID.make(message.info.id),
            }),
          { discard: true },
        )
      }

      // The winner's subagents go under the chat's session too, so the chat can show their
      // transcripts once the run's own sessions are deleted with its worktree. A partial copy from
      // an interrupted graft goes first; its ids were recorded before anything was copied into it.
      yield* Effect.forEach(
        turn.canonicalSubagentSessionIDs ?? [],
        (id) => sessions.remove(SessionID.make(id)).pipe(Effect.ignore),
        { discard: true },
      )
      const winnerRoot = SessionID.make(winner.rootSessionID)
      const sessionMap = new Map<string, SessionID>([[winnerRoot, canonical]])
      const subagents = yield* descendants(winnerRoot)
      for (const id of subagents) {
        const info = yield* sessions.get(id).pipe(Effect.mapError(error))
        const parentID = info.parentID ? sessionMap.get(info.parentID) : undefined
        if (!parentID) continue
        const copy = yield* inDirectory(
          chat.repository.root,
          sessions.create({ parentID, title: info.title, ...(info.agent ? { agent: info.agent } : {}) }),
        )
        sessionMap.set(id, copy.id)
      }
      if (sessionMap.size > 1) {
        yield* promise(() =>
          store.updateTurn(turn._id, {
            canonicalSubagentSessionIDs: [...sessionMap.values()].filter((id) => id !== canonical),
          }),
        )
      }
      // A subagent's `task` call names its session; point it at the copy.
      const retargetSessions = <T>(value: T): T => {
        if (sessionMap.size === 1) return value
        const visit = (entry: unknown): unknown => {
          if (typeof entry === "string") {
            let next = entry
            for (const [from, to] of sessionMap) if (from !== winnerRoot) next = next.split(from).join(to)
            return next
          }
          if (Array.isArray(entry)) return entry.map(visit)
          if (!entry || typeof entry !== "object" || Object.getPrototypeOf(entry) !== Object.prototype) return entry
          return Object.fromEntries(Object.entries(entry).map(([key, item]) => [key, visit(item)]))
        }
        return visit(value) as T
      }

      // Copy the canonical V2 rows directly.  The Arena transcript projection is deliberately
      // lossy (for example it flattens tool content), so rebuilding a message from `messages`
      // here would drop provider replay state, images, compaction metadata, and tool output.
      const source = yield* sessions
        .canonicalMessages(SessionID.make(winner.rootSessionID))
        .pipe(Effect.mapError(error))
      const paths = {
        worktrees: yield* promise(() => store.worktreesForChat(chat._id)),
        canonical: chat.repository.root,
        temp: ArenaContestant.tmpParent(),
        home: homedir(),
      }
      const canonicalize = <T>(value: T, role?: string, options?: { readonly subagent?: boolean }) =>
        promise(() => canonicalizeTranscriptPaths(retargetSessions(value), paths, role, options))
      // A winner that recovered from a cut stream keeps its half answers and Core's notes as written,
      // in order, because the next turn's model must read what this one read. Do not join the pieces:
      // text rules lost content at 64-76% of cut points for a re-opened JSON, HTML or SQL block in an
      // offline simulation (docs/arena.md).
      // The copies get new IDs, so a compaction's `keepID` is carried to its copy; otherwise the next turn's
      // history keeps the summary but loses the verbatim tail, which is the whole compacted turn.
      const unanswered = winner.spendingEnded ? unansweredLimitedReply(source, turn._id, boundary) : undefined
      const messages = messagesToGraft(source, boundary)
      // The vote stands without them: only rewinding this turn's files would fail.
      const rewindTrees = yield* withGit(
        copyRewindTrees({ locations, worktree: winner.worktree, canonical: chat.repository.root, messages }),
      ).pipe(
        Effect.timeout(Duration.millis(gitTimeoutMs())),
        Effect.catchCause((cause) =>
          Effect.logWarning("Arena could not copy the trees a rewind restores from", { turnID: turn._id, cause }),
        ),
        Effect.forkChild,
      )
      const last = yield* copyKeepingReferences({
        sessions,
        sourceSessionID: winnerRoot,
        targetSessionID: canonical,
        source,
        messages: unanswered ? messages.filter((row) => !unanswered.omit.has(row.id)) : messages,
        boundary,
        transform: (native) =>
          Effect.gen(function* () {
            const copied = yield* canonicalize(
              expireCopiedReasoning(native),
              native.type === "assistant" ? "assistant" : native.type === "user" ? "user" : undefined,
            )
            // Rewriting a path moves the text after it, and the message's metadata says by position
            // where the typed words end and an attachment or a command's text starts.
            if (native.type !== "user" || copied.type !== "user") return copied
            const split = messagePieces(native.text, copied.metadata)
            if (!split) return copied
            return { ...copied, ...split.join(yield* Effect.forEach(split.pieces, (piece) => canonicalize(piece.text))) }
          }),
        // Persisted before the rest of the turn is copied so an interrupted graft is recoverable.
        onCopied: (message, cloned) =>
          String(message.id) === boundary
            ? promise(() => store.updateTurn(turn._id, { canonicalUserMessageID: cloned.id }))
            : Effect.void,
      })
      for (const id of subagents) {
        const copy = sessionMap.get(id)
        if (!copy) continue
        const messages = yield* sessions.canonicalMessages(id).pipe(Effect.mapError(error))
        yield* copyKeepingReferences({
          sessions,
          sourceSessionID: id,
          targetSessionID: copy,
          source: messages,
          messages: messages.filter((message) => message.type !== "system"),
          transform: (native) =>
            canonicalize(
              expireCopiedReasoning(native),
              native.type === "assistant" ? "assistant" : native.type === "user" ? "user" : undefined,
              { subagent: true },
            ),
        })
      }
      yield* Fiber.join(rewindTrees)
      yield* promise(() =>
        store.updateTurn(turn._id, {
          canonicalGraftedAt: new Date(),
          ...(unanswered ? { unansweredReplies: unanswered.replies } : {}),
          ...(last ? { canonicalLastMessageID: last } : {}),
        }),
      )
    })

    const transcriptFor = Effect.fn("Arena.transcriptFor")(function* (store: Store, run: RunDocument) {
      if (!run.transcriptArchiveID) return undefined
      const archive = yield* promise(() => store.sessionArchive(run._id))
      const artifactID = archive?.artifactIDs[0]
      if (!artifactID) return undefined
      const artifact = yield* promise(() => store.artifact(artifactID))
      if (!artifact) return undefined
      return yield* Effect.try({ try: () => ArenaTranscriptArtifact.decode(artifact), catch: error })
    })

    /**
     * Derive the analytics row for a resolved turn. Idempotent on
     * `${turnID}|${side}`, so a retried promote overwrites rather than
     * duplicates and a definition change can be replayed over history.
     */
    const recordBattleMetrics = Effect.fn("Arena.recordBattleMetrics")(function* (store: Store, turnID: string) {
      // A vote and a discard fork this, so waiting for a lagging queue holds neither.
      const drain = recorderDrains.get(turnID)
      if (drain) yield* Effect.promise(() => drain)
      const turn = yield* promise(() => store.turn(turnID))
      if (!turn) return
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return
      const runs = yield* promise(() => store.runsForTurn(turnID))
      const generations = yield* promise(() => store.generationsForRuns(runs.map((run) => run._id)))
      const reviewEvents = yield* promise(() => store.reviewEventsForTurn(turnID))
      const transcripts: Partial<Record<Side, unknown>> = {}
      for (const run of runs) {
        const transcript = yield* transcriptFor(store, run)
        if (transcript !== undefined) transcripts[run.side] = transcript
      }
      const row = ArenaMetrics.computeBattleMetrics({
        chat,
        turn,
        runs,
        generations,
        reviewEvents,
        transcripts,
        computedAt: new Date(),
      })
      yield* promise(() => store.saveBattleMetrics(row))
    })

    /**
     * Everything the vote will write, decided before anything is: the branch the trunk ends on
     * and what happens to it, every other ref the winner moved, and the developer's uncommitted
     * edits. What `decideRef` settles on its own is applied; everything else is a review item,
     * answered from `turn.reviewAnswers` when an answer matches the situation it describes now.
     * A plan with open items writes nothing -- the promotion parks on them.
     */
    const planWinner = Effect.fn("Arena.planWinner")(function* (
      chat: ChatDocument,
      turn: TurnDocument,
      winner: RunDocument,
      source: { readonly branch?: string; readonly detached?: boolean },
    ) {
      const root = chat.repository.root
      const answers = turn.reviewAnswers
      const operation = yield* withGit(repositoryOperation(root)).pipe(Effect.mapError(error))
      if (operation) {
        const items: ReviewItem[] = [{ kind: "busy", key: "@busy", fingerprint: operation, operation }]
        return {
          kind: "review" as const,
          items,
          planned: [] as PlannedRef[],
          switchTo: undefined as string | undefined,
        }
      }
      const frozenHead = turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA
      const permanentRef = winner.permanentRef ?? `${refRoot(turn)}/${winner.side}`
      const refChangesPrefix = winner.refChangesPrefix ?? `${permanentRef}-refs`
      const canonical = yield* withGit(inspectCanonical(root, { newFiles: false })).pipe(Effect.mapError(error))
      // A run finalized before the real HEAD was imported may have no commit to move a branch to.
      // Its files alone are measured against the chat branch, which loses what the winner moved
      // between branches, so a switch without the commit stops for the developer instead.
      const rawHead =
        winner.rawHead && (yield* withGit(containsCommit({ repository: root, commit: winner.rawHead })))
          ? winner.rawHead
          : undefined
      if (winner.branchChanged && winner.rawHead && !rawHead) {
        return yield* Effect.fail(
          new OperationError(
            "winner_head_missing",
            `This result was recorded by an older version of Arena without the winner's commits, so it cannot be moved to ${winner.finalBranch ?? "a new branch"}. Discard it, or apply its files by hand from ${refRoot(turn)}/selected.`,
          ),
        )
      }
      // The developer moved the trunk to another branch while the battle ran. The winner was built
      // on the branch the battle started on, so its files measured against this one carry that
      // branch's own history along. Ask first: replay only the battle's commits onto the branch
      // the trunk is on now, or switch back to the branch the battle ran on and apply there.
      // A branch renamed or deleted since is asked about too, without the way back: switching
      // back would make it again at the winner's commit and leave the developer's own work behind.
      const ranOn =
        !winner.branchChanged &&
        winner.branchAtRun !== undefined &&
        !source.detached &&
        canonical.branch !== undefined &&
        canonical.branch !== winner.branchAtRun
          ? winner.branchAtRun
          : undefined
      const ranOnTarget = ranOn
        ? yield* withGit(inspectBranchTarget({ canonical: root, branch: ranOn })).pipe(Effect.mapError(error))
        : undefined
      const ranOnGone = ranOnTarget !== undefined && !(ranOnTarget.valid && ranOnTarget.tip)
      const switchedFrom = ranOn && (ranOnGone || canonical.head !== frozenHead) ? ranOn : undefined
      const winnerCommits = rawHead !== undefined && rawHead !== frozenHead ? rawHead : undefined
      let moveHere = false
      let switchBack: string | undefined
      let switchClash: readonly string[] = []
      if (switchedFrom && canonical.branch) {
        switchClash = winnerCommits
          ? yield* withGit(
              replayConflicts({ canonical: root, base: frozenHead, tip: winnerCommits, onto: canonical.head }),
            ).pipe(Effect.mapError(error))
          : []
        const fingerprint = `${switchedFrom}:${canonical.branch}:${canonical.head}${ranOnGone ? ":gone" : ""}`
        const answer = answerFor(answers, { key: "@switched", fingerprint })
        if (answer?.choice === "move") moveHere = true
        else if (answer?.choice === "stay" && !ranOnGone) switchBack = switchedFrom
        else {
          const items: ReviewItem[] = [
            {
              kind: "switched",
              key: "@switched",
              fingerprint,
              from: switchedFrom,
              to: canonical.branch,
              ...(switchClash.length > 0 ? { clash: [...switchClash] } : {}),
              ...(winnerCommits ? { agentRef: permanentRef, start: frozenHead } : {}),
              ...(ranOnGone ? { gone: true } : {}),
              choices: ranOnGone ? ["move"] : ["move", "stay"],
            },
          ]
          return {
            kind: "review" as const,
            items,
            planned: [] as PlannedRef[],
            switchTo: undefined as string | undefined,
          }
        }
      }
      const items: ReviewItem[] = []
      const planned: PlannedRef[] = []
      let targetBranch = winner.branchChanged ? winner.finalBranch : switchBack
      let checkoutAction: { action: BranchAction; start?: string; agent: string } | undefined
      let checkoutMove: CheckoutMove | undefined
      let takeTargetFrom: string[] | undefined
      let checkoutOpen = false
      // While the checkout's own branch waits for an answer, the files are measured as if the
      // developer keeps theirs, so the one callout can list them with everything else.
      let assumedCheckout: { action: BranchAction; agent: string } | undefined
      let targetOpen = false

      // A winner that left its branch for a detached HEAD with new commits: those commits are on
      // no branch, so Arena puts them on a new one under the first free `arena/turn-N` name.
      if (winner.branchChanged && !winner.finalBranch && rawHead && rawHead !== frozenHead) {
        for (let attempt = 1; !targetBranch; attempt++) {
          const name = `arena/turn-${turn.turnIndex + 1}${attempt > 1 ? `-${attempt}` : ""}`
          const target = yield* withGit(inspectBranchTarget({ canonical: root, branch: name })).pipe(
            Effect.mapError(error),
          )
          if (target.valid && !target.tip) targetBranch = name
        }
        checkoutAction = { action: "agent", agent: rawHead }
        checkoutMove = { ref: `refs/heads/${targetBranch}` }
      }

      // The trunk cannot switch to a branch another worktree has checked out without taking it.
      if (targetBranch && !checkoutOpen) {
        const target = yield* withGit(inspectBranchTarget({ canonical: root, branch: targetBranch })).pipe(
          Effect.mapError(error),
        )
        if (target.valid && target.checkedOutAt) {
          const fingerprint = `${targetBranch}:${target.checkedOutAt}`
          const answer = answerFor(answers, { key: "@occupied", fingerprint })
          if (answer?.choice === "take") takeTargetFrom = [target.checkedOutAt]
          else if (answer?.choice === "stay") targetBranch = undefined
          else {
            checkoutOpen = true
            targetOpen = true
            items.push({
              kind: "occupied",
              key: "@occupied",
              fingerprint,
              branch: targetBranch,
              path: target.checkedOutAt,
              proposal: "take",
              choices: ["take", "stay"],
            })
          }
        }
      }

      const checkoutBranch = targetBranch ?? (source.detached ? undefined : canonical.branch)
      const observed = yield* withGit(
        observeWinnerRefs({
          canonical: root,
          changes: winner.refChanges ?? [],
          sourceRefPrefix: refChangesPrefix,
          ...(checkoutBranch ? { checkoutBranch } : {}),
        }),
      ).pipe(Effect.mapError(error))
      const writes: RefWrite[] = []
      const skipped = [...observed.skipped]
      let checkoutObserved = false
      for (const ref of observed.refs) {
        // Moving the work here leaves the branch the battle ran on as the developer has it; the
        // battle refs keep the agent's version of it.
        if (moveHere && ref.ref === `refs/heads/${switchedFrom}`) {
          skipped.push({
            ref: ref.ref,
            action: "skipped",
            reason: ranOnGone
              ? `${refLabel(ref.ref)} no longer exists, so the winner's work went to ${canonical.branch}.`
              : `${refLabel(ref.ref)} was left as it was; the winner's work went to ${canonical.branch}.`,
          })
          continue
        }
        const decision = decideRef(ref)
        const answer = answerFor(answers, { key: ref.ref, fingerprint: ref.fingerprint })
        const action = resolveRef(decision, answer?.choice as BranchAction | undefined)
        if (ref.checkout) checkoutObserved = true
        if (decision.kind === "ask" && action === undefined) {
          if (ref.checkout) {
            checkoutOpen = true
            if (ref.yours) assumedCheckout = { action: "yours", agent: ref.agent ?? ref.yours }
          }
          items.push({
            kind: "ref",
            key: ref.ref,
            fingerprint: ref.fingerprint,
            namespace: ref.namespace,
            agentMove: ref.agentMove,
            yourMove: ref.yourMove,
            proposal: decision.proposal,
            choices: decision.choices,
            checkout: ref.checkout,
            ...(ref.checkedOutAt ? { checkedOutAt: ref.checkedOutAt } : {}),
            // The files the replay Arena could not make would conflict on, for the callout to list.
            ...(ref.clash.agent_on_yours || ref.clash.yours_on_agent
              ? { clash: ref.clash.agent_on_yours ?? ref.clash.yours_on_agent ?? [] }
              : {}),
            ...(ref.agent ? { agentRef: `${refChangesPrefix}/${ref.ref.slice("refs/".length)}` } : {}),
            ...(ref.lost !== undefined ? { lost: ref.lost } : {}),
            ...(ref.lostSubjects?.length ? { lostSubjects: ref.lostSubjects } : {}),
            ...(ref.rewound ? { rewound: true } : {}),
            ...(ref.agentSubject ? { agentSubject: ref.agentSubject } : {}),
          })
          continue
        }
        if (decision.kind === "skip") {
          skipped.push({
            ref: ref.ref,
            action: "skipped",
            reason: `${refLabel(ref.ref)} follows the server, so it was left for the next fetch.`,
          })
          continue
        }
        if (action === undefined || action === "yours") {
          if (ref.checkout && ref.yours) checkoutAction = { action: "yours", agent: ref.agent ?? ref.yours }
          // The agent's side is dropped from the developer's refs, never silently: the card says
          // so, and the battle refs keep the agent's version.
          if (decision.kind !== "none") {
            skipped.push({
              ref: ref.ref,
              action: "skipped",
              reason: keptReason(ref, `${refChangesPrefix}/${ref.ref.slice("refs/".length)}`),
            })
          }
          continue
        }
        if (decision.kind === "apply") planned.push({ ref: ref.ref, action })
        if (ref.checkout) {
          // The trunk's own branch is written with the checkout, never by the ref transaction.
          if (ref.agent) {
            checkoutAction = { action, ...(ref.start ? { start: ref.start } : {}), agent: ref.agent }
            checkoutMove = {
              ref: ref.ref,
              ...(ref.yours ? { before: ref.yours } : {}),
              ...(action === "agent_on_yours" || action === "yours_on_agent" ? { how: action } : {}),
            }
          }
          continue
        }
        if (action === "combine") continue
        writes.push({
          ref: ref.ref,
          action,
          ...(ref.start ? { start: ref.start } : {}),
          ...(ref.agent ? { agent: ref.agent } : {}),
          ...(ref.yours ? { yours: ref.yours } : {}),
          ...(ref.checkedOutAt ? { checkedOutAt: ref.checkedOutAt } : {}),
        })
      }

      // The trunk's branch did not move in the winner. A switch still lands on the branch as the
      // developer has it; a detached trunk nobody moved takes the winner's HEAD.
      if (!checkoutOpen && !checkoutAction && rawHead && !checkoutObserved) {
        if (targetBranch) {
          const target = yield* withGit(inspectBranchTarget({ canonical: root, branch: targetBranch })).pipe(
            Effect.mapError(error),
          )
          checkoutAction = { action: target.valid && target.tip ? "yours" : "agent", agent: rawHead }
          const before = target.valid ? target.tip : undefined
          checkoutMove = { ref: `refs/heads/${targetBranch}`, ...(before ? { before } : {}) }
        } else if (source.detached && canonical.detached && canonical.head === frozenHead && rawHead !== frozenHead) {
          checkoutAction = { action: "agent", start: frozenHead, agent: rawHead }
        }
      }

      // Moving the work here: the battle's own commits replay onto the trunk's branch when they
      // apply cleanly. Otherwise everything the winner changed lands as edits, with conflict markers
      // where it meets this branch; never the winner's whole copy of a file, which holds the other
      // branch's history too.
      // A branch renamed with no commit of its own is still at the battle start: it takes the
      // winner's commits as they are.
      if (moveHere && winnerCommits && switchClash.length === 0 && !checkoutOpen && !checkoutAction) {
        if (canonical.head === frozenHead) {
          checkoutAction = { action: "agent", start: frozenHead, agent: winnerCommits }
          checkoutMove = { ref: `refs/heads/${canonical.branch}`, before: canonical.head }
        } else {
          checkoutAction = { action: "agent_on_yours", start: frozenHead, agent: winnerCommits }
          checkoutMove = { ref: `refs/heads/${canonical.branch}`, before: canonical.head, how: "agent_on_yours" }
        }
      }

      // Measure the result against the developer's own files: their uncommitted edits, and their
      // new commits on the checkout's branch. Where the winner meets them, nothing is written
      // until the developer chooses. An open checkout question is measured as keeping theirs.
      let publicChoice: PublicChoice | undefined
      const measuredCheckout = checkoutOpen ? assumedCheckout : checkoutAction
      if (!targetOpen && (!checkoutOpen || assumedCheckout)) {
        const dry = yield* withGit(
          promoteWinnerState({
            canonical: root,
            ...(source.branch ? { expectedBranch: source.branch } : {}),
            ...(source.detached ? { expectedDetached: true } : {}),
            ...(targetBranch ? { targetBranch } : {}),
            frozenHead,
            baseWorkingTree: turn.baseSnapshot?.tree ?? turn.frozenBaseSHA,
            baseIndexTree: turn.baseSnapshot?.indexTree ?? turn.frozenBaseSHA,
            resultCommit: winner.finalCommit!,
            finalIndexTree: winner.finalIndexTree!,
            ...(measuredCheckout ? { checkoutAction: measuredCheckout } : {}),
            ...(takeTargetFrom ? { takeTargetFrom } : {}),
            ...(moveHere ? { baseMarkers: true } : {}),
            safetyRef: `${refRoot(turn)}/public-safety`,
            dryRun: true,
          }),
        ).pipe(Effect.mapError(error))
        // Markers the developer already chose for the checkout's branch are not asked about again.
        const combined = checkoutAction?.action === "combine" || moveHere
        const paths = [...new Set([...(combined ? dry.publicConflicts : dry.conflicts), ...dry.atRisk])].sort()
        if (paths.length > 0) {
          const fingerprint = yield* withGit(editsFingerprint(root, paths)).pipe(Effect.mapError(error))
          const answer = answerFor(answers, { key: "@edits", fingerprint })
          if (answer?.choice === "agent" || answer?.choice === "yours") publicChoice = { action: answer.choice, paths }
          else if (answer?.choice === "combine") {
            // Markers where a file can hold them; a file that cannot keeps the developer's copy.
            if (dry.atRisk.length > 0) publicChoice = { action: "yours", paths: [...dry.atRisk] }
          } else {
            items.push({
              kind: "edits",
              key: "@edits",
              fingerprint,
              paths,
              unmergeable: [...dry.atRisk].sort(),
              choices: ["combine", "agent", "yours"],
            })
          }
        }
      }

      if (items.length > 0) {
        return { kind: "review" as const, items, planned, ...(targetBranch ? { switchTo: targetBranch } : {}) }
      }
      return {
        kind: "apply" as const,
        ...(targetBranch ? { targetBranch } : {}),
        ...(checkoutAction ? { checkoutAction } : {}),
        ...(takeTargetFrom ? { takeTargetFrom } : {}),
        ...(checkoutMove ? { checkoutMove } : {}),
        ...(publicChoice ? { publicChoice } : {}),
        // The battle's changes moved to another branch: their markers show the battle start too.
        ...(moveHere ? { baseMarkers: true } : {}),
        writes,
        skipped,
      }
    })

    // Chats whose apply runs in the background in this process, from before the fork until it ends.
    const backgroundApplies = new Set<string>()
    /** Chats whose cleanup after a restart failed and waits to try again. */
    const failedCleanups = new Set<string>()
    /**
     * Runs a resolution's apply after the request has been answered. On a large checkout the plan
     * and the write take minutes, longer than a client waits for an answer, so the caller answers
     * with the turn already `applying` and the battle card follows the rest. A failure the apply
     * did not record itself still parks the turn, so it never stays in a working state.
     */
    const applyInBackground = (
      store: Store,
      { _id: turnID, chatID }: Pick<TurnDocument, "_id" | "chatID">,
      application: Effect.Effect<unknown, Error>,
    ) =>
      Effect.suspend(() => {
        backgroundApplies.add(chatID)
        return application.pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const current = yield* promise(() => store.turn(turnID))
              if (current?.state === "applying" || current?.state === "early_selected") {
                yield* promise(() =>
                  store.updateTurn(turnID, {
                    gitApplication: { state: "failed", reason: causeMessage(cause) },
                  }),
                )
                yield* promise(() => store.transitionTurn(turnID, "application_failed"))
              }
              if (current?.state === "canonicalizing") {
                yield* promise(() => store.transitionTurn(turnID, "canonicalization_failed"))
              }
              yield* Effect.logError("Arena background application failed", { turnID, cause })
            }),
          ),
          Effect.ensuring(Effect.sync(() => backgroundApplies.delete(chatID))),
          Effect.forkIn(scope),
        )
      })

    // The control plane has already decided. Recover a lost acknowledgement by reading the
    // turn, or replay just the local write. The lock owner must still start apply or cancellation.
    const saveChoice = async (
      store: Store,
      turn: TurnDocument,
      choice: PendingChoice,
      write: () => Promise<{ turn: TurnDocument; recorded: boolean }>,
    ) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await write()
        } catch (cause) {
          const current = await store.turn(turn._id)
          if (!current) throw cause
          if (current.resolution) {
            const recorded =
              choice.vote === "discard"
                ? current.resolution.kind === "stopped" && current.resolution.resolution === "discard"
                : current.appliedSide === (choice.vote === "tie" ? "a" : choice.vote)
            return { turn: current, recorded }
          }
          if (current.state !== turn.state) return { turn: current, recorded: false }
          if (attempt === 0) continue
          if (current.pendingChoice && !current.pendingChoice.verify) throw cause
          await store.updateTurn(turn._id, { pendingChoice: choice })
          return undefined
        }
      }
    }

    const recordChoice = Effect.fn("Arena.recordChoice")(function* (
      store: Store,
      turn: TurnDocument,
      revealed: Awaited<ReturnType<typeof resolvedPlacement>>,
      votingParticipantID?: string,
    ) {
      const decision = revealed.decision
      const side = selectedSide(decision)
      if (!side && decision !== "tie") return yield* Effect.fail(new Error("Arena expected a committed choice"))
      const resolution =
        turn.state === "awaiting_stop_resolution" && side
          ? stoppedResolution(side === "a" ? "apply_a" : "apply_b")
          : voteResolution(side ?? "tie")
      const appliedSide = resolution.appliedSide
      if (!appliedSide) return yield* Effect.fail(new Error("Arena choice has no side"))
      const vote = resolution.kind === "vote" ? resolution.vote : undefined
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      const discardedReason = voteDiscardedReason(resolution, runs)
      const acceptedFailed = acceptedFailedSide(resolution, runs)
      const input: Parameters<Store["recordResolution"]>[0] = {
        turnID: turn._id,
        resolution,
        vote,
        ...(discardedReason ? { voteDiscardedReason: discardedReason } : {}),
        ...(acceptedFailed ? { acceptedFailedSide: acceptedFailed } : {}),
        participantID: turn.pendingChoice?.participantID ?? votingParticipantID,
        appliedSide,
        models: revealed.models,
        expectedState: turn.state === "awaiting_stop_resolution" ? "awaiting_stop_resolution" : "awaiting_vote",
        at: new Date(),
      }
      const saved = yield* promise(() =>
        saveChoice(store, turn, { vote: vote ?? appliedSide, participantID: input.participantID }, () =>
          store.recordResolution(input),
        ),
      )
      if (!saved?.recorded) return yield* respond(store, turn.chatID)
      const recorded = saved.turn
      // Even a cancelled response must start the durable choice's apply. A choice recovered
      // through Discard also needs the ordinary, unbounded Git budget.
      return yield* revealTelemetry(recorded, revealed.metrics).pipe(
        Effect.andThen(respond(store, turn.chatID)),
        Effect.ensuring(
          applyInBackground(store, turn, promote(store, recorded, appliedSide).pipe(unlimitGit, Effect.interruptible)),
        ),
      )
    })

    const recordEarlyChoice = Effect.fn("Arena.recordEarlyChoice")(function* (
      store: Store,
      turn: TurnDocument,
      revealed: Awaited<ReturnType<typeof resolvedPlacement>>,
      participantID?: string,
    ) {
      const side = selectedSide(revealed.decision)
      if (!side) return yield* Effect.fail(new Error(`Arena battle was already resolved as ${revealed.decision}`))
      const input = { turnID: turn._id, side, participantID, models: revealed.models, at: new Date() }
      const other = side === "a" ? "b" : "a"
      const run = yield* promise(() => store.run(turn.runIDs[other]))
      const saved = yield* Effect.gen(function* () {
        const result = yield* promise(() =>
          saveChoice(store, turn, { vote: side, participantID }, async () => {
            const claimed = await store.claimEarlyResolution(input)
            return { turn: claimed.turn, recorded: claimed.claimed }
          }),
        )
        // Once the claim lands the loser must be stopped even if the voter disconnects.
        if (result?.recorded && run) {
          yield* cancelUntilSettled(store, run._id, SessionID.make(run.rootSessionID), run.worktree).pipe(
            Effect.interruptible,
            Effect.forkIn(scope),
          )
        }
        return result
      }).pipe(Effect.uninterruptible)
      if (!saved) return yield* respond(store, turn.chatID)
      if (!saved.recorded) {
        if (saved.turn.resolution) return yield* respond(store, turn.chatID)
        // Finalization can win the race with the reveal independently of the decision lock.
        // Hand off to the finalizer without holding a request open for a long Git operation.
        // The write returns the current state. If finalization raced ahead, we still own the save.
        const ready = saved.turn.state === "awaiting_vote" || saved.turn.state === "awaiting_stop_resolution"
        const current = ready
          ? saved.turn
          : yield* promise(() =>
              store.updateTurn(turn._id, { pendingChoice: { vote: side, participantID, waitingForResults: true } }),
            )
        if (current.state === "awaiting_vote" || current.state === "awaiting_stop_resolution") {
          return yield* recordChoice(store, current, revealed, participantID)
        }
        waitingReveals.set(turn._id, revealed)
        return yield* respond(store, turn.chatID)
      }
      yield* revealTelemetry(saved.turn, revealed.metrics)
      return yield* respond(store, turn.chatID)
    })

    const verifyChoice = async (turn: TurnDocument) => {
      // Reading an open ballot does not rule out a late write. Only reopen a submitted
      // choice once the server has made that particular request unable to commit.
      const pair = turn.pendingChoice?.vote
        ? await invalidateBattleDecision(turn._id, turn.pair, turn.decisionEpoch ?? 0)
        : await createBattleAssignments(turn._id)
      const ids = new Set([pair.a.assignmentID, pair.b.assignmentID])
      if (!ids.has(turn.placement.a.assignmentID) || !ids.has(turn.placement.b.assignmentID))
        throw new Error("Arena decision check did not match the battle assignments")
      if (pair.decided === undefined && !(await battleAssignmentsDecided(turn._id, pair.a.assignmentID)))
        throw new Error("Arena could not verify the battle decision")
      return { decided: pair.decided ?? true, epoch: pair.decisionEpoch ?? 0 }
    }

    const clearUnconfirmedChoice = async (store: Store, id: string, epoch: number) => {
      try {
        return await store.clearUnconfirmedChoice(id, epoch)
      } catch (cause) {
        // The write can commit before a local notification fails. Only trust the exact
        // invalidation we verified, with no pending or recorded decision.
        const saved = await store.turn(id)
        if (!saved || saved.decisionEpoch !== epoch || saved.pendingChoice || saved.resolution) throw cause
        return saved
      }
    }

    const revealChoice = Effect.fn("Arena.revealChoice")(function* (
      store: Store,
      turn: TurnDocument,
      choice: PendingChoice,
      castVote?: CastVote,
    ) {
      const decision: BattleAssignmentDecision =
        choice.vote === "discard" || choice.vote === "tie" ? choice.vote : `select:${choice.vote}`
      const request = yield* Effect.service(DecisionRequest)
      return yield* promise(async () => {
        if (request?.abandoned) throw new Error(DISCARD_NOT_STARTED_MESSAGE)
        // Before the pending write below, which would park a choice this account can never verify.
        if (startedByOtherAccount(turn)) throw new ArenaOtherAccountError()
        if (request) request.submitted = { store, chatID: turn.chatID }
        if (turn.pendingChoice) return resolvedPlacement(turn, decision)
        // Own the request from the first durable write. A restart must verify this pair
        // even if the engine died before it sent anything. Never persist the vote token.
        let failure: { cause: unknown; verified?: Awaited<ReturnType<typeof verifyChoice>> }
        submittingChoices.add(turn._id)
        try {
          const pending = await store.updateTurn(turn._id, { pendingChoice: { ...choice, verify: true } })
          try {
            return await resolvedPlacement(turn, decision, castVote)
          } catch (cause) {
            const verified = await verifyChoice(pending).catch(() => undefined)
            if (verified?.decided) {
              const recovered = await resolvedPlacement(turn, decision).catch(() => undefined)
              if (recovered) return recovered
            }
            failure = { cause, verified }
          }
        } finally {
          submittingChoices.delete(turn._id)
        }
        if (failure.verified && !failure.verified.decided) {
          await clearUnconfirmedChoice(store, turn._id, failure.verified.epoch)
          throw failure.cause
        }
        await store.updateTurn(turn._id, { pendingChoice: { ...choice, verify: !failure.verified } })
        return undefined
      })
    })

    const decide = Effect.fn("Arena.decide")(function* (
      store: Store,
      turn: TurnDocument,
      choice: Vote,
      castVote?: CastVote,
      votingParticipantID?: string,
    ) {
      const revealed = yield* revealChoice(store, turn, { vote: choice, participantID: votingParticipantID }, castVote)
      if (!revealed) return yield* respond(store, turn.chatID)
      if (revealed.decision === "discard") {
        yield* discardCommitted(store, turn._id, revealed)
        return yield* respond(store, turn.chatID)
      }
      if (turn.state === "running") return yield* recordEarlyChoice(store, turn, revealed, votingParticipantID)
      return yield* recordChoice(store, turn, revealed, votingParticipantID)
    })

    // Both the background worker and the apply step can persist a failure. Keep the
    // original error type for partial-write handling, but never surface raw object paths.
    const applicationFailure = (cause: unknown) => {
      const failure = error(cause)
      const damaged = ArenaGitCorruption.isCorruption(failure.message)
      if (!damaged && !ArenaGitCorruption.accessFailed(failure.message)) return failure
      if (failure instanceof PartialApplyError) {
        return new Error("Arena applied part of the winning changes and could not undo them. Back up your changes and check the repository before continuing.")
      }
      if (damaged) return new ArenaGitCorruption.DamagedRepositoryError()
      return new ArenaGitCorruption.CheckFailedError("Git could not apply the winning changes. Check read and write access to the repository and try again.")
    }

    const promoteImpl = Effect.fn("Arena.promote")(function* (store: Store, turn: TurnDocument, side: Side, chat: ChatDocument) {
      yield* abandonStoppedSaves(store, turn)
      const runs = yield* trackOperation(store, turn._id, "preserving_results", ensureArchives(store, turn))
      // Analytics only. Forked and swallowed so a metrics failure can never
      // block or fail a vote.
      yield* recordBattleMetrics(store, turn._id).pipe(
        Effect.catchCause((cause) => Effect.logError("Arena battle metrics failed", { turnID: turn._id, cause })),
        Effect.forkIn(scope),
      )
      const winner = runs.find((run) => run.side === side)
      // A choice an earlier engine accepted for a battle that was never set up, and has not applied.
      const neverSetUp =
        battleNeverSetUp(turn) &&
        turn.gitApplication?.state !== "applied" &&
        turn.gitApplication?.state !== "conflicted"
      if (neverSetUp || !hasCurrentResult(winner) || !winner.finalIndexTree || winner.applicability === "blocked") {
        yield* promise(() => store.transitionTurn(turn._id, "applying"))
        yield* promise(() =>
          store.updateTurn(turn._id, {
            gitApplication: {
              state: "blocked",
              reason: neverSetUp
                ? "Agent Duel closed before this battle's files were ready, so its result cannot be applied"
                : winner?.applicability === "blocked"
                  ? "The selected contestant's environment setup failed, so its result cannot be applied"
                  : winner?.applicability === "unknown"
                    ? "The selected contestant's latest changes could not be saved, so its result cannot be applied"
                    : "The selected result does not contain a complete finalized Git state",
              ...(winner?.finalCommit ? { resultCommit: winner.finalCommit } : {}),
            },
          }),
        )
        yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
        return yield* respond(store, turn.chatID)
      }
      const resultCommit = winner.finalCommit
      const selectedRef = `${refRoot(turn)}/selected`
      const safetyRef = `${refRoot(turn)}/public-safety`
      yield* withGit(selectResult({ canonical: chat.repository.root, selectedRef, resultCommit })).pipe(
        Effect.mapError(error),
      )

      if (turn.applyBaseChoice === "discard_winner") {
        return yield* discardWinner(store, turn)
      }

      const resumeCanonicalization =
        turn.gitApplication?.state === "applied" && turn.resultingCanonicalSHA !== undefined
      const resumeResolvedConflict = turn.gitApplication?.state === "conflicted"
      const parkedConflicts = resumeResolvedConflict ? [...(turn.gitApplication?.conflicts ?? [])] : []
      // A retry can settle the last attempt's conflicts before anything takes a snapshot, so it gets the full look.
      const currentCanonical = yield* withGit(
        inspectCanonical(chat.repository.root, { newFiles: turn.gitApplication !== undefined }),
      ).pipe(Effect.mapError(error))
      // A winner that switched branches leaves the trunk on another branch once applied, so a retry
      // may find it there; the branch the promotion starts from is the chat's own.
      const switching = winner.branchChanged === true
      const promotionSourceBranch = switching ? chat.arenaBranch : currentCanonical.branch
      const promotionSourceDetached = switching ? chat.canonicalCheckout?.detached : currentCanonical.detached
      const recordedPromotionBranch =
        turn.gitApplication?.state === "applied" || turn.gitApplication?.state === "conflicted"
          ? turn.gitApplication.branch
          : undefined
      let canonicalBranchAfterPromotion = recordedPromotionBranch ?? promotionSourceBranch
      let refOutcomes: readonly RefOutcome[] = turn.gitApplication?.refs ?? []
      let switchedTo = turn.gitApplication?.switchedTo
      let setAside = turn.gitApplication?.discardedRef !== undefined
      // A failure before the checkout is written leaves it as it was. The developer's own moves
      // -- switching the trunk's branch, taking a branch the review chose -- park the turn as
      // manual; anything else is a failure the retry can repeat.
      const recordApplicationFailure = (applicationError: unknown) => {
        const partial = applicationError instanceof PartialApplyError ? applicationError.partial : undefined
        const manual =
          partial !== undefined ||
          (applicationError instanceof OperationError &&
            (applicationError.operation === "verify_canonical_branch" ||
              applicationError.operation === "target_branch_checked_out" ||
              applicationError.operation === "promote_checkout_branch" ||
              applicationError.operation === "winner_head_missing" ||
              applicationError.operation === "write_winner_refs"))
        return promise(() =>
          store.updateTurn(turn._id, {
            gitApplication: {
              state: manual ? "manual" : "failed",
              reason: applicationFailure(applicationError).message,
              resultCommit,
              ...(applicationError instanceof PublicEditsAtRiskError ? { conflicts: [...applicationError.paths] } : {}),
              ...(partial ? { partial } : {}),
              ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
              baseCommit: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
            },
          }),
        ).pipe(Effect.andThen(promise(() => store.transitionTurn(turn._id, "application_failed"))), Effect.ignore)
      }

      // Some Store implementations update admitted documents in place, so the claim that
      // moved the turn back to `applying`/`canonicalizing` may already be visible here.
      // Durable Git application metadata is the resumption marker, not the stale state value.
      let applied: { readonly resultingHead: string; readonly conflicts: readonly string[] }

      // The winner's transcript and its environment are copied while the checkout is being
      // written, not after it. Neither reads the checkout: the graft moves messages between
      // sessions, and retaining the winner discovers and stops processes. Serially they were
      // the two seconds after the git apply that the chat sat empty for.
      //
      // Interrupted by an apply that fails out below, which is what the graft's remnant drop
      // and the retry already handle. Retaining early does mean a failed apply leaves the
      // loser's services stopped and the winner marked retained; the retry re-runs both.
      const grafting = yield* Effect.forkChild(
        trackOperation(
          store,
          turn._id,
          "updating_conversation",
          graft(store, chat, turn, winner).pipe(Effect.mapError(error)),
        ).pipe(
          Effect.tapError(() =>
            promise(() => store.transitionTurn(turn._id, "canonicalization_failed")).pipe(Effect.ignore),
          ),
        ),
      )
      const retaining = yield* Effect.forkChild(retainWinnerAndStopLoser(store, chat, turn, winner, runs))
      // A park hands the chat back to the user, so the copy has to be finished before that
      // happens. `graft` is forked alongside the apply and dies with this effect, so a park that
      // returned without waiting left a half-copied transcript sitting above whatever the user
      // wrote next — and a half-copy is the one thing the retry cannot replace without taking
      // their messages with it. Failures are the graft's own to report; this only waits.
      const settleGraft = Fiber.join(grafting).pipe(Effect.ignore)

      if (resumeCanonicalization) {
        const canonical = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
        if (
          canonical.branch !== canonicalBranchAfterPromotion ||
          (turn.resultingCanonicalSHA !== undefined && canonical.head !== turn.resultingCanonicalSHA)
        ) {
          yield* promise(() => store.transitionTurn(turn._id, "canonicalization_failed"))
          return yield* Effect.fail(new Error("The checkout changed before Arena could resume canonicalization"))
        }
        applied = { resultingHead: canonical.head, conflicts: [] }
      } else if (resumeResolvedConflict) {
        // The winner is already in the checkout -- the promotion wrote it in one step and the
        // conflicted paths carry its markers. So there is nothing to apply again: the resume only
        // asks whether the markers are gone, and hands the chat back when they are not.
        const unresolved = yield* withGit(
          unresolvedConflictPaths({ canonical: chat.repository.root, paths: parkedConflicts }),
        ).pipe(Effect.mapError(error))
        // A promotion parked by an older daemon left unmerged index entries behind; this one
        // never does, and everything downstream -- the trunk guard, `finishWinnerPromotion` --
        // reads an unmerged index as a merge in progress. Settle it, without rewriting a file to
        // do it: the markers on disk are the user's work, half done or finished.
        yield* withRepositoryMutation(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          withGit(acceptWinnerConflicts({ canonical: chat.repository.root, materialize: false })),
        ).pipe(Effect.ignore)
        if (unresolved.length > 0) {
          yield* promise(() =>
            store.updateTurn(turn._id, {
              gitApplication: {
                ...turn.gitApplication,
                state: "conflicted",
                conflicts: unresolved,
                reason: parkedConflictReason,
              },
            }),
          )
          yield* settleGraft
          yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
          return yield* respond(store, turn.chatID)
        }
        const canonical = yield* withGit(inspectCanonical(chat.repository.root)).pipe(Effect.mapError(error))
        if (canonical.branch !== canonicalBranchAfterPromotion) {
          yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
          return yield* Effect.fail(new Error("The checkout branch changed while resolving Arena conflicts"))
        }
        applied = { resultingHead: canonical.head, conflicts: [] }
        yield* promise(() =>
          store.updateTurn(turn._id, {
            resultingCanonicalSHA: canonical.head,
            applicationAt: new Date(),
            gitApplication: {
              state: "applied",
              resultCommit,
              ...(refOutcomes.length > 0 ? { refs: refOutcomes } : {}),
              ...(switchedTo ? { switchedTo } : {}),
              ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
              ...(setAside ? { discardedRef: safetyRef } : {}),
            },
          }),
        )
        yield* promise(() => store.transitionTurn(turn._id, "canonicalizing"))
      } else {
        yield* promise(() => store.transitionTurn(turn._id, "applying"))
        if (turn.gitApplication?.state === "pending" || turn.gitApplication?.state === "failed") {
          const restored = yield* restoreInterruptedApply(store, chat, turn, winner).pipe(
            Effect.tapError(recordApplicationFailure),
          )
          if (!restored) return yield* respond(store, turn.chatID)
        }
        // Decide everything before writing anything. A plan with open items parks on them; the
        // developer's answers come back through `retryResolution` and the next plan uses them.
        const plan = yield* trackOperation(
          store,
          turn._id,
          "checking_workspace",
          withRepositoryMutation(
            chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
            planWinner(chat, turn, winner, { branch: promotionSourceBranch, detached: promotionSourceDetached }),
          ),
        ).pipe(Effect.tapError(recordApplicationFailure))
        if (plan.kind === "review") {
          yield* promise(() =>
            store.updateTurn(turn._id, {
              gitApplication: {
                state: "review",
                reason: reviewReason(plan.items),
                resultCommit,
                review: {
                  items: plan.items,
                  planned: plan.planned,
                  ...(plan.switchTo ? { switchTo: plan.switchTo } : {}),
                },
                ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
                baseCommit: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
              },
            }),
          )
          yield* settleGraft
          yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
          return yield* respond(store, turn.chatID)
        }
        const targetBranch = plan.targetBranch
        canonicalBranchAfterPromotion = targetBranch ?? promotionSourceBranch
        setAside = plan.publicChoice?.action === "agent"
        const partial: PartialApply = {
          ...(promotionSourceBranch ? { expectedBranch: promotionSourceBranch } : {}),
          ...(promotionSourceDetached ? { expectedDetached: true } : {}),
          ...(targetBranch ? { targetBranch } : {}),
        }
        yield* promise(() =>
          store.updateTurn(turn._id, {
            applyCheckout: partial,
            gitApplication: {
              state: "pending",
              resultCommit,
              ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
            },
          }),
        )
        // Every other ref is locked and checked before the checkout is touched, so a ref that moved,
        // or one another Git process holds, fails while nothing has changed. The checkout is written
        // under those locks and the refs after it. A refusal that late puts the checkout back; if
        // even that fails, the turn records the checkout as partial so the developer restores it
        // instead of building on it.
        const written = yield* trackOperation(
          store,
          turn._id,
          "applying_changes",
          withRepositoryMutation(
            chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
            Effect.acquireUseRelease(
              withGit(
                holdWinnerRefs({
                  canonical: chat.repository.root,
                  writes: plan.writes,
                  backupPrefix: `${refRoot(turn)}/replaced`,
                }),
              ),
              (held) =>
                Effect.gen(function* () {
                  const promoted = yield* withGit(
                    promoteWinnerState({
                      canonical: chat.repository.root,
                      ...(promotionSourceBranch ? { expectedBranch: promotionSourceBranch } : {}),
                      ...(promotionSourceDetached ? { expectedDetached: true } : {}),
                      ...(targetBranch ? { targetBranch } : {}),
                      frozenHead: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
                      baseWorkingTree: turn.baseSnapshot?.tree ?? turn.frozenBaseSHA,
                      baseIndexTree: turn.baseSnapshot?.indexTree ?? turn.frozenBaseSHA,
                      resultCommit,
                      finalIndexTree: winner.finalIndexTree!,
                      ...(plan.checkoutAction ? { checkoutAction: plan.checkoutAction } : {}),
                      ...(plan.takeTargetFrom ? { takeTargetFrom: plan.takeTargetFrom } : {}),
                      ...(plan.publicChoice ? { publicChoice: plan.publicChoice } : {}),
                      ...(plan.baseMarkers ? { baseMarkers: true } : {}),
                      safetyRef,
                      retainSafetyRef: true,
                    }),
                  )
                  const refs = yield* held.commit.pipe(
                    Effect.catch((refused) =>
                      withGit(
                        recoverFailedPromotion({
                          canonical: chat.repository.root,
                          safetyRef,
                          ...partial,
                        }),
                      ).pipe(
                        Effect.matchEffect({
                          onSuccess: () => Effect.fail(refused),
                          onFailure: (undo) => Effect.fail(new PartialApplyError(refused, undo, partial)),
                        }),
                      ),
                    ),
                  )
                  const moved = plan.checkoutMove
                    ? yield* withGit(
                        reportCheckoutMove({
                          canonical: chat.repository.root,
                          move: plan.checkoutMove,
                          after: promoted.resultingHead,
                          backupPrefix: `${refRoot(turn)}/replaced`,
                        }),
                      )
                    : undefined
                  return { promoted, refs: moved ? [moved, ...refs] : refs }
                }),
              (held) => held.abort,
            ),
          ),
        ).pipe(Effect.mapError(error), Effect.tapError(recordApplicationFailure))
        applied = written.promoted
        refOutcomes = [...written.refs, ...plan.skipped]
        switchedTo = targetBranch

        const conflicts = appliedConflicts(applied)
        if (conflicts.length > 0) {
          // The winner is in the checkout and these paths carry its markers. The developer agreed
          // to them in the review, so the turn parks rather than failing: the chat stays usable,
          // the callout offers an agent to resolve, and the retry finishes it once they are gone.
          yield* promise(() =>
            store.updateTurn(turn._id, {
              resultingCanonicalSHA: applied.resultingHead,
              applicationAt: new Date(),
              gitApplication: {
                state: "conflicted",
                reason: parkedConflictReason,
                resultCommit,
                conflicts,
                ...(refOutcomes.length > 0 ? { refs: refOutcomes } : {}),
                ...(switchedTo ? { switchedTo } : {}),
                ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
                baseCommit: turn.baseSnapshot?.canonicalHead ?? turn.frozenBaseSHA,
                ...(setAside ? { discardedRef: safetyRef } : {}),
              },
            }),
          )
          yield* settleGraft
          yield* promise(() => store.transitionTurn(turn._id, "application_failed"))
          return yield* respond(store, turn.chatID)
        }

        yield* promise(() =>
          store.updateTurn(turn._id, {
            resultingCanonicalSHA: applied.resultingHead,
            applicationAt: new Date(),
            gitApplication: {
              state: "applied",
              resultCommit,
              ...(refOutcomes.length > 0 ? { refs: refOutcomes } : {}),
              ...(switchedTo ? { switchedTo } : {}),
              ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
              ...(setAside ? { discardedRef: safetyRef } : {}),
            },
          }),
        )
        yield* promise(() => store.transitionTurn(turn._id, "canonicalizing"))
      }

      // The checkout now holds the winner's tracked files; carry its ignored `.env` files too, so the
      // next turn reaches the services it wired up. Best effort: the vote has already landed.
      const copyIgnored = Effect.gen(function* () {
        if (!winner.worktree) return
        const manifest = yield* copyManifestForTurn(store, turn).pipe(Effect.option)
        const carried = yield* Effect.tryPromise(() =>
          carryWinnerDotenvFiles({
            worktree: winner.worktree!,
            checkout: chat.repository.root,
            ...(Option.isSome(manifest) ? { manifest: manifest.value } : {}),
          }),
        ).pipe(Effect.option)
        if (Option.isSome(carried) && (carried.value.written.length || carried.value.kept.length))
          yield* Effect.logInfo("Arena carried the winner's ignored .env files into the checkout", {
            turnID: turn._id,
            written: carried.value.written,
            kept: carried.value.kept,
          })
      })
      yield* trackOperation(
        store,
        turn._id,
        "applying_changes",
        withRepositoryMutation(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          withGit(
            finishWinnerPromotion({
              canonical: chat.repository.root,
              safetyRef,
              copyIgnored,
              chatFolders: sessions.foldersIn(chat.repository.root),
              ...(setAside ? { retainSafetyRef: true } : {}),
            }),
          ),
        ),
      ).pipe(
        Effect.mapError(error),
        Effect.tapError(() =>
          promise(() => store.transitionTurn(turn._id, "canonicalization_failed")).pipe(Effect.ignore),
        ),
      )
      const rootID = SessionID.make(winner.rootSessionID)
      const canonicalID = SessionID.make(chat.canonicalSessionID)
      yield* Fiber.join(grafting)
      const messages = yield* sessions.messages({ sessionID: canonicalID }).pipe(Effect.mapError(error))
      const publishOffer = turn.resolution?.kind === "vote" ? winnerPublishOffer(winner.pushProposal, applied.resultingHead) : undefined
      yield* promise(() =>
        store.updateTurn(turn._id, {
          resultingCanonicalSHA: applied.resultingHead,
          promotedSessionID: rootID,
          canonicalizationAt: new Date(),
          // A conflicted promotion parks before this point, so the turn is only canonicalized
          // once it is genuinely applied. This write replaces the whole record, so the refs the
          // winner carried and the discard's recovery ref are both repeated here -- otherwise
          // canonicalization silently drops the only pointer to the discarded work.
          gitApplication: {
            ...(winner.blockedPublishing ? { blockedPublishing: winner.blockedPublishing } : {}),
            ...(publishOffer ? { publishOffer } : {}),
            state: "applied",
            resultCommit,
            ...(refOutcomes.length > 0 ? { refs: refOutcomes } : {}),
            ...(switchedTo ? { switchedTo } : {}),
            ...(canonicalBranchAfterPromotion ? { branch: canonicalBranchAfterPromotion } : {}),
            ...(setAside ? { discardedRef: safetyRef } : {}),
          },
        }),
      )
      yield* promise(() => store.transitionTurn(turn._id, "cleanup_pending"))
      const loser = yield* Fiber.join(retaining)
      yield* recordCanonicalTranscript(store, chat._id, messages)
      const completedCanonical = yield* withGit(inspectCanonical(chat.repository.root, { newFiles: false })).pipe(
        Effect.mapError(error),
      )
      yield* promise(() => store.transitionTurn(turn._id, "complete"))
      yield* promise(() =>
        store.completeTurn({
          chatID: chat._id,
          turnID: turn._id,
          canonicalSHA: completedCanonical.head,
          canonicalSessionID: canonicalID,
          ...(completedCanonical.branch ? { branch: completedCanonical.branch } : {}),
          detached: completedCanonical.detached,
          indexTree: completedCanonical.indexTree,
          trunkConflicts: completedCanonical.conflicts,
          completedAt: new Date(),
        }),
      )
      // Past this point the chat is `ready` and the user's next prompt can start a turn.
      // Everything below is housekeeping that turn does not depend on.
      if (loser) yield* removeLoserWorktree(store, chat, turn, loser)
      yield* prepareWarmPairAfterCompletion(store, chat, turn)
      return yield* respond(store, chat._id)
    })

    const promote: (
      store: Store,
      turn: TurnDocument,
      side: Side,
    ) => Effect.Effect<ReturnType<typeof project>, Error> = (store, turn, side) =>
      Effect.gen(function* () {
        const chat = yield* promise(() => store.chat(turn.chatID))
        if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
        return yield* promoteImpl(store, turn, side, chat).pipe(
          Effect.tapError((cause) => Effect.sync(() => gitCorruption.remember(objectStoreKey(chat), error(cause).message))),
          Effect.mapError(applicationFailure),
        )
      })

    const vote = Effect.fn("Arena.vote")(function* (
      id: string,
      selected: Vote,
      rawParticipantID?: string,
      acceptFailed?: boolean,
      token?: string,
      context?: VoteContext,
      pushChoiceId?: string,
      dismissPush?: boolean,
    ) {
      const store = yield* available()
      return yield* runDecision(
        id,
        (acceptFailed ? Effect.void : endCommandWait(store, id, selected, context)).pipe(
          Effect.andThen(
            admitVote(store, id, selected, rawParticipantID, acceptFailed, token, context, pushChoiceId, dismissPush),
          ),
        ),
      )
    })

    const admitVote = Effect.fnUntraced(function* (
      store: Store,
      id: string,
      selected: Vote,
      rawParticipantID?: string,
      acceptFailed?: boolean,
      token?: string,
      context?: VoteContext,
      pushChoiceId?: string,
      dismissPush?: boolean,
    ) {
      const castVote = submittedVote(token)
      const votingParticipantID = yield* Effect.try({
        try: () => participantID(rawParticipantID),
        catch: error,
      })
      const turn = yield* settledDecisionTurn(store, id, [])
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      if (dismissPush && !pushChoiceId) return yield* Effect.fail(new Error("Missing publication choice."))
      if (turn.resolution && pushChoiceId && turn.state === "complete") {
        const applied = turn.gitApplication
        if (
          turn.resolution.kind !== "vote" ||
          selected === "tie" ||
          turn.resolution.appliedSide !== selected ||
          turn.appliedSide !== selected ||
          applied?.state !== "applied" ||
          !turn.resultingCanonicalSHA
        ) {
          return yield* Effect.fail(new Error("This winner is unavailable for publication."))
        }
        const winner = yield* promise(() => store.run(turn.runIDs[selected]))
        const proposal = winner?.pushProposal
        if (proposal?.id !== pushChoiceId) return yield* Effect.fail(new Error("The push destination has changed."))
        const chat = yield* promise(() => store.chat(turn.chatID))
        if (!chat) return yield* Effect.fail(new Error("Battle workspace unavailable."))
        const canonicalHead = turn.resultingCanonicalSHA
        yield* withRepositoryMutation(
          chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
          Effect.gen(function* () {
            const latest = yield* promise(() => store.turn(id))
            const current = latest?.gitApplication
            if (current?.state !== "applied") return yield* Effect.fail(new Error("The winner is no longer applied."))
            if (!current.publishOffer) {
              if (dismissPush || current.push?.state === "published") return
              return yield* Effect.fail(new Error("This publication offer is no longer available."))
            }
            if (current.publishOffer.id !== pushChoiceId || proposal.commit !== canonicalHead) {
              return yield* Effect.fail(new Error("The publication offer has changed."))
            }
            const claim = new Date()
            if (!(yield* promise(() => store.claimCompletedWinnerPush(id, pushChoiceId, claim)))) {
              return yield* Effect.fail(new Error("Publication is in progress. Try again shortly."))
            }
            const { publishOffer, ...closed } = current
            if (dismissPush) {
              // A previous process may have sent the push before it stopped. Preserve that uncertainty on dismissal.
              const push = closed.push ?? (latest?.pushClaimedAt ? {
                branch: proposal.branch, branches: proposal.branches, state: "unknown" as const,
                reason: "Publication was interrupted. Check the remote branches.",
              } : undefined)
              yield* promise(() => store.finishWinnerPush(id, claim, { ...closed, push }))
              return
            }
            let push: PushOutcome | undefined = current.push
            if (push?.state !== "published") {
              push = yield* withGit(publishWinner(
                chat.repository.root, proposal, canonicalHead, !!latest?.pushClaimedAt || push?.state === "unknown",
              ))
            }
            if (proposal.pullRequest && push.state === "published" && !push.pullRequestUrl) {
              const opened = yield* withGit(createWinnerPullRequest(chat.repository.root, { ...proposal, pullRequest: publishOffer.pullRequest })).pipe(Effect.timeout("25 seconds"), Effect.mapError(error), Effect.result)
              if (opened._tag === "Failure") {
                yield* promise(() => store.finishWinnerPush(id, claim, { ...current, push }))
                return yield* Effect.fail(opened.failure)
              }
              push = { ...push, pullRequestUrl: opened.success }
            }
            yield* promise(() => store.finishWinnerPush(id, claim, { ...(push?.state === "published" ? closed : current), push }))
          }),
        )
        return yield* respond(store, turn.chatID)
      }
      if (pushChoiceId !== undefined) {
        return yield* Effect.fail(new Error("Record the vote before publishing the winner."))
      }
      if (turn.resolution) return yield* respond(store, turn.chatID)
      // Retry may already have reopened the turn before the request reaches the engine.
      // Only the screen where the voter confirmed cancellation can authorize an early pick.
      if ((context?.revision ?? 0) !== (turn.decisionRevision ?? 0) || (turn.state === "running" && !context?.early)) {
        return yield* Effect.fail(new Error("The battle changed before your choice was saved. Try again."))
      }
      if (turn.state === "running") {
        if (acceptFailed) return yield* Effect.fail(new Error("Arena turn is not ready for a vote"))
        if (selected === "tie") return yield* Effect.fail(new Error("Arena ties require both contestant results"))
        if (!turn.selectableSides?.includes(selected)) {
          return yield* Effect.fail(new Error("The battle changed before your choice was saved. Try again."))
        }
        return yield* decide(store, turn, selected, castVote, votingParticipantID)
      }
      if (selected === "tie" && (turn.state === "awaiting_vote" || turn.state === "awaiting_stop_resolution")) {
        const runs = yield* promise(() => store.runsForTurn(turn._id))
        if (!canTie(turn, runs)) return yield* Effect.fail(new Error("Arena ties require both contestant results"))
      }
      if (turn.state === "awaiting_stop_resolution" && selected === "tie") {
        return yield* decide(store, turn, selected, castVote, votingParticipantID)
      }
      if (turn.state !== "awaiting_vote") return yield* Effect.fail(new Error("Arena turn is not ready for a vote"))
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      if (canResumeBattle(turn, runs)) {
        return yield* Effect.fail(new Error("Retry or discard this battle before choosing"))
      }
      // A failed side is taken only on purpose, so a vote from a window that has not heard of the
      // failure yet is refused rather than applying unfinished work.
      if (acceptFailed) {
        if (selected === "tie" || !canAcceptFailed(turn, runs, selected)) {
          return yield* Effect.fail(new Error("Arena can only accept a failed side whose result was saved"))
        }
      } else if (!canVote(turn, runs, selected)) {
        return yield* Effect.fail(new Error("Arena can only choose a result that finished"))
      }
      return yield* decide(store, turn, selected, castVote, votingParticipantID)
    })

    const recordReview = Effect.fn("Arena.recordReview")(function* (
      id: string,
      events: readonly ReviewEventInput[],
      rawParticipantID?: string,
      ipAddress?: string,
    ) {
      const store = yield* available()
      const reviewParticipantID = yield* Effect.try({
        try: () => participantID(rawParticipantID),
        catch: error,
      })
      if (events.length > reviewFlushLimit) {
        return yield* Effect.fail(new Error(`Arena review flush exceeds ${reviewFlushLimit} events`))
      }
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      const chat = yield* promise(() => store.chat(turn.chatID))
      // One stamp for the flush. Ordering within it comes from the client's
      // offsets, which is the only clock that measures a single review.
      const receivedAt = new Date()
      const documents = events.map(
        ({ id: eventID, clientAtMs, ...event }): ReviewEventDocument => ({
          ...event,
          _id: eventID,
          clientAt: new Date(clientAtMs),
          turnID: turn._id,
          chatID: turn.chatID,
          ...(reviewParticipantID ? { participantID: reviewParticipantID } : {}),
          ...(chat?.userId ? { userId: chat.userId } : {}),
          ...(ipAddress ? { ipAddress } : {}),
          receivedAt,
        }),
      )
      const accepted = yield* promise(() => store.saveReviewEvents(documents))
      // A flush can land after the vote already triggered the rollup — the card
      // unmounts and flushes while promote is running — so a late batch on a
      // resolved turn recomputes the row. The write replaces, so this is free.
      if (turn.resolution && accepted > 0) {
        yield* recordBattleMetrics(store, turn._id).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Arena battle metrics refresh failed", { turnID: turn._id, cause }),
          ),
          Effect.forkIn(scope),
        )
      }
      return { accepted, received: events.length }
    })

    // Startup already owns a store. Calling available() from here would wait on recovery itself.
    const resumePendingChoice = (store: Store, id: string, chatID: string) =>
      runDecision(
        id,
        Effect.gen(function* () {
          const current = yield* settledDecisionTurn(store, id, [], true)
          if (!current?.pendingChoice) return yield* respond(store, chatID)
          const choice = current.pendingChoice
          if (choice.verify || !choice.vote) {
            const verified = yield* promise(() => verifyChoice(current))
            if (!verified.decided) {
              yield* promise(() => clearUnconfirmedChoice(store, id, verified.epoch)).pipe(
                Effect.flatMap((saved) => resumeStopAfterDiscard(store, saved)),
                Effect.uninterruptible,
              )
              return yield* respond(store, chatID)
            }
          }
          if (!choice.vote || choice.vote === "discard") {
            // With no local choice this is only a read of a confirmed, immutable decision.
            // discardCommitted also applies a side or tie when that was the actual result.
            yield* discardCommitted(store, id, undefined, choice)
            return yield* respond(store, current.chatID)
          }
          if (current.state === "finalizing" || (current.state === "running" && current.finalizedSides?.length === 2)) {
            return yield* respond(store, current.chatID)
          }
          const revealed = choice.waitingForResults && waitingReveals.get(id)
          if (revealed) {
            waitingReveals.delete(id)
            return yield* recordChoice(store, current, revealed, choice.participantID)
          }
          return yield* decide(store, current, choice.vote, undefined, choice.participantID)
        }),
      )

    const retryResolutionImpl: (
      id: string,
      mode?: ApplyBaseChoice | "restore_workspace",
      answers?: readonly ReviewAnswer[],
    ) => Effect.Effect<ReturnType<typeof project>, unknown> = Effect.fn("Arena.retryResolution")(function* (
      id: string,
      mode?: ApplyBaseChoice | "restore_workspace",
      answers?: readonly ReviewAnswer[],
    ) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      if (!mode && !answers?.length) {
        if (turn.pendingChoice) return yield* resumePendingChoice(store, id, turn.chatID)
        if (needsDiscardCleanup(turn)) return yield* resolveStop(id, "discard", turn.decisionRevision ?? 0)
      }
      if (turn.state !== "application_failed" && turn.state !== "canonicalization_failed") {
        return yield* Effect.fail(new Error("Arena resolution is not ready to retry"))
      }
      // An agent asked to resolve the markers runs as an ordinary turn on this chat's session.
      // Retrying under it would have both writing the same checkout, and the retry would read a
      // tree the agent is still half way through.
      const retryChat = yield* promise(() => store.chat(turn.chatID))
      if (retryChat && activeNormalTurns.active(retryChat.canonicalSessionID)) {
        return yield* Effect.fail(
          new Error("An agent is still working in this workspace. Wait for it to finish, then retry."),
        )
      }
      if (!turn.resolution || turn.resolution.kind === "aborted" || !turn.appliedSide) {
        return yield* Effect.fail(new Error("Arena turn has no applicable recorded resolution"))
      }
      // A checkout an apply left half written is put back before anything else runs on it: a retry
      // would plan against it, and a discard would leave it as it is.
      const partial = turn.gitApplication?.partial
      if (partial) {
        if (!retryChat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
        const safetyRef = `${refRoot(turn)}/public-safety`
        const restored = yield* withRepositoryMutation(
          retryChat.canonicalCheckout?.commonGitDir ?? retryChat.repository.root,
          withGit(
            recoverFailedPromotion({
              canonical: retryChat.repository.root,
              safetyRef,
              ...partial,
            }),
          ),
        ).pipe(Effect.mapError((cause) => new Error(`Arena could not restore your workspace: ${error(cause).message}`)))
        if (!restored) {
          return yield* Effect.fail(
            new Error(`Arena could not restore your workspace because ${safetyRef} is missing.`),
          )
        }
        const { partial: _restored, ...application } = turn.gitApplication!
        yield* promise(() =>
          store.updateTurn(turn._id, {
            gitApplication: {
              ...application,
              reason:
                "Arena put your workspace back the way it was before the apply. The winning changes are not applied.",
            },
          }),
        )
        if (mode === "restore_workspace") return yield* respond(store, turn.chatID)
        return yield* retryResolutionImpl(id, mode, answers)
      }
      if (mode === "restore_workspace") return yield* respond(store, turn.chatID)
      // Discarding the winner is open while nothing of it is in the checkout. Claim the answer and
      // the transition together so recovery cannot apply a winner the developer discarded.
      if (mode === "discard_winner") {
        const discardable = ["review", "manual", "blocked", "failed"]
        if (turn.state !== "application_failed" || !discardable.includes(turn.gitApplication?.state ?? "")) {
          return yield* Effect.fail(new Error("The winning result can only be discarded before it is applied"))
        }
        const claimed = yield* promise(() =>
          store.claimApplyBaseChoice({ turnID: turn._id, choice: mode, at: new Date() }),
        )
        if (!claimed.claimed) return yield* respond(store, turn.chatID)
        return yield* discardWinner(store, claimed.turn)
      }
      if (turn.state === "application_failed" && turn.gitApplication?.state === "blocked") {
        return yield* Effect.fail(new Error("Arena resolution requires manual Git handling"))
      }
      const claimed = yield* promise(() =>
        store.claimTransition(
          turn._id,
          turn.state,
          turn.state === "application_failed" ? "applying" : "canonicalizing",
        ),
      )
      if (!claimed.claimed) return yield* respond(store, turn.chatID)
      // Persisted so a daemon restart mid-apply resumes with the answers instead of asking again.
      const reviewAnswers = answers?.length ? mergeAnswers(turn.reviewAnswers, answers) : turn.reviewAnswers
      if (answers?.length) yield* promise(() => store.updateTurn(turn._id, { reviewAnswers }))
      const acknowledged = yield* respond(store, turn.chatID)
      yield* applyInBackground(
        store,
        turn,
        promote(store, reviewAnswers ? { ...turn, reviewAnswers } : turn, turn.appliedSide),
      )
      return acknowledged
    })

    const retryResolution: Interface["retryResolution"] = (id, mode, answers) =>
      retryResolutionImpl(id, mode, answers).pipe(Effect.mapError(error))

    const retryComparison = Effect.fn("Arena.retryComparison")(function* (id: string) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      if (startedByOtherAccount(turn)) return yield* Effect.fail(new ArenaOtherAccountError())
      // A press that lost to a retry already running, or to one that already landed, gets the
      // current snapshot: the summary in progress or the summary itself, not an error.
      const superseded = (state: TurnDocument["comparisonState"]) =>
        state === "pending" || state === "running" || state === "complete"
      // A decided turn gets no new summary: the decision closed the summary's scope, so the control
      // plane refuses every call with 403, and the app no longer offers the press.
      if (turn.resolution || superseded(turn.comparisonState)) return yield* respond(store, turn.chatID)
      if (turn.comparisonState !== "failed") {
        return yield* Effect.fail(new Error("Arena comparison is not in a failed state"))
      }
      const chat = yield* promise(() => store.chat(turn.chatID))
      if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
      const inputs = yield* Effect.forEach(["a", "b"] as const, (side) => comparisonInput(store, turn, side))
      const claimed = yield* promise(() => store.claimComparisonRetry(turn._id))
      if (!claimed.claimed) {
        if (superseded(claimed.turn.comparisonState)) return yield* respond(store, turn.chatID)
        return yield* Effect.fail(new Error("Arena comparison is not in a failed state"))
      }
      yield* startUtility(store, claimed.turn, inputs[0], inputs[1], chat.repository.root).pipe(
        Effect.catchCause((cause) =>
          // Keep the existing comparisonID: it still points at the failed record and its request and
          // response artifacts, which are the only forensic trace of why the utility model failed.
          promise(() => store.releaseComparisonRetry(turn._id, claimed.turn.comparisonID)).pipe(
            Effect.andThen(Effect.logWarning("Arena comparison retry failed", { turnID: turn._id, cause })),
          ),
        ),
        Effect.forkIn(scope),
      )
      return yield* respond(store, turn.chatID)
    })

    // Rebuilds the comparison inputs a finished run already persisted, so a retry does not depend on
    // the in-memory results that only exist while the battle is executing.
    const comparisonInput = Effect.fn("Arena.comparisonInput")(function* (
      store: Store,
      turn: TurnDocument,
      side: Side,
    ) {
      const run = yield* promise(() => store.run(turn.runIDs[side]))
      if (!run?.finalCommit) {
        return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} has no finalized result to compare`))
      }
      const artifactID = `${run._id}|transcript`
      const artifact = yield* promise(() => store.artifacts.findOne({ _id: artifactID }))
      if (!artifact) {
        return yield* Effect.fail(new Error(`Arena side ${side.toUpperCase()} has no archived transcript to compare`))
      }
      const archived = ArenaTranscriptArtifact.decode(artifact) as ReadonlyArray<{
        readonly sessionID: string
        readonly messages: readonly unknown[]
      }>
      const root = archived.find((item) => item.sessionID === run.rootSessionID)
      return {
        result: { finalCommit: run.finalCommit },
        artifactID,
        messages: root?.messages ?? [],
        promptMessageID: run.promptMessageID,
      } satisfies ComparisonSide
    })

    const startStopWatchdog: (store: Store, turnID: string, delay?: number) => Effect.Effect<void> = Effect.fnUntraced(
      function* (store: Store, turnID: string, delay: number = stopWatchdogMs()) {
        yield* cancelStopWatchdog(turnID)
        let watchdog: Fiber.Fiber<void, never> | undefined
        const check = stopRecoveryLocks.withLock(turnID)(
          Effect.gen(function* () {
            const current = yield* promise(() => store.turn(turnID))
            if (!current || !isStoppingBattle(current) || current.resolution !== undefined) return true
            if (current.pendingChoice) return false
            if (sideResultSaves.has(turnID) || recoveringSaves.has(turnID)) {
              const runs = yield* promise(() => store.runsForTurn(turnID))
              if (runs.some((run) => run.runState === "pending")) return false
              const saved = runs.some(
                (run) => run.finalizedAt && run.applicability === "applicable" && run.finalCommit && run.finalIndexTree,
              )
              if (!saved) return false
              // Open the existing Stop choices while the other side saves. The voter's choice
              // can end that save, so a stalled Git process does not cost both results.
              yield* promise(() => store.claimTransition(turnID, current.state, "awaiting_stop_resolution"))
              return true
            }
            const chat = yield* promise(() => store.chat(current.chatID))
            if (!chat) return true
            yield* Effect.logWarning("Arena stop watchdog fired; interrupting stuck battle", {
              turnID,
              timeoutMs: delay,
              waitingOn: current.operationProgress?.filter((step) => step.state === "running"),
            })
            if (!(yield* interruptTurnFibers(store, turnID, true))) return false
            environmentCopyStops.get(turnID)?.abort(new Error("Arena battle stop timed out"))
            const latest = yield* promise(() => store.turn(turnID))
            if (!latest || !isStoppingBattle(latest) || latest.resolution !== undefined) return true
            yield* recoverExecutingTurn(store, latest, chat.repository.root, true)
            return !recoveringSaves.has(turnID)
          }),
        )
        watchdog = yield* Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(delay))
          while (!(yield* check)) yield* Effect.sleep("1 second")
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("Arena stop watchdog failed", { turnID, cause }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (watchdog && stopWatchdogs.get(turnID) === watchdog) stopWatchdogs.delete(turnID)
            }),
          ),
          Effect.interruptible,
          Effect.forkIn(scope),
        )
        stopWatchdogs.set(turnID, watchdog)
      },
    )

    // Discard interrupted the stop workers. Once the decision is open again, there is
    // no worker left to wait for, even if the first verification already succeeded.
    const resumeStopAfterDiscard = (store: Store, turn: TurnDocument | null) => {
      if (!turn || !isStoppingBattle(turn) || turn.pendingChoice || turn.resolution || stopWatchdogs.has(turn._id))
        return Effect.void
      return startStopWatchdog(store, turn._id, 0)
    }

    const stop = Effect.fn("Arena.stop")(function* (id: string) {
      const store = yield* available()
      return yield* decisionLocks.withLock(id)(admitStop(store, id))
    })

    const admitStop = Effect.fnUntraced(function* (store: Store, id: string, discarding = false) {
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      if (turn.pendingChoice && !discarding)
        return yield* Effect.fail(new Error("Retry saving the accepted choice first"))
      if (turn.state !== "running") {
        if (turn.transitionTimestamps.stopping || turn.state === "awaiting_stop_resolution") {
          return yield* respond(store, turn.chatID)
        }
        return yield* Effect.fail(new Error("Arena battle cannot be stopped in its current state"))
      }
      yield* Effect.gen(function* () {
        const claimed = yield* promise(() => store.claimTransition(id, "running", "stopping")).pipe(
          Effect.catch((cause) =>
            promise(() => store.turn(id)).pipe(
              Effect.flatMap((latest) =>
                latest?.transitionTimestamps.stopping ? Effect.succeed(undefined) : Effect.fail(cause),
              ),
            ),
          ),
        )
        if (!claimed?.claimed) return
        // The battle's in-flight Stop-sensitive work picks up its deadline here.
        yield* signalTurnStopped(id)
        // The request acknowledges the claim, not shell shutdown. Cancellation can itself hang.
        yield* startStopWatchdog(store, id)
        environmentCopyStops.get(id)?.abort(new Error("Arena battle was stopped during environment setup"))
        const cancel = cancelWorkingRuns(store, id)
        const stopAgents = Effect.gen(function* () {
          yield* cancel
          yield* Effect.yieldNow
          // A Retry can enter SessionPrompt just after the first cancellation pass.
          yield* cancel
          const graceMs = stopSideGraceMs()
          const settled = yield* Effect.forEach(
            Object.values(turn.runIDs),
            (runID) => {
              const prompt = activePrompts.get(runID)
              return prompt ? timeCancel(store, id, runID, "cancelWaitMs", Deferred.await(prompt)) : Effect.void
            },
            { concurrency: 2, discard: true },
          ).pipe(Effect.timeoutOption(Duration.millis(graceMs)))
          if (Option.isSome(settled)) return
          // The watchdog runs outside the turn's work, which its recovery interrupts, this fiber included.
          yield* Effect.logWarning("Arena stop cut off a side that did not stop", { turnID: id, graceMs })
          yield* startStopWatchdog(store, id, 0)
        }).pipe(limitGit)
        yield* trackOperation(store, id, "stopping_agents", stopAgents).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("Arena stop cancellation failed", { turnID: id, cause }),
          ),
          Effect.interruptible,
          (cancellation) => forkTurnWork(id, cancellation),
        )
      }).pipe(Effect.uninterruptible)
      return yield* respond(store, turn.chatID)
    })

    const resolveStop = Effect.fn("Arena.resolveStop")(function* (
      id: string,
      selected: StopResolution,
      revision: number,
      options?: ResolveStopOptions,
    ) {
      const discard = selected === "discard"
      return yield* runDecision(
        id,
        resolveStopNow(id, selected, revision, options, discard ? undefined : submittedVote(options?.token)),
        discard,
      )
    })

    const resolveStopNow = Effect.fn("Arena.resolveStopNow")(function* (
      id: string,
      selected: StopResolution,
      revision: number,
      options?: Pick<ResolveStopOptions, "discardReason" | "discardReasonText">,
      castVote?: CastVote,
    ) {
      const store = yield* available()
      const turn = yield* promise(() => store.turn(id))
      if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${id}`))
      // A saved decision only has local cleanup left, which needs no account.
      if (!turn.resolution && startedByOtherAccount(turn)) return yield* Effect.fail(new ArenaOtherAccountError())
      if (revision !== (turn.decisionRevision ?? 0)) {
        return yield* Effect.fail(new Error("The battle changed before your choice was saved. Try again."))
      }
      if (turn.resolution) {
        if (needsDiscardCleanup(turn)) {
          yield* discardCommitted(store, turn._id, undefined)
        }
        return yield* respond(store, turn.chatID)
      }
      if (turn.pendingChoice) return yield* Effect.fail(new Error("Retry saving the accepted choice first"))
      const runs = yield* promise(() => store.runsForTurn(turn._id))
      // A battle at its vote is discarded here too.
      const open = selected === "discard" ? canDiscardBattle(turn, runs) : turn.state === "awaiting_stop_resolution"
      if (!open) return yield* Effect.fail(new Error("Arena stopped battle is not ready for resolution"))
      const resolved = stoppedResolution(selected)
      if (resolved.appliedSide) {
        const side = resolved.appliedSide
        const candidate = runs.find((run) => run.side === side)
        if (turn.transitionTimestamps.stopping && !candidate?.finalizedAt) {
          return yield* Effect.fail(new Error("Arena is still saving this contestant's changes"))
        }
        if (candidate?.applicability === "blocked") {
          return yield* Effect.fail(new Error("Arena side cannot be chosen because its environment setup failed"))
        }
        if (!hasCurrentResult(candidate)) {
          return yield* Effect.fail(new Error("Arena side cannot be chosen because its changes could not be saved"))
        }
        return yield* decide(store, turn, side, castVote)
      }

      const discardReason = options?.discardReason
      // The free-text reason only makes sense alongside "other"; a caller that skips the app's own
      // gate (a direct RPC, a future client) should not be able to attach it to another reason.
      const discardReasonText = discardReason === "other" ? options?.discardReasonText : undefined
      yield* discardCommitted(store, turn._id, undefined, { discardReason, discardReasonText })
      return yield* respond(store, turn.chatID)
    })

    const recordDiscard = (
      store: Store,
      turn: TurnDocument,
      expectedState: DiscardableState,
      models: Readonly<Record<Side, string>>,
      reveal: boolean,
      discardStage: DiscardStage,
      discardReason?: DiscardReason,
      discardReasonText?: string,
    ) =>
      promise(() =>
        saveChoice(store, turn, { vote: "discard", discardReason, discardReasonText, discardStage }, () =>
          store.recordResolution({
            turnID: turn._id,
            resolution: stoppedResolution("discard", reveal ? undefined : { revealed: false }),
            ...(reveal ? { models } : {}),
            expectedState,
            discardStage,
            ...(discardReason ? { discardReason } : {}),
            ...(discardReasonText ? { discardReasonText } : {}),
            at: new Date(),
          }),
        ),
      )

    const timeCancel = Effect.fnUntraced(function* <E, R>(
      store: Store,
      turnID: string,
      runID: string,
      field: "cancelMs" | "cancelWaitMs",
      work: Effect.Effect<void, E, R>,
    ) {
      const context = { turnID, runID, operation: "stopping_agents", timing: field }
      yield* Effect.logInfo("Arena side cancellation step started", context)
      const started = performance.now()
      yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const durationMs = Math.round(performance.now() - started)
            const outcome = Exit.isSuccess(exit)
              ? "completed"
              : Cause.hasInterruptsOnly(exit.cause)
                ? "interrupted"
                : "failed"
            yield* Effect.logInfo("Arena side cancellation step ended", { ...context, durationMs, outcome })
            yield* promise(() =>
              store.writeRun(
                { _id: runID, turnID },
                {
                  $inc: { [`finalizationTimings.${field}`]: durationMs },
                },
              ),
            ).pipe(Effect.ignore)
          }),
        ),
      )
    })

    /**
     * A reset run can still be entering the prompt runner during the first cancellation pass.
     */
    const cancelWorkingRuns = Effect.fn("Arena.cancelWorkingRuns")(function* (store: Store, turnID: string) {
      const runs = yield* promise(() => store.runsForTurn(turnID))
      yield* Effect.forEach(
        runs.filter((run) => run.runState === "pending"),
        (run) =>
          timeCancel(
            store,
            turnID,
            run._id,
            "cancelMs",
            cancelRun(run.worktree, SessionID.make(run.rootSessionID), { shells: true }),
          ).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      )
    })

    /**
     * Discards this process is recording or finishing, counted by turn. Archive finishes a discard
     * another request recorded only when none is in flight here, so it never repeats one that is
     * running and still ends one a crash cut off.
     */
    const discardsInFlight = new Map<string, number>()
    const holdingDiscard = <A, E, R>(turnID: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        discardsInFlight.set(turnID, (discardsInFlight.get(turnID) ?? 0) + 1)
        return effect
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const held = (discardsInFlight.get(turnID) ?? 1) - 1
            if (held > 0) discardsInFlight.set(turnID, held)
            else discardsInFlight.delete(turnID)
          }),
        ),
      )

    /** Remove a battle whose discard is recorded, leaving the checkout as it was. */
    const finishDiscard = Effect.fn("Arena.finishDiscard")(function* (
      store: Store,
      turn: TurnDocument,
      chat: ChatDocument,
    ) {
      // A stale retry must not touch an already released checkout or a newer battle in this chat.
      if (chat.status !== "battle_active" || chat.activeTurnID !== turn._id) return
      yield* abandonStoppedSaves(store, turn)
      if (isDiscardable(turn.state)) {
        yield* cancelStopWatchdog(turn._id)
        yield* recordBattleMetrics(store, turn._id).pipe(
          Effect.catchCause((cause) => Effect.logError("Arena battle metrics failed", { turnID: turn._id, cause })),
          Effect.forkIn(scope),
        )
        yield* promise(() => store.transitionTurn(turn._id, "discarding"))
      }
      if (turn.state !== "discarded" && turn.cleanup?.state !== "complete")
        yield* cleanup(store, turn, chat.repository.root)
      if (turn.state === "discarding") {
        const messages = yield* sessions
          .messages({ sessionID: SessionID.make(chat.canonicalSessionID) })
          .pipe(Effect.mapError(error))
        yield* recordCanonicalTranscript(store, chat._id, messages)
      }
      yield* releaseDiscardedTurn(store, turn, chat)
    })

    /**
     * Finish a discard the control plane already holds, or commit a new discard after archiving.
     * A previous process can leave a remote decision without its local write. Finish that
     * decision even if the battle has since resumed.
     */
    type DiscardDetails = Pick<TurnDocument, "discardReason" | "discardReasonText" | "discardStage">
    const discardCommitted = (
      store: Store,
      turnID: string,
      committed: Awaited<ReturnType<typeof resolvedPlacement>> | undefined,
      details: DiscardDetails = {},
    ) =>
      holdingDiscard(turnID, discardCommittedLoop(store, turnID, committed, details)).pipe(
        limitGit,
        // Re-project after the in-flight guard drops so a saved discard can be finished without restarting.
        Effect.onError(() => Effect.sync(() => store.changed({ turnID }))),
      )

    const discardCommittedLoop = Effect.fn("Arena.discardCommitted")(function* (
      store: Store,
      turnID: string,
      committed: Awaited<ReturnType<typeof resolvedPlacement>> | undefined,
      { discardReason, discardReasonText, discardStage: stageOverride }: DiscardDetails,
    ) {
      let revealed = committed
      const deadline = Date.now() + 30_000
      while (true) {
        const turn = yield* promise(() => store.turn(turnID))
        if (!turn) return yield* Effect.fail(new Error(`Arena turn not found: ${turnID}`))
        if (turn.resolution) {
          // An interrupted writer may have saved Discard without starting cleanup.
          if (!needsDiscardCleanup(turn) || (discardsInFlight.get(turnID) ?? 0) > 1) return undefined
          const chat = yield* promise(() => store.chat(turn.chatID))
          if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
          return yield* finishDiscard(store, turn, chat)
        }
        // Before the archives below, which would upload under this account.
        if (startedByOtherAccount(turn)) return yield* Effect.fail(new ArenaOtherAccountError())
        if (isStoppingBattle(turn)) {
          // Interrupt recovery before taking its lock, otherwise Discard waits behind the same Git work.
          yield* cancelStopWatchdog(turn._id)
          const outcome = yield* stopRecoveryLocks
            .withLock(turn._id)(
              Effect.gen(function* () {
                const latest = yield* promise(() => store.turn(turnID))
                if (!latest) return yield* Effect.fail(new Error(`Arena turn not found: ${turnID}`))
                if (latest.resolution) return { kind: "done" as const }
                if (
                  latest.state !== "stopping" &&
                  !(latest.state === "interrupted_recovery" && isStoppingBattle(latest))
                ) {
                  return { kind: "retry" as const }
                }
                const chat = yield* promise(() => store.chat(latest.chatID))
                if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${latest.chatID}`))
                environmentCopyStops.get(latest._id)?.abort(new Error("Arena battle was discarded while stopping"))
                yield* interruptTurnFibers(store, latest._id)
                yield* settleAbandonedRuns(store, latest, "stopped", "Arena battle was discarded")
                yield* ensureArchives(store, latest)
                revealed ??= yield* revealChoice(store, latest, {
                  vote: "discard",
                  discardReason,
                  discardReasonText,
                  discardStage: "stop",
                })
                if (!revealed) return { kind: "done" as const }
                if (revealed.decision !== "discard") {
                  return yield* Effect.fail(new Error(`Arena battle was already resolved as ${revealed.decision}`))
                }
                const reveal = yield* promise(() => anySideShowedOutput(store, latest._id))
                const recorded = yield* recordDiscard(
                  store,
                  latest,
                  latest.state,
                  revealed.models,
                  reveal,
                  "stop",
                  discardReason,
                  discardReasonText,
                )
                if (!recorded) return { kind: "done" as const }
                if (!recorded.recorded) return { kind: "retry" as const }
                if (reveal) yield* revealTelemetry(recorded.turn, revealed.metrics)
                else yield* releaseTelemetry(recorded.turn)
                return { kind: "finish" as const, turn: latest, chat }
              }),
            )
            .pipe(
              Effect.onError(() =>
                promise(() => store.turn(turnID)).pipe(
                  Effect.flatMap((latest) => resumeStopAfterDiscard(store, latest)),
                  Effect.ignore,
                ),
              ),
            )
          if (outcome.kind === "done") return undefined
          if (outcome.kind === "finish") return yield* finishDiscard(store, outcome.turn, outcome.chat)
          continue
        }
        if (isDiscardable(turn.state)) {
          const expectedState = turn.state
          const chat = yield* promise(() => store.chat(turn.chatID))
          if (!chat) return yield* Effect.fail(new Error(`Arena chat not found: ${turn.chatID}`))
          // A battle the engine lost while it ran reveals, as `abortUnresolved` does, and may have no
          // archive to read.
          const lost = expectedState === "finalization_failed" || expectedState === "interrupted_recovery"
          const runs = yield* promise(() => store.runsForTurn(turn._id))
          const savingAfterStop = turn.transitionTimestamps.stopping && runs.some((run) => !run.finalizedAt)
          if (!lost && !savingAfterStop) yield* ensureArchives(store, turn)
          const stage = stageOverride ?? discardStage(turn, runs)
          revealed ??= yield* revealChoice(store, turn, {
            vote: "discard",
            discardReason,
            discardReasonText,
            discardStage: stage,
          })
          if (!revealed) return undefined
          if (revealed.decision !== "discard") {
            if (lost) return yield* Effect.fail(new Error(`Arena battle was already resolved as ${revealed.decision}`))
            return yield* recordChoice(store, turn, revealed).pipe(Effect.asVoid)
          }
          const reveal = lost || (yield* promise(() => anySideShowedOutput(store, turn._id)))
          const recorded = yield* recordDiscard(
            store,
            turn,
            expectedState,
            revealed.models,
            reveal,
            stage,
            discardReason,
            discardReasonText,
          )
          if (!recorded) return undefined
          if (recorded.recorded) {
            if (reveal) yield* revealTelemetry(recorded.turn, revealed.metrics)
            else yield* releaseTelemetry(recorded.turn)
            if (lost) yield* settleAbandonedRuns(store, turn, "interrupted", "Arena battle was discarded")
            return yield* finishDiscard(store, turn, chat)
          }
        } else if (turn.state === "running") yield* admitStop(store, turn._id, true).pipe(Effect.ignore)
        else if (turn.state !== "finalizing") {
          return yield* Effect.fail(new Error(`Arena battle cannot be discarded in its current state: ${turn.state}`))
        }
        if (Date.now() >= deadline) {
          return yield* Effect.fail(new Error(`Arena turn did not settle before its discard: ${turn.state}`))
        }
        yield* Effect.sleep(Duration.millis(25))
      }
    })

    const archiveSession = Effect.fn("Arena.archiveSession")(function* (
      sessionID: string,
      options?: { onlyIfEmpty: true },
    ) {
      const store = yield* available()
      // Behind the creation lock for a draft, so a resolve still creating the chat is seen.
      const lookup = promise(() => store.chatForSession(sessionID))
      const found = yield* options?.onlyIfEmpty ? chatCreationLock(sessionID).withPermits(1)(lookup) : lookup
      if (!found) {
        if (!options?.onlyIfEmpty) return null
        // A first send that failed before its chat existed (the folder's Git could not be read,
        // say) leaves a session with no chat. No start can be waiting on it: a start names the
        // chat a resolve created. It is empty once the session holds no message of the user's.
        const messages = yield* sessions
          .messages({ sessionID: SessionID.make(sessionID) })
          .pipe(Effect.mapError(() => new Error("Arena could not verify the draft chat is empty")))
        if (activeNormalTurns.active(sessionID) || messages.some(({ info }) => info.role === "user")) {
          return yield* Effect.fail(new Error("Arena draft already has a turn"))
        }
        return null
      }
      // Share the admission lock: a lost start response can still commit a turn after a snapshot.
      return yield* turnStartLock(found._id).withPermits(1)(
        Effect.gen(function* () {
          if (options?.onlyIfEmpty) {
            const chat = yield* promise(() => store.chat(found._id))
            const turns = yield* promise(() => store.turnsForChat(found._id))
            const messages = yield* sessions
              .messages({ sessionID: SessionID.make(sessionID) })
              .pipe(Effect.mapError(error))
            if (
              !chat ||
              chat.activeTurnID ||
              turns.length ||
              activeNormalTurns.active(sessionID) ||
              messages.some(({ info }) => info.role === "user")
            ) {
              return yield* Effect.fail(new Error("Arena draft already has a turn"))
            }
          }
          archiving.add(found._id)
          return yield* archiveChat(store, found).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                archiving.delete(found._id)
              }),
            ),
          )
        }),
      )
    })

    /**
     * Git cannot run in the chat's checkout: eviction removed it, the folder is gone, or its Git is broken
     * and the folder is no repository of its own. Eviction removed the pairs before cleanup deleted the
     * checkout, and a chat evicted before it cleared their records still names them.
     */
    const checkoutGitless = Effect.fnUntraced(function* (chat: ChatDocument) {
      if (chat.checkoutEvicted) return true
      const located = yield* Effect.exit(git.run(["rev-parse", "--show-toplevel"], { cwd: chat.repository.root }))
      return (
        Exit.isFailure(located) ||
        located.value.exitCode !== 0 ||
        directoryIdentity(located.value.text().trim()) !== directoryIdentity(chat.repository.root)
      )
    })

    const archiveChat = Effect.fn("Arena.archiveChat")(function* (store: Store, found: ChatDocument) {
      let chat: ChatDocument = (yield* promise(() => store.chat(found._id))) ?? found
      const archivedChatID = chat._id
      if (chat.status === "archived") return yield* respond(store, chat._id)
      // Decided before anything is taken, so no step fails for Git after another has removed something.
      const gitless = yield* checkoutGitless(chat)

      const deadline = Date.now() + 30_000
      while (chat.activeTurnID) {
        const turn = yield* promise(() => store.turn(chat.activeTurnID!))
        if (!turn) return yield* Effect.fail(new Error(`Arena active turn not found: ${chat.activeTurnID}`))

        if (turn.pendingChoice || needsDiscardCleanup(turn)) {
          yield* retryResolutionImpl(turn._id)
        } else if (turn.state === "running") {
          yield* stop(turn._id).pipe(Effect.ignore)
        } else if (turn.state === "stopping") {
          yield* cancelWorkingRuns(store, turn._id)
        } else if (turn.state === "awaiting_vote" || turn.state === "awaiting_stop_resolution") {
          const turnID = turn._id
          yield* runDecision(
            turnID,
            Effect.gen(function* () {
              const current = yield* promise(() => store.turn(turnID))
              if (
                current &&
                !current.pendingChoice &&
                (current.state === "awaiting_vote" || current.state === "awaiting_stop_resolution")
              ) {
                yield* discardCommitted(store, turnID, undefined, { discardStage: "archive" })
              }
              return yield* respond(store, archivedChatID)
            }),
          )
        } else if (
          turn.state === "creation_failed" ||
          turn.state === "finalization_failed" ||
          turn.state === "interrupted_recovery"
        ) {
          if (recoveringSaves.has(turn._id)) {
            yield* cancelStopWatchdog(turn._id)
            yield* interruptTurnFibers(store, turn._id)
            const latest = yield* promise(() => store.turn(turn._id))
            if (latest?.state !== turn.state) continue
          }
          yield* abortUnresolved(store, turn, turn.state, chat, "Arena workspace was archived before resolution")
        } else if (
          turn.state === "application_failed" ||
          turn.state === "canonicalization_failed" ||
          turn.state === "complete" ||
          turn.state === "discarded"
        ) {
          break
        } else if (turn.state === "cleanup_pending" && failedCleanups.has(chat._id)) {
          // A cleanup that failed and waits to try again (the project folder is gone) never settles,
          // so the archive takes what it left. Its next try waits for the archive, and ends once the
          // chat is archived. One still running is waited for.
          break
        } else if (unrecovered.has(chat._id) && !backgroundApplies.has(chat._id) && !recoveryTries.has(chat._id)) {
          // Nothing runs in a chat recovery could not recover, so a turn it left between two steps never
          // settles either. The archive takes it as it is, and no try starts under it.
          // The checkout and the snapshot refs of an apply a quit cut off stay as they are: putting the
          // snapshot back resets and cleans the whole checkout, which loses what the developer did since.
          break
        }

        chat = (yield* promise(() => store.chat(archivedChatID))) ?? chat
        if (!chat.activeTurnID) break
        if (Date.now() >= deadline) {
          return yield* Effect.fail(new Error(`Arena turn did not settle before workspace archive: ${turn.state}`))
        }
        yield* Effect.sleep(Duration.millis(25))
      }

      // A spare still being built or a worktree still being released would race the removals below.
      yield* endSlotWork(chat._id)
      const turns = yield* promise(() => store.turnsForChat(chat._id))
      const runs = (yield* Effect.forEach(turns, (turn) => promise(() => store.runsForTurn(turn._id)), {
        concurrency: 4,
      })).flat()
      // The winner of a turn archive took unfinished goes last: an archive that fails before it leaves the
      // winner as the turn's cleanup needs it, and the cleanup's tries go on (`failedCleanups`). Its
      // sessions go once the chat is archived: a Retry after an archive that failed copies its transcript
      // from them (`graft`).
      const unfinished = turns.find((turn) => turn._id === chat.activeTurnID)
      const unfinishedWinner = (run: RunDocument) =>
        run.turnID === unfinished?._id && run.side === unfinished.appliedSide
      yield* Effect.forEach(
        runs
          .filter((run) => !run.worktreeRemovedAt)
          .sort((a, b) => Number(unfinishedWinner(a)) - Number(unfinishedWinner(b))),
        (run) =>
          Effect.gen(function* () {
            const stopped = yield* stopRunServices(store, run)
            const failures = stopped.filter((record) => record.status === "failed" || !record.verified)
            if (failures.length > 0) {
              return yield* Effect.fail(new Error(`Arena could not stop services for archived run ${run._id}`))
            }
            yield* removeStoppedRun(store, chat, run, { gitless, keepSessions: unfinishedWinner(run) })
          }),
        { concurrency: 1, discard: true },
      )

      const warmSlots = unusedWarmSlots(warmRecordsOf(chat, turns), runs)
      const warmPaths = new Set(warmSlots.map((slot) => slot.directory))
      yield* withRepositoryMutation(
        chat.canonicalCheckout?.commonGitDir ?? chat.repository.root,
        Effect.forEach(
          warmPaths,
          (directory) =>
            forgetSlot(directory).pipe(
              Effect.andThen(
                gitless
                  ? Effect.void
                  : inDirectory(chat.repository.root, worktrees.remove({ directory, keepBranch: false })),
              ),
              Effect.mapError(error),
            ),
          { concurrency: 1, discard: true },
        ),
      )
      yield* Effect.forEach(
        turns.filter((turn) => turn.warmPreparation),
        (turn) =>
          promise(() =>
            store.updateTurn(turn._id, {
              warmPreparation: {
                ...turn.warmPreparation!,
                state: "failed",
                error: "Arena workspace archived",
              },
            }),
          ),
        { concurrency: 4, discard: true },
      )
      yield* disposeWarmSessions(warmSlots.map((slot) => slot.forkedSessionID))
      // Released worktrees nobody adopted yet, the spare, and anything else under the chat, deleted
      // before the archive answers: the engine can stop right after, taking a background delete with it.
      yield* retireSlotPool(store, chat, { wait: true })
      yield* promise(() =>
        store.updateChat(
          { _id: chat._id },
          {
            $set: { status: "archived", updatedAt: new Date() },
            $unset: {
              activeTurnID: "",
              retainedWinner: "",
              warmGeneration: "",
              initialWarmPreparation: "",
              blockedReason: "",
              trunkConflicts: "",
            },
          },
        ),
      )
      yield* Effect.forEach(runs.filter(unfinishedWinner), disposeRetainedSessions, { discard: true })
      // Archive took everything recovery would have, so the chat has nothing left to recover.
      unrecovered.delete(chat._id)
      recoveryTriedAt.delete(chat._id)
      return yield* respond(store, chat._id)
    })

    /**
     * Give an archived chat back when its workspace or agent is unarchived. Archive took every
     * worktree the chat had, so the chat returns as an environment release leaves one: ready, with
     * no warm record, and its next send builds a pair from nothing. The records archive marked
     * failed name worktrees that are gone, and the app reads a failed one as a failed next battle.
     */
    const unarchiveSession = Effect.fn("Arena.unarchiveSession")(function* (sessionID: string) {
      const store = yield* available()
      const found = yield* promise(() => store.chatForSession(sessionID))
      if (!found) return null
      return yield* turnStartLock(found._id).withPermits(1)(
        Effect.gen(function* () {
          const chat = (yield* promise(() => store.chat(found._id))) ?? found
          if (chat.status !== "archived") return yield* respond(store, chat._id)
          const turns = yield* promise(() => store.turnsForChat(chat._id))
          for (const { generation } of warmRecordsOf(chat, turns)) distrustWarmPair(store, chat._id, generation)
          for (const turn of turns.filter((candidate) => candidate.warmPreparation)) {
            yield* writeWarmRecord(store, { kind: "turn", turn }, undefined)
          }
          yield* promise(() => store.updateChat({ _id: chat._id, status: "archived" }, { $set: { status: "ready" } }))
          // The checkout may have moved, gained conflicts, or gone while the chat was archived.
          const restored = yield* promise(() => store.chat(chat._id))
          if (restored) yield* reconcileCanonicalAvailability(store, restored, { recordBranch: true })
          return yield* respond(store, chat._id)
        }),
      )
    })

    const stream = (rawSessionID: string, turnID?: string, rawUserID?: string) =>
      Effect.gen(function* () {
        const store = yield* available()
        // Initialize a new chat while the HTTP request's instance scope is still open.
        // Cold configuration acquisition cannot outlive that scope in the response body.
        const chat = yield* promise(() => store.chatForSession(rawSessionID))
        if (!chat) {
          if (!turnID) {
            const info = yield* sessions.get(SessionID.make(rawSessionID)).pipe(Effect.mapError(error))
            const repository = yield* git.run(["rev-parse", "--is-inside-work-tree"], {
              cwd: info.directory,
              env: { LC_ALL: "C" },
            })
            // Ordinary chats need no Git. Only an absent battle may end its watch quietly;
            // an existing battle must still report failures if its repository disappears.
            if (repository.exitCode === 128 && repository.stderr.toString().includes("not a git repository"))
              return Stream.succeed({
                kind: "reset",
                code: "not_battle_repository",
                reason: "No battle repository",
              } satisfies ArenaStreamFrame)
          }
          yield* ensureChat(rawSessionID, rawUserID)
        } else {
          yield* claimOwnership(store, chat, rawSessionID, accountID(rawUserID))
          yield* reconcileCanonicalAvailability(store, chat)
          yield* reconcileRewoundTurns(store, chat._id)
          // A subscribe is the app's way of asking what is true now, so it re-reads the checkout
          // for both conflict callouts, not just the trunk's. A parked promotion clears when the
          // markers go, and nothing writes when they do -- so without this the callout would
          // stand over a resolved checkout until the session was attached again.
          yield* resumeResolvedPromotion(store, chat)
          yield* warmInitialPair(store, chat)
        }
        if (!recorder) return yield* Effect.fail(new Error("Arena recorder unavailable"))
        const live = recorder.live
        const read = (full: boolean, found?: (turnID: string | undefined) => void) =>
          Effect.gen(function* () {
            const chat = yield* promise(() => store.chatForSession(rawSessionID))
            if (!chat) return yield* Effect.fail(new Error("Arena chat unavailable"))
            // The check loads the whole canonical transcript, and a chat waiting for its rating
            // would load it on every wake. A turn's end settles its rating (`reconcileNormalTurn`),
            // so only a rating a stopped engine left needs it, and the subscribe's full read finds that.
            if (full) yield* recoverInterruptedSingleAgentRating(store, chat.canonicalSessionID)
            const current = yield* promise(() =>
              turnID
                ? store.snapshotTurn(turnID, Number.MAX_SAFE_INTEGER)
                : store.snapshot(chat._id, Number.MAX_SAFE_INTEGER),
            )
            // A fork shows the battles it copied from the chat it was forked from (`inheritTurns`).
            if (
              current.chat._id !== chat._id &&
              !(yield* promise(() => store.inheritedHistory(chat.canonicalSessionID))).some(
                (turn) => turn._id === turnID,
              )
            )
              return yield* Effect.fail(new Error("Arena turn does not belong to this session"))
            // Before the slow part: the stream then holds only this turn's changes while the threads load.
            found?.(current.turn?._id)
            return yield* projectSnapshot(current, full ? -1 : 0, { controlsOnly: !full, discoverServices: false })
          })
        // The branch answer the poll last ran a full inspection for. Boxed, because a detached
        // checkout answers `undefined`.
        let inspectedBranch: { readonly branch: string | undefined } | undefined
        const discover = Effect.gen(function* () {
          const chat = yield* promise(() => store.chatForSession(rawSessionID))
          if (!chat) return false
          // Filesystem repairs have no Store event. Check only blocked chats here;
          // recovery publishes a control change without rereading transcripts.
          if (chat.status === "blocked") {
            yield* reconcileCanonicalAvailability(store, chat)
            return false
          }
          // Cutting or switching a branch has no Store event either, and the app subscribes once
          // and then listens, so nothing else would re-read the checkout while the chat sits
          // ready. The branch comes from the HEAD file, with Git only when the file cannot tell; the
          // full inspection runs only when that answer stops matching what the chat recorded.
          if (chat.status === "ready") {
            const branch = yield* withGit(readCanonicalBranch(chat.repository.root)).pipe(Effect.mapError(error))
            if (branch === chat.canonicalCheckout?.branch) {
              inspectedBranch = undefined
              return false
            }
            // A head that moved with the branch (another chat's vote switched and committed) is not
            // recorded here, so the answer keeps disagreeing until this chat's next turn. Inspect
            // once per answer, not once a second for as long as the chat stays open.
            if (inspectedBranch && inspectedBranch.branch === branch) return false
            inspectedBranch = { branch }
            yield* reconcileCanonicalAvailability(store, chat)
            return true
          }
          if (chat.status !== "battle_active") return false
          const runs = yield* promise(() => store.runsForTurn(turnID ?? chat.activeTurnID ?? ""))
          // One read of the process table for both runs, and for every other stream discovering now.
          const adapter = sharedProcessTable()
          let changed = false
          for (const run of runs) {
            if (run.worktreeRemovedAt) continue
            const services = yield* discoverRunServices(run, adapter)
            if (sameServices(services, run.services)) continue
            changed = true
            yield* promise(() => store.updateRun(run._id, { services }))
          }
          return changed
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Arena stream service discovery failed", { cause }).pipe(Effect.as(false)),
          ),
        )
        const observedChat = yield* promise(() => store.chatForSession(rawSessionID))
        if (!observedChat) return yield* Effect.fail(new Error("Arena chat unavailable"))
        const frames = createArenaStream({
          chatID: observedChat._id,
          live,
          read,
          discover,
          onChange: (listener) => store.onChange(listener, observedChat._id),
        })
        return frames.pipe(Stream.onStart(watchChat(observedChat._id)), Stream.ensuring(unwatchChat(observedChat._id)))
      })

    const recordFork = Effect.fn("Arena.recordFork")(function* (input: {
      readonly sessionID: string
      readonly sourceSessionID: string
      readonly messages: ReadonlyMap<string, string>
    }) {
      if (input.messages.size === 0) return
      const store = yield* available()
      const source = yield* sessions
        .messages({ sessionID: SessionID.make(input.sourceSessionID) })
        .pipe(Effect.mapError(error))
      const copied = source.filter((message) => input.messages.has(message.info.id))
      yield* promise(() =>
        store.recordForkLineage({
          _id: input.sessionID,
          sourceSessionID: input.sourceSessionID,
          messages: Object.fromEntries(input.messages),
          ...(copied.length > 0
            ? { throughTime: Math.max(...copied.map((message) => message.info.time.created)) }
            : {}),
          createdAt: new Date(),
        }),
      )
    })

    return Service.of({
      activity,
      stream: (sessionID, turnID, userID) => forChat({ sessionID }, stream(sessionID, turnID, userID)),
      session: (sessionID, userID) =>
        forChat({ sessionID }, ensureChat(sessionID, userID)).pipe(Effect.mapError(error)),
      recordFork: (input) => recordFork(input).pipe(Effect.mapError(error)),
      archiveSession: (sessionID, options) => archiveSession(sessionID, options).pipe(Effect.mapError(error)),
      unarchiveSession,
      inspectCheckout,
      prepareCheckout,
      releaseCheckout,
      trimEnvironments,
      removeOrphanPools,
      prewarmProject,
      snapshot: (chatID, afterSequence) => forChat({ chatID }, snapshot(chatID, afterSequence)),
      turn: (turnID, afterSequence) => forChat({ turnID }, turnSnapshot(turnID, afterSequence)),
      runPart,
      diff: comparisonDiff,
      fileDiff: comparisonFileDiff,
      inspect,
      inspectTree,
      inspectFile,
      replyPermission,
      setAutoAccept,
      replyQuestion,
      rejectQuestion,
      beginNormalTurn: (input) => forChat({ sessionID: input.sessionID }, beginNormalTurn(input)),
      recordNormalTurn,
      stopNormalTurn,
      releaseStoppedWork,
      requireRecovered,
      expandPrompt,
      beginCompaction,
      recordRevert,
      singleAgentVote,
      startTurn: (chatID, ...rest) => forChat({ chatID }, startTurn(chatID, ...rest)),
      reply: (turnID, ...rest) => forChat({ turnID }, reply(turnID, ...rest)),
      interruptSteer: (runID, expectedMessageID) =>
        interruptSteer(runID, expectedMessageID).pipe(Effect.mapError(error)),
      discardSteer,
      retryBattle: (turnID) => forChat({ turnID }, retryBattle(turnID)),
      vote: (turnID, ...rest) =>
        forChat({ turnID }, vote(turnID, ...rest)).pipe(Effect.mapError(error)),
      recordReview,
      retryResolution: (turnID, ...rest) => forChat({ turnID }, retryResolution(turnID, ...rest)),
      retryComparison,
      stop: (turnID) => forChat({ turnID }, stop(turnID)).pipe(Effect.mapError(error)),
      resolveStop: (turnID, resolution, revision, options) =>
        forChat({ turnID }, resolveStop(turnID, resolution, revision, options)).pipe(Effect.mapError(error)),
    })
  }),
)

function sampleProfiles() {
  // The control plane owns the pool; the desktop hashes only the routing contract version.
  return ["control-plane-assignments-v1"]
}
function parseNumstat(text: string) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      const [rawAdditions, rawDeletions, ...rawPath] = line.split("\t")
      const path = rawPath.join("\t")
      if (!rawAdditions || !rawDeletions || !path) return []
      const binary = rawAdditions === "-" || rawDeletions === "-"
      return [
        {
          path,
          additions: binary ? 0 : Number.parseInt(rawAdditions, 10) || 0,
          deletions: binary ? 0 : Number.parseInt(rawDeletions, 10) || 0,
          binary,
        },
      ]
    })
}

function parseStatus(text: string) {
  return text.split("\0").flatMap((item) => {
    if (item.length < 4) return []
    const code = item.slice(0, 2)
    const file = item.slice(3)
    if (!file) return []
    const status =
      code === "??"
        ? "added"
        : code.includes("U")
          ? "modified"
          : code.includes("A") && !code.includes("D")
            ? "added"
            : code.includes("D") && !code.includes("A")
              ? "deleted"
              : "modified"
    return [{ code, file, status }]
  })
}

export * as ArenaService from "./service"
