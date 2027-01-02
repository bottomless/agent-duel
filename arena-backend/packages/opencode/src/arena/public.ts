import { confirmedBattleLimit } from "./spending-limit"
import { Schema } from "effect"
import { basename } from "path"
import {
  canAcceptFailed,
  canDiscardBattle,
  isStoppingBattle,
  canResumeBattle,
  canRetryBattle,
  canTie,
  canChooseWhileWaiting,
  canVote,
  hasCurrentResult,
  identitiesRevealed,
  INTERRUPTED_RUN_MESSAGE,
  FILE_IN_USE_MESSAGE,
  RESULT_NOT_SAVED_MESSAGE,
  SIDE_FILES_DELETED_MESSAGE,
  type Resolution,
  type Side,
} from "./domain"
import { ArenaDiskSpace } from "./disk-space"
import { ArenaGitCorruption } from "./git-corruption"
import { ArenaActiveOperation } from "./operation-tracker"
import type { BattleSnapshot, HiddenAssignment, RunDocument, SingleAgentRatingDocument } from "./records"
import { ArenaSchema } from "./schema"
import { ArenaResponseRecovery } from "./response-recovery"
import {
  contentFilterMessage,
  providerUnavailableMessage,
  conversationBlockedMessage,
  requestTooLargeMessage,
  runAuthMessage,
  runPaymentMessage,
} from "@agent-duel/arena-service/request-error"
import { arenaCredentials } from "./credentials"
import { pauseSpans } from "./user-wait"

export type PublicIdentity = {
  readonly name: string
}

type PublicUserWait = {
  readonly startedAt: Date
  /** Absent while the run still waits. */
  readonly endedAt?: Date
}

type PublicCopyOmission = {
  readonly relativePath: string
  readonly omissionReason?: string
}

type PublicTransition = {
  readonly id: string
  readonly previousWinningRunID: string
  readonly stoppedCommands: readonly {
    readonly command: string
    readonly relativeCwd: string
    readonly status: "stopped" | "already_absent" | "failed"
    readonly verified: boolean
    readonly listeners?: readonly { readonly alias?: string }[]
    readonly error?: string
  }[]
  readonly copyOmissions: readonly PublicCopyOmission[]
  readonly summary: {
    readonly commandsStopped: number
    readonly commandsAlreadyAbsent: number
    readonly stopFailures: number
    readonly listenersReleased: number
    readonly pathsOmitted: number
  }
  readonly createdAt: Date
}

export type PublicRun = {
  readonly id: string
  readonly side: Side
  readonly sessionID: string
  readonly descendantSessionIDs: readonly string[]
  readonly worktree: string
  readonly worktreeName: string
  readonly branchAtRun?: string
  readonly worktreeActive: boolean
  readonly copyOmissions?: readonly PublicCopyOmission[]
  readonly portAliases?: RunDocument["portAliases"]
  readonly services?: readonly {
    readonly kind?: "owned_process"
    readonly command: string
    readonly relativeCwd: string
    readonly listeners: readonly { readonly port: number; readonly alias?: string }[]
    readonly proxyRoutes: readonly {
      readonly hostname: string
      readonly url?: string
      readonly port?: number
      readonly alias?: string
      readonly active: boolean
    }[]
  }[]
  readonly retention?: RunDocument["retention"]
  readonly spendingEnded?: true
  readonly runState: RunDocument["runState"]
  readonly error?: string
  readonly startedAt?: Date
  readonly firstEventAt?: Date
  readonly lastEventAt?: Date
  readonly completedAt?: Date
  readonly durationMs: number | null
  readonly priorDurationMs?: number
  /** When the run waited for the user or the machine slept, oldest first; see `pauseSpans`. */
  readonly userWaits?: readonly PublicUserWait[]
  readonly promptMessageID?: string
  readonly diff?: RunDocument["diff"]
  /** The files in conflict in a merge the side left open, once its result is saved. */
  readonly unmergedPaths?: readonly string[]
  readonly finalCommit?: string
  readonly blockedPublishing?: NonNullable<RunDocument["blockedPublishing"]>
  readonly pushChoice?: { actions?: { args: string[]; branches: string[] }[]; branch: string; branches?: string[]; id: string; pullRequest?: { head: string; base?: string; draft?: boolean } }
  readonly finalTree?: string
  readonly permanentRef?: string
  readonly selectable: boolean
  readonly applicable: boolean
  /** The voter may accept this failed run's work anyway; see `canAcceptFailed`. */
  readonly canAcceptFailed: boolean
  readonly identity?: PublicIdentity
  readonly messages?: readonly unknown[]
  readonly parts?: Readonly<Record<string, readonly unknown[]>>
  readonly status?: unknown
  readonly permissions?: readonly unknown[]
  readonly questions?: readonly unknown[]
}

/** A settled run waits on nothing: a request Core withdrew without an event ends with the run. */
function userWaits(run: RunDocument): PublicUserWait[] {
  const spans = pauseSpans(run, run.runState === "pending" ? undefined : run.completedAt)
  return spans.map((span) => ({
    startedAt: new Date(span.start),
    ...(span.end === null ? {} : { endedAt: new Date(span.end) }),
  }))
}

function identity(assignment: HiddenAssignment): PublicIdentity {
  if (!assignment.model) throw new Error("Arena contestant identity was not revealed")
  return { name: assignment.model }
}

const MEDIUM_IDENTITY: PublicIdentity = { name: "GPT Luna 5.6 Xhigh" }

function singleAgent(rating: SingleAgentRatingDocument) {
  const modelSize = rating.modelSize ?? "frontier"
  const medium = modelSize === "medium"
  let revealedIdentity: PublicIdentity | undefined
  if (medium) revealedIdentity = MEDIUM_IDENTITY
  else if (rating.vote) revealedIdentity = identity(rating.assignment)
  return {
    id: rating._id,
    modelSize,
    ratingRequired: rating.modelSize === "frontier" && rating.vote === undefined && rating.stoppedAt === undefined,
    completed: rating.completedAt !== undefined,
    stopped: rating.stoppedAt !== undefined,
    revealed: medium || rating.vote !== undefined,
    ...(revealedIdentity ? { identity: revealedIdentity } : {}),
    ...(rating.vote ? { vote: rating.vote } : {}),
  }
}

/**
 * A single-agent turn under its prompt, so the chat can head the answer: Medium by its model, a
 * frontier model only once its rating revealed it. An unrated frontier turn names no model.
 */
function singleAgentTurn(rating: SingleAgentRatingDocument) {
  const modelSize = rating.modelSize ?? "frontier"
  let revealed: PublicIdentity | undefined
  if (modelSize === "medium") revealed = MEDIUM_IDENTITY
  else if (rating.vote && rating.assignment.model) revealed = { name: rating.assignment.model }
  return {
    messageID: rating.messageID,
    ...(rating.clientMessageID ? { clientMessageID: rating.clientMessageID } : {}),
    modelSize,
    ...(revealed ? { identity: revealed } : {}),
  }
}

function resolution(value: Resolution): Resolution {
  if (value.kind !== "stopped") return value
  return {
    kind: value.kind,
    resolution: value.resolution,
    ...(value.appliedSide === "a" || value.appliedSide === "b" ? { appliedSide: value.appliedSide } : {}),
  }
}

function copyOmissions(values: RunDocument["copyOmissions"]): readonly PublicCopyOmission[] | undefined {
  if (!values) return undefined
  return values.map(({ relativePath, omissionReason }) => ({
    relativePath: safeRelativePath(relativePath),
    ...(omissionReason ? { omissionReason } : {}),
  }))
}

function safeRelativePath(value: string): string {
  const normalized = value.replaceAll("\\", "/")
  if (normalized.startsWith("/") || normalized === ".." || normalized.startsWith("../")) return "<path>"
  return normalized || "."
}

function transition(value: NonNullable<NonNullable<BattleSnapshot["turn"]>["transitionEvent"]>): PublicTransition {
  const summary = {
    commandsStopped: value.stoppedCommands.filter((command) => command.status === "stopped").length,
    commandsAlreadyAbsent: value.stoppedCommands.filter((command) => command.status === "already_absent").length,
    stopFailures: value.stoppedCommands.filter((command) => command.status === "failed").length,
    listenersReleased: value.stoppedCommands
      .filter((command) => command.status === "stopped" && command.verified)
      .reduce((total, command) => total + (command.listeners?.length ?? 0), 0),
    pathsOmitted: value.copyOmissions.length,
  }
  return {
    id: value.id,
    previousWinningRunID: value.previousWinningRunID,
    stoppedCommands: value.stoppedCommands.map((command) => ({
      command: command.command,
      relativeCwd: command.relativeCwd,
      status: command.status,
      verified: command.verified,
      ...(command.listeners?.length
        ? { listeners: command.listeners.map((listener) => ({ ...(listener.alias ? { alias: listener.alias } : {}) })) }
        : {}),
      ...(command.error ? { error: command.error } : {}),
    })),
    copyOmissions: value.copyOmissions.map(({ relativePath, omissionReason }) => ({
      relativePath: safeRelativePath(relativePath),
      ...(omissionReason ? { omissionReason } : {}),
    })),
    summary,
    createdAt: value.createdAt,
  }
}

const omitted = Symbol("arena-json-omitted")

function normalize(value: unknown, ancestors: WeakSet<object>): unknown | typeof omitted {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "bigint") return value.toString()
  if (["undefined", "function", "symbol"].includes(typeof value)) return omitted
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value !== "object") return omitted
  if (ancestors.has(value)) return omitted
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, index) => {
        try {
          const item = normalize(value[index], ancestors)
          return item === omitted ? null : item
        } catch {
          return null
        }
      })
    }
    return Object.fromEntries(
      Object.keys(value).flatMap((key) => {
        try {
          const item = normalize((value as Record<string, unknown>)[key], ancestors)
          return item === omitted ? [] : ([[key, item]] as const)
        } catch {
          return []
        }
      }),
    )
  } catch {
    return omitted
  } finally {
    ancestors.delete(value)
  }
}

export function jsonValue(value: unknown): unknown {
  try {
    const normalized = normalize(value, new WeakSet())
    return normalized === omitted ? null : normalized
  } catch {
    return null
  }
}

export function parseSnapshot(value: unknown): ArenaSchema.Snapshot {
  return Schema.decodeUnknownSync(ArenaSchema.Snapshot)(value)
}

const ACTIVE_TURN_STATES = new Set([
  "creating",
  "worktrees_ready",
  "running",
  "early_selected",
  "applying",
  "canonicalizing",
  "cleanup_pending",
])

/** Why a save failed, where the voter can act on it. Its other diagnostics stay out of the panes. */
function saveErrorMessage(detail: string) {
  if (detail.includes(SIDE_FILES_DELETED_MESSAGE)) return SIDE_FILES_DELETED_MESSAGE
  const inUse = FILE_IN_USE_MESSAGE.exec(detail)
  if (inUse) return inUse[0]
  if (ArenaDiskSpace.isDiskFull(detail)) {
    return "The disk filled up while saving this side’s changes. Free some space and try again."
  }
  if (ArenaGitCorruption.isCorruption(detail)) {
    return "Git found damaged data while saving this side’s changes. Back up your changes and run git fsck. If this keeps happening, check your disk and memory."
  }
  if (detail.includes("Git timed out while ")) return "Git timed out before this side’s changes could be saved."
  if (ArenaGitCorruption.isTransferFailure(detail)) return ArenaGitCorruption.transferMessage
  return undefined
}

const changesNotSavedMessage = "This side’s changes could not be saved."

function runErrorMessage(run: RunDocument, revealed: boolean, byok: boolean) {
  const message = run.error
  // Older runs persisted Effect's stack with the timeout. Never echo arbitrary diagnostic text
  // from it into the blind view (or the revealed history).
  const saveFailed = message?.startsWith(RESULT_NOT_SAVED_MESSAGE)
  const saveError = saveFailed ? saveErrorMessage(message!) : undefined
  const own = saveFailed ? run.errorBeforeSave : undefined
  if (saveError && own === undefined) return saveError
  if (run.runState === "interrupted") return INTERRUPTED_RUN_MESSAGE
  if (!message) return undefined
  // Written with the saved result. This error outlives a later save, by a restart, and a failure
  // after the save, of the transcripts. A date from before this attempt is an earlier result's.
  const saved = (run.refVerifiedAt ?? 0) > (run.startedAt ?? 0)
  // Only the save failed (as in `retryAction`), so the blind view does not say the contestant did.
  if (saveFailed && own === undefined && run.failure === undefined && !revealed) {
    return saved ? "Something went wrong while saving this side’s result." : changesNotSavedMessage
  }
  const runError = ownErrorMessage(own ?? message, revealed, byok)
  if (own === undefined || saved) return runError
  const ended = runError.replace(" Completed work has been preserved.", "")
  return `${ended}${/[.!?]$/.test(ended) ? "" : "."} ${saveError ?? changesNotSavedMessage}`
}

function ownErrorMessage(message: string, revealed: boolean, byok: boolean) {
  // This refusal can distinguish providers while the vote is still blind.
  if (message.includes(conversationBlockedMessage))
    return revealed ? conversationBlockedMessage : "Contestant run failed"
  if (message.split("\n").includes(contentFilterMessage)) return contentFilterMessage
  for (const safe of [
    ArenaResponseRecovery.EXHAUSTED,
    ArenaResponseRecovery.IDLE_EXHAUSTED,
    ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED,
    providerUnavailableMessage,
    requestTooLargeMessage,
    ArenaResponseRecovery.COMPACTION_EMPTY,
    SIDE_FILES_DELETED_MESSAGE,
  ]) {
    if (message.includes(safe)) return safe
  }
  return (
    runPaymentMessage(message) ??
    (byok ? runAuthMessage(message) : undefined) ??
    (revealed ? message : "Contestant run failed")
  )
}

export function project(snapshot: BattleSnapshot, decision?: "submitting" | "retry_discard") {
  const submitting = decision === "submitting"
  const turn = snapshot.turn
  const deciding = submitting || !!turn?.pendingChoice
  const spendingLimit = turn && confirmedBattleLimit(turn)
  const followUpTargetLimit = !spendingLimit ? turn?.followUpTargetLimit : undefined
  const revealed = identitiesRevealed(turn?.resolution)
  const byok = arenaCredentials()?.mode === "byok"
  // Progress is stored on the turn, so it can hold a step name from an older or newer build. The
  // snapshot schema accepts only this build's names, and one unknown name would fail the snapshot.
  const stopping = turn !== undefined && isStoppingBattle(turn)
  const showActiveOperations = turn !== undefined && (stopping || ACTIVE_TURN_STATES.has(turn.state))
  const operationProgress = turn?.operationProgress?.filter(
    (entry) =>
      ArenaActiveOperation.includes(entry.operation) &&
      (entry.state !== "running" || (showActiveOperations && turn.activeOperations?.includes(entry.operation))),
  )
  const selected = turn?.appliedSide ? snapshot.runs.find((run) => run.side === turn.appliedSide) : undefined
  const trunkBranch = snapshot.chat.canonicalCheckout?.branch ?? snapshot.chat.arenaBranch
  const retained = snapshot.chat.retainedWinner
    ? snapshot.runs.find((run) => run._id === snapshot.chat.retainedWinner?.runID)
    : undefined
  // Before its first turn, a chat holds the pair that turn will use.
  const warm = turn ? turn.warmPreparation : snapshot.chat.initialWarmPreparation
  const projection = {
    chat: {
      id: snapshot.chat._id,
      status: snapshot.chat.status,
      canonicalSessionID: snapshot.chat.canonicalSessionID,
      canonicalSHA: snapshot.chat.currentCanonicalSHA,
      shellStops: snapshot.chat.shellStops
        ?.filter((stop) => stop.sessionID === snapshot.chat.canonicalSessionID)
        .map(({ startedAt, stoppedAt }) => ({ startedAt, stoppedAt })),
      ...(snapshot.chat.blockedReason ? { blockedReason: snapshot.chat.blockedReason } : {}),
      ...(snapshot.chat.trunkConflicts?.length ? { trunkConflicts: snapshot.chat.trunkConflicts } : {}),
      trunk: {
        worktreeName: basename(snapshot.chat.repository.root),
        ...(trunkBranch ? { branch: trunkBranch } : {}),
      },
      ...(snapshot.chat.activeTurnID ? { activeTurnID: snapshot.chat.activeTurnID } : {}),
    },
    environment: {
      ...(retained && snapshot.chat.retainedWinner
        ? {
            retainedWinner: {
              runID: retained._id,
              side: retained.side,
              worktreeName: retained.worktreeName ?? basename(retained.worktree),
              ...(retained.branchAtRun ? { branch: retained.branchAtRun } : {}),
              state: snapshot.chat.retainedWinner.state,
            },
          }
        : {}),
      ...(warm
        ? {
            warmPair: {
              generation: warm.generation,
              state: warm.state,
              sides: (["a", "b"] as const).flatMap((side) => {
                const worktree = warm.worktrees[side]
                if (!worktree) return []
                return [
                  {
                    side,
                    worktreeName: worktree.name || basename(worktree.directory),
                    ...(worktree.branch ? { branch: worktree.branch } : {}),
                    ready: worktree.ready,
                  },
                ]
              }),
              ...(warm.error ? { error: warm.error } : {}),
            },
          }
        : {}),
    },
    ...(snapshot.singleAgentRating
      ? {
          singleAgent: singleAgent(snapshot.singleAgentRating),
        }
      : {}),
    ...(snapshot.singleAgentTurns?.length ? { singleAgentTurns: snapshot.singleAgentTurns.map(singleAgentTurn) } : {}),
    ...(turn
      ? {
          turn: {
            id: turn._id,
            index: turn.turnIndex,
            prompt: turn.userPrompt,
            ...(turn.userAttachments?.length
              ? { attachments: turn.userAttachments.map(({ kind, label }) => ({ kind, label })) }
              : {}),
            baseSHA: turn.frozenBaseSHA,
            // `baseSHA` is then a snapshot commit on top of the checkout's HEAD, not that HEAD.
            ...(turn.baseSnapshot && turn.baseSnapshot.canonicalHead !== turn.frozenBaseSHA
              ? { startedWithUncommittedWork: true }
              : {}),
            state: submitting ? ("finalizing" as const) : turn.state,
            comparisonState: turn.comparisonState,
            ...(turn.state === "complete" && turn.unansweredReplies
              ? { unansweredReplies: turn.unansweredReplies }
              : {}),
            ...(spendingLimit ? { spendingLimit } : {}),
            ...(followUpTargetLimit ? { followUpTargetLimit } : {}),
            ...(operationProgress?.length ? { operationProgress } : {}),
            ...(showActiveOperations && turn.activeOperations?.length
              ? {
                  activeOperations: turn.activeOperations.filter((operation) =>
                    ArenaActiveOperation.includes(operation),
                  ),
                }
              : {}),
            ...(turn.resolution ? { resolution: resolution(turn.resolution) } : {}),
            ...(turn.vote ? { vote: turn.vote } : {}),
            ...(turn.voteDiscardedReason ? { voteDiscardedReason: turn.voteDiscardedReason } : {}),
            ...(turn.acceptedFailedSide ? { acceptedFailedSide: turn.acceptedFailedSide } : {}),
            ...(turn.selectedEarly === undefined ? {} : { selectedEarly: turn.selectedEarly }),
            ...(turn.appliedSide ? { appliedSide: turn.appliedSide } : {}),
            ...(turn.canonicalUserMessageID ? { canonicalUserMessageID: turn.canonicalUserMessageID } : {}),
            ...(turn.gitApplication ? { gitApplication: turn.gitApplication } : {}),
            ...(turn.transitionEvent ? { transition: transition(turn.transitionEvent) } : {}),
            ...(revealed ? { identities: { a: identity(turn.placement.a), b: identity(turn.placement.b) } } : {}),
            decisionRevision: turn.decisionRevision ?? 0,
            canVote: !deciding && (canVote(turn, snapshot.runs, "a") || canVote(turn, snapshot.runs, "b")),
            canTie: !deciding && canTie(turn, snapshot.runs),
            canDiscardBattle: !deciding && canDiscardBattle(turn, snapshot.runs),
            canResumeBattle: !deciding && canResumeBattle(turn, snapshot.runs),
            canRetry: !deciding && canRetryBattle(turn, snapshot.runs),
            canRetryResolution:
              decision === "retry_discard" ||
              (!!turn.pendingChoice &&
                !submitting &&
                !(turn.pendingChoice.waitingForResults && turn.state === "finalizing")) ||
              turn.state === "canonicalization_failed" ||
              (turn.state === "application_failed" &&
                !!selected?.finalCommit &&
                turn.gitApplication?.state !== "blocked"),
            // Discarding is open while nothing of the winner is in the checkout.
            canDiscardWinner:
              turn.state === "application_failed" &&
              ["review", "manual", "blocked", "failed"].includes(turn.gitApplication?.state ?? ""),
            revealed,
            ...(turn.lowDiskSpace ? { lowDiskSpace: turn.lowDiskSpace } : {}),
            ...(turn.waitingForDiskSince ? { waitingForDiskSince: turn.waitingForDiskSince } : {}),
            // Background cleanup can update updatedAt after ordinary chat resumes.
            endedAt: turn.transitionTimestamps.complete ?? turn.transitionTimestamps.discarded,
            ...(stopping && turn.transitionTimestamps.stopping
              ? { stoppingAt: turn.transitionTimestamps.stopping }
              : {}),
            createdAt: turn.createdAt,
            updatedAt: turn.updatedAt,
          },
        }
      : {}),
    history: (snapshot.history ?? []).map((item) => ({
      id: item._id,
      index: item.turnIndex,
      state: item.state,
      ...(item.state === "complete" && item.unansweredReplies ? { unansweredReplies: item.unansweredReplies } : {}),
      ...(item.resolution ? { resolution: resolution(item.resolution) } : {}),
      ...(item.vote ? { vote: item.vote } : {}),
      ...(item.voteDiscardedReason ? { voteDiscardedReason: item.voteDiscardedReason } : {}),
      ...(item.acceptedFailedSide ? { acceptedFailedSide: item.acceptedFailedSide } : {}),
      // A discard grafts nothing, so the chat has no row for its prompt but this one.
      ...(item.resolution?.kind === "stopped" && !item.appliedSide && item.userPrompt
        ? { prompt: item.userPrompt }
        : {}),
      ...(item.selectedEarly === undefined ? {} : { selectedEarly: item.selectedEarly }),
      ...(item.appliedSide ? { appliedSide: item.appliedSide } : {}),
      ...(item.canonicalUserMessageID ? { canonicalUserMessageID: item.canonicalUserMessageID } : {}),
      ...(item.canonicalLastMessageID ? { canonicalLastMessageID: item.canonicalLastMessageID } : {}),
      ...(item.appliedDurationMs === undefined ? {} : { appliedDurationMs: item.appliedDurationMs }),
      ...(item.gitApplication ? { gitApplication: item.gitApplication } : {}),
      ...(item.transitionEvent ? { transition: transition(item.transitionEvent) } : {}),
      endedAt: item.transitionTimestamps.complete ?? item.transitionTimestamps.discarded,
      ...(identitiesRevealed(item.resolution)
        ? { identities: { a: identity(item.placement.a), b: identity(item.placement.b) } }
        : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
    runs: snapshot.runs.map(
      (run): PublicRun => ({
        id: run._id,
        side: run.side,
        sessionID: run.rootSessionID,
        descendantSessionIDs: run.descendantSessionIDs,
        worktree: run.worktree,
        worktreeName: run.worktreeName ?? basename(run.worktree),
        ...(run.branchAtRun ? { branchAtRun: run.branchAtRun } : {}),
        // A worktree whose files were released has nothing to open until a reply writes them again.
        worktreeActive: !run.worktreeRemovedAt && !run.filesReleasedAt,
        ...(run.copyOmissions ? { copyOmissions: copyOmissions(run.copyOmissions) } : {}),
        ...(run.portAliases ? { portAliases: run.portAliases } : {}),
        ...(run.services
          ? {
              services: run.services
                .filter((service) => service.kind !== "environment")
                .map((service) => ({
                  kind: "owned_process" as const,
                  command: service.command,
                  relativeCwd: service.relativeCwd,
                  listeners: service.listeners.map((listener) => ({
                    port: listener.port,
                    ...(listener.alias ? { alias: listener.alias } : {}),
                  })),
                  proxyRoutes: service.proxyRoutes.map((route) => ({
                    hostname: route.hostname,
                    ...(route.url ? { url: route.url } : {}),
                    ...(route.port ? { port: route.port } : {}),
                    ...(route.alias ? { alias: route.alias } : {}),
                    active: route.active,
                  })),
                })),
            }
          : {}),
        ...(run.retention ? { retention: run.retention } : {}),
        ...(run.spendingEnded ? { spendingEnded: true as const } : {}),
        runState: run.runState,
        error: runErrorMessage(run, revealed, byok),
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        ...(run.firstEventAt ? { firstEventAt: run.firstEventAt } : {}),
        ...(run.lastEventAt ? { lastEventAt: run.lastEventAt } : {}),
        ...(run.completedAt ? { completedAt: run.completedAt } : {}),
        durationMs: run.durationMs ?? null,
        ...(run.priorDurationMs ? { priorDurationMs: run.priorDurationMs } : {}),
        ...(run.userWaits || run.sleeps ? { userWaits: userWaits(run) } : {}),
        ...(run.promptMessageID ? { promptMessageID: run.promptMessageID } : {}),
        ...(run.diff ? { diff: run.diff } : {}),
        ...(run.runState !== "pending" && hasCurrentResult(run) && run.unmergedPaths?.length
          ? { unmergedPaths: run.unmergedPaths }
          : {}),
        ...(run.waitingForFile && !run.finalizedAt && !turn?.resolution ? { waitingForFile: run.waitingForFile } : {}),
        ...(run.finalCommit ? { finalCommit: run.finalCommit } : {}),
        ...(run.blockedPublishing && run.runState !== "pending" ? { blockedPublishing: run.blockedPublishing } : {}),
        ...(run.pushProposal && run.runState === "complete" && (!turn?.resolution || (turn.appliedSide === run.side && turn.gitApplication?.publishOffer?.id === run.pushProposal.id))
          ? {
              pushChoice: {
                branch: run.pushProposal.branch,
                branches: run.pushProposal.branches,
                actions: run.pushProposal.actions,
                id: run.pushProposal.id,
                pullRequest: run.pushProposal.pullRequest && { head: run.pushProposal.pullRequest.head, base: run.pushProposal.pullRequest.base, draft: run.pushProposal.pullRequest.draft },
              },
            }
          : {}),
        ...(run.finalTree ? { finalTree: run.finalTree } : {}),
        ...(run.permanentRef ? { permanentRef: run.permanentRef } : {}),
        selectable: run.selectable === true || canChooseWhileWaiting(turn, run),
        applicable:
          run.applicability === "applicable" &&
          (turn?.state !== "awaiting_stop_resolution" || !turn.transitionTimestamps.stopping || !!run.finalizedAt),
        canAcceptFailed: turn !== undefined && canAcceptFailed(turn, snapshot.runs, run.side),
        ...(revealed && turn ? { identity: identity(turn.placement[run.side]) } : {}),
      }),
    ),
    // No window reads the turn's stored part updates. Carried along, a long turn's every vote, reply
    // and open sent each part again for every update it had.
    events: [],
    ...(snapshot.comparison
      ? {
          comparison: {
            state: snapshot.comparison.state,
            ...(snapshot.comparison.output ? { output: snapshot.comparison.output } : {}),
            ...(snapshot.comparison.output && snapshot.comparison.links?.length
              ? { links: snapshot.comparison.links }
              : {}),
            ...(snapshot.comparison.title ? { title: snapshot.comparison.title } : {}),
            truncated: snapshot.comparison.truncated,
            omittedArtifacts: snapshot.comparison.omittedArtifacts,
          },
        }
      : {}),
  }
  return parseSnapshot(jsonValue(projection))
}

export * as ArenaPublic from "./public"
