/**
 * The Arena orchestration state machine is deliberately independent of Mongo,
 * Git, and OpenCode. Adapters persist these values and use this module to make
 * their compare-and-set transitions deterministic.
 */
import { createHash } from "crypto"
import { contentFilterMessage } from "@agent-duel/arena-service/request-error"

export const Side = ["a", "b"] as const
export type Side = (typeof Side)[number]

export const BattleState = [
  "creating",
  "worktrees_ready",
  "running",
  "early_selected",
  "finalizing",
  "awaiting_vote",
  "applying",
  "canonicalizing",
  "cleanup_pending",
  "complete",
  "stopping",
  "awaiting_stop_resolution",
  "discarding",
  "discarded",
  "creation_failed",
  "finalization_failed",
  "application_failed",
  "canonicalization_failed",
  "interrupted_recovery",
] as const
export type BattleState = (typeof BattleState)[number]

export const Vote = ["a", "b", "tie"] as const
export type Vote = (typeof Vote)[number]

export const StopResolution = ["discard", "apply_a", "apply_b"] as const
export type StopResolution = (typeof StopResolution)[number]

/** Why the voter discarded a battle, when they said. The discard's confirmation offers these. */
export const DiscardReason = ["both_wrong", "changed_mind", "other"] as const
export type DiscardReason = (typeof DiscardReason)[number]

/**
 * Where a battle was when it was discarded: at the vote, after Stop, after the engine lost it, or
 * because its workspace was archived. The last two are not the voter's verdict on the results.
 */
export const DiscardStage = ["vote", "stop", "recovery", "archive"] as const
export type DiscardStage = (typeof DiscardStage)[number]

/** What `error` on a run starts with when its result could not be saved. */
export const RESULT_NOT_SAVED_MESSAGE = "Arena result finalization failed"

/** In a run's `error` once its folder was deleted. Nothing is left there to save or to go on from. */
export const SIDE_FILES_DELETED_MESSAGE = "This side’s files were deleted."

/** A line in a run's `error` when a program kept one of its files from being saved. */
export function fileInUseMessage(file: string, program?: string) {
  return `${program || "Another program"} has “${file}” open, so this side’s changes could not be saved. Close it and try again.`
}

export const FILE_IN_USE_MESSAGE =
  /^.+ has “.+” open, so this side’s changes could not be saved\. Close it and try again\.$/m

export type VoteResolution = {
  readonly kind: "vote"
  readonly vote: Vote
  readonly appliedSide: Side
}

export type StoppedResolution = {
  readonly kind: "stopped"
  readonly resolution: StopResolution
  readonly appliedSide?: Side
  /** False for a discard of a battle neither side showed anything in; see `identitiesRevealed`. */
  readonly revealed?: false
}

export type EarlyResolution = {
  readonly kind: "early"
  readonly vote: Side
  readonly appliedSide: Side
}

export type AbortedResolution = {
  readonly kind: "aborted"
  readonly reason: string
  /** False when the battle ended before either side could show anything; see `identitiesRevealed`. */
  readonly revealed?: false
}

/** The states a battle nobody decided can be ended from. The waiting ones only for `battleNeverSetUp`. */
export type AbortableState = Extract<
  BattleState,
  "creation_failed" | "finalization_failed" | "interrupted_recovery" | "awaiting_vote" | "awaiting_stop_resolution"
>

export type Resolution = VoteResolution | StoppedResolution | EarlyResolution | AbortedResolution

const transitions: Readonly<Record<BattleState, ReadonlyArray<BattleState>>> = {
  creating: ["worktrees_ready", "creation_failed", "interrupted_recovery"],
  worktrees_ready: ["running", "creation_failed", "stopping", "interrupted_recovery"],
  running: ["early_selected", "finalizing", "stopping", "interrupted_recovery"],
  early_selected: ["applying", "application_failed", "finalization_failed", "interrupted_recovery"],
  finalizing: ["awaiting_vote", "finalization_failed", "interrupted_recovery"],
  awaiting_vote: ["running", "applying", "discarding"],
  applying: ["canonicalizing", "application_failed", "discarding"],
  canonicalizing: ["cleanup_pending", "complete", "canonicalization_failed"],
  cleanup_pending: ["complete"],
  complete: [],
  stopping: ["awaiting_stop_resolution", "finalization_failed", "interrupted_recovery", "discarding"],
  // `awaiting_vote` only reopens a battle an earlier engine parked here after a restart, and
  // `running` only a Retry of a battle whose result could not be saved (`battleRetries`).
  awaiting_stop_resolution: ["discarding", "applying", "awaiting_vote", "running"],
  discarding: ["discarded"],
  discarded: [],
  creation_failed: ["creating", "discarding", "interrupted_recovery"],
  finalization_failed: ["finalizing", "stopping", "awaiting_stop_resolution", "discarding", "interrupted_recovery"],
  application_failed: ["applying"],
  canonicalization_failed: ["canonicalizing"],
  interrupted_recovery: ["awaiting_stop_resolution", "finalizing", "discarding"],
}

export function canTransition(from: BattleState, to: BattleState): boolean {
  return from === to || transitions[from].includes(to)
}

export function requireTransition(from: BattleState, to: BattleState): void {
  if (canTransition(from, to)) return
  throw new Error(`Arena battle cannot transition from ${from} to ${to}`)
}

export function voteResolution(vote: Vote): VoteResolution {
  return {
    kind: "vote",
    vote,
    // A tie deterministically applies A to Git/session state.
    appliedSide: vote === "tie" ? "a" : vote,
  }
}

export function stoppedResolution(
  resolution: StopResolution,
  options?: { readonly revealed: false },
): StoppedResolution {
  return {
    kind: "stopped",
    resolution,
    ...(resolution === "apply_a" ? { appliedSide: "a" as const } : {}),
    ...(resolution === "apply_b" ? { appliedSide: "b" as const } : {}),
    ...(options ? { revealed: false as const } : {}),
  }
}

export function earlyResolution(side: Side): EarlyResolution {
  return { kind: "early", vote: side, appliedSide: side }
}

export function abortedResolution(reason: string, options?: { readonly revealed: false }): AbortedResolution {
  return { kind: "aborted", reason, ...(options ? { revealed: false as const } : {}) }
}

/**
 * Whether a resolved turn shows who the contestants were.
 *
 * A decision reveals once the voter has seen the sides' work. A battle that failed while it was
 * being created, or was discarded before either side showed anything, ends as blind as it began.
 */
export function identitiesRevealed(resolution: Resolution | undefined): boolean {
  if (resolution === undefined) return false
  return !((resolution.kind === "aborted" || resolution.kind === "stopped") && resolution.revealed === false)
}

export function isVoteReady(state: BattleState): boolean {
  return state === "awaiting_vote"
}

export function isFinalState(state: BattleState): boolean {
  return state === "complete" || state === "discarded"
}

/** Stable, delimiter-safe identifiers for unique turn and operation records. */
export function turnID(chatID: string, turnIndex: number): string {
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) {
    throw new Error("Arena turn index must be a non-negative safe integer")
  }
  return identifier("turn", chatID, String(turnIndex))
}

export function operationID(input: {
  readonly turnID: string
  readonly operation: string
  readonly side?: Side
  readonly attempt?: number
}): string {
  if (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 0)) {
    throw new Error("Arena operation attempt must be a non-negative safe integer")
  }
  return identifier("operation", input.turnID, input.operation, input.side ?? "both", String(input.attempt ?? 0))
}

/**
 * The worktree directory and branch segment for one side of a generation.
 *
 * Generations are 0-based in the documents and on the wire, and the turn number a reader sees
 * counts from 1. The name follows the reader: `generation-1-a` belongs to the first battle.
 */
export function generationName(generation: number, side: Side): string {
  return `generation-${generation + 1}-${side}`
}

/** The directory every slot of a chat's worktree pool sits in, under `.agent-duel/worktrees`. */
export function chatSlug(chatID: string): string {
  return createHash("sha256").update(chatID).digest("hex").slice(0, 16)
}

/**
 * The worktree directory of a spare slot, which a later turn renames to a generation's. `suffix` is
 * 8 random hex characters.
 */
export function spareName(suffix: string): string {
  return `spare-${suffix}`
}

/**
 * Every slot path under `.agent-duel/worktrees`, `<chatSlug>/<generationName or spareName>`, as a
 * regular expression source. The transcript rewrite matches slot names by it, so a slot path ends
 * where the name does and the `.` or `\n` written right after it survives.
 */
export const SLOT_PATH_PATTERN = String.raw`[0-9a-f]{16}/(?:generation-[1-9][0-9]*-[ab]|spare-[0-9a-f]{8})`

function identifier(kind: string, ...parts: ReadonlyArray<string>): string {
  return [kind, ...parts.map((part) => `${part.length}:${part}`)].join("|")
}

export * as ArenaDomain from "./domain"

/**
 * Is this turn a promotion parked on the user?
 *
 * These states qualify and they are parked for the same reason: `conflicted` left markers in the
 * checkout waiting to be resolved; `review` has not touched the checkout while it waits for
 * answers; `manual` and `blocked` stopped before writing and wait for a retry or a discard. Arena is writing in neither, which is what makes them the only battle states that
 * still accept an ordinary prompt on the canonical session — the prompt is how the user gets help
 * with the very thing Arena is parked on.
 *
 * Lives here because two guards need it and they sit in different layers: the HTTP mutation guard
 * reached through `runtime.ts`, and `beginNormalTurn` inside the service. They must agree, or one
 * refuses what the other allows and the refusal arrives as a bare `BadRequest`.
 */
export function isParkedPromotion(turn: {
  readonly state: BattleState
  readonly gitApplication?: { readonly state?: string }
}): boolean {
  if (turn.state !== "application_failed") return false
  const application = turn.gitApplication?.state
  return (
    application === "conflicted" || application === "review" || application === "manual" || application === "blocked"
  )
}

/**
 * Is a settled contestant's assistant error just the stop arriving?
 *
 * A stopped run ends mid-message and the provider reports that as `MessageAbortedError`. An early
 * pick cancels the loser and `Stop battle` cancels both, so on a stopped run that abort is the
 * thing the user asked for — recording it would put a raw provider error in front of someone who
 * just chose a winner. Any other error on a stopped run, and every error on a run that was not
 * stopped, is still worth reporting.
 */
export function isStopAbort(input: {
  readonly stopped: boolean
  readonly error?: { readonly name?: string }
}): boolean {
  return input.stopped && input.error?.name === "MessageAbortedError"
}

/**
 * Did a side's prompt fail on its own before a stop (or an early pick) took effect? Its side then
 * shows that failure, not "Stopped". A stream that dies while the stop tears it down ends after the
 * stop, and that side is stopped.
 */
export function failedBeforeHalt(input: {
  readonly failed: boolean
  readonly haltedAt?: Date
  readonly endedAt?: Date
}): boolean {
  return (
    input.failed &&
    input.haltedAt !== undefined &&
    input.endedAt !== undefined &&
    input.endedAt.getTime() < input.haltedAt.getTime()
  )
}

/**
 * Did a side's prompt finish cleanly before a stop (or an early pick) took effect? Its side then
 * keeps its completed result and timing instead of being overwritten as "Stopped".
 */
export function completedBeforeHalt(input: {
  readonly completed: boolean
  readonly haltedAt?: Date
  readonly endedAt?: Date
}): boolean {
  return (
    input.completed &&
    input.haltedAt !== undefined &&
    input.endedAt !== undefined &&
    input.endedAt.getTime() < input.haltedAt.getTime()
  )
}

/**
 * How many times the voter may retry a failure the model caused on one run. Each such retry spends
 * on the model again, and a failure that keeps repeating is better answered by picking the other
 * side or sending the prompt again. A failure from outside the model is retried without limit:
 * credits, rate limits, outages and the engine come back on their own.
 */
export const MAX_MANUAL_RUN_RETRIES = 2

/** What the pane says under a contestant the engine's restart cut off. */
export const INTERRUPTED_RUN_MESSAGE = "Interrupted when Agent Duel closed"

/**
 * What ended a failed run, recorded when it settles (`RunDocument.failure`). A content filter is
 * never retried: the same request is blocked again. Only `model` counts toward
 * `MAX_MANUAL_RUN_RETRIES`. `background_wait` is the engine's wait limit stopping the run's
 * background agents and commands; its Retry tells the model they stopped.
 */
export type RunFailure = "content_filter" | "model" | "external" | "background_wait"

/**
 * What Retry does for one side:
 * - `continue` runs a failed side again from its last finished step;
 * - `resume` continues a side the engine's restart cut off, with a note to check its state first;
 * - `save` saves an answer the model finished but the engine could not save, without the model.
 */
export type RetryAction = "continue" | "resume" | "save"

type RetryableRun = {
  readonly side: Side
  readonly runState?: string
  readonly error?: string
  readonly failure?: RunFailure
  readonly errorRetryable?: boolean
  readonly modelRetries?: number
  readonly applicability?: string
  readonly finalizedAt?: Date
  readonly worktreeRemovedAt?: Date
}

/**
 * What ended this failed run. Runs from before `failure` was recorded carry only `errorRetryable`,
 * Core's retry decision, and their error: the filter's message, Core's own wording for a blocked
 * response from an older engine, the wait limit's, or a payment failure's status. Core never
 * retries a 402, so without the status a battle the credit outage stopped would spend a model retry.
 */
export function runFailure(run: Pick<RetryableRun, "error" | "failure" | "errorRetryable">): RunFailure {
  if (run.failure) return run.failure
  const lines = run.error?.split("\n") ?? []
  const filtered = lines.some(
    (line) => line === contentFilterMessage || line.includes('"message":"Provider blocked the response'),
  )
  if (filtered) return "content_filter"
  if (lines.some((line) => line.includes("Background child agents or commands exceeded the"))) {
    return "background_wait"
  }
  if (run.errorRetryable === true) return "external"
  return lines.some((line) => line.includes('"statusCode":402')) ? "external" : "model"
}

/**
 * What Retry does for this side, or nothing when it has nothing to retry: a side that finished or
 * stopped, a content filter, a model failure out of retries, a side whose files were deleted, or one
 * whose result can never be applied. A run whose save failed records no `failure` when its model had
 * finished, so that one is only saved again.
 */
export function retryAction(run: RetryableRun): RetryAction | undefined {
  if (run.finalizedAt === undefined || run.worktreeRemovedAt !== undefined) return undefined
  if (run.applicability === "blocked" || run.error?.includes(SIDE_FILES_DELETED_MESSAGE)) return undefined
  if (run.runState === "interrupted") return "resume"
  if (run.runState !== "error") return undefined
  if (run.error?.startsWith(RESULT_NOT_SAVED_MESSAGE) && run.failure === undefined) return "save"
  const failure = runFailure(run)
  if (failure === "content_filter") return undefined
  if (failure === "model" && (run.modelRetries ?? 0) >= MAX_MANUAL_RUN_RETRIES) return undefined
  return "continue"
}

type RetryableTurn = {
  readonly state: BattleState
  readonly resolution?: unknown
  readonly transitionTimestamps?: Partial<Record<BattleState, Date>>
}

/**
 * Whether a Retry can pick the battle up: undecided, and running, at the vote, or parked after a
 * result could not be saved. That last one waits where a stopped battle does, though nobody stopped
 * it. A battle the voter stopped, or with a stopped or interrupted side there, keeps the stop's
 * choices.
 */
function retryableBattle(turn: RetryableTurn, runs: ReadonlyArray<RetryableRun>): boolean {
  if (turn.resolution !== undefined) return false
  if (turn.state === "running" || turn.state === "awaiting_vote") return true
  return (
    turn.state === "awaiting_stop_resolution" &&
    turn.transitionTimestamps?.stopping === undefined &&
    turn.transitionTimestamps?.finalization_failed !== undefined &&
    runs.every((run) => run.runState === "complete" || run.runState === "error")
  )
}

export interface BattleRetry<R extends RetryableRun> {
  readonly run: R
  readonly action: RetryAction
}

/**
 * The sides one Retry continues, each the way it can go on (`retryAction`); empty when the battle
 * offers no Retry. They restart together, under one claim, so neither gets a head start. A side
 * that finished keeps its result, so a battle with one failed side retries that side alone. The
 * service refuses what this refuses, and the app shows Retry from `canRetryBattle`.
 */
export function battleRetries<R extends RetryableRun>(
  turn: RetryableTurn,
  runs: ReadonlyArray<R>,
): readonly BattleRetry<R>[] {
  if (!retryableBattle(turn, runs)) return []
  const resumable = canResumeBattle(turn, runs)
  return runs.flatMap((run) => {
    const action = retryAction(run)
    // Every side the restart cut off resumes, or none does (`canResumeBattle`).
    if (!action || (action === "resume" && !resumable)) return []
    return [{ run, action }]
  })
}

export function canRetryBattle(turn: RetryableTurn, runs: ReadonlyArray<RetryableRun>): boolean {
  return battleRetries(turn, runs).length > 0
}

type ResumableRun = {
  readonly runState?: string
  readonly finalizedAt?: Date
  readonly worktreeRemovedAt?: Date
}

/**
 * Is this a battle the engine's restart cut off, which Retry resumes?
 *
 * Every interrupted side resumes at once, with any failed side Retry continues (`battleRetries`).
 * It costs no retry: the models did nothing wrong. Until then the battle can only be retried or
 * discarded: no vote, not even for a side that had finished, since the voter never saw the other
 * side finish. The service refuses a vote this refuses, and the app shows Retry and Discard alone
 * from it.
 */
export function canResumeBattle(
  turn: { readonly state: BattleState; readonly resolution?: unknown },
  runs: ReadonlyArray<ResumableRun>,
): boolean {
  const interrupted = runs.filter((run) => run.runState === "interrupted")
  return (
    turn.state === "awaiting_vote" &&
    turn.resolution === undefined &&
    interrupted.length > 0 &&
    interrupted.every((run) => run.finalizedAt !== undefined && run.worktreeRemovedAt === undefined)
  )
}

/**
 * Did the engine stop before both contestants' files were in place?
 *
 * A worktree is checked out with no files, then filled. Until both are, a side's saved result can
 * read as every file deleted, so it must never be offered or applied. `worktrees_ready` is stamped
 * only once both are filled. A turn without the `creating` stamp says nothing either way.
 */
export function battleNeverSetUp(turn: {
  readonly transitionTimestamps?: Partial<Record<BattleState, Date>>
}): boolean {
  return turn.transitionTimestamps?.creating !== undefined && turn.transitionTimestamps.worktrees_ready === undefined
}

/**
 * Can a battle the engine's restart cut off go on where it stopped?
 *
 * The voter had not stopped it, and every side either settled before the restart or had its
 * environment ready, so a resumed contestant works in the same files it left. A battle that fails
 * this is recovered as a stopped one.
 */
export function canReopenInterruptedBattle(
  turn: { readonly state: BattleState; readonly transitionTimestamps?: Partial<Record<BattleState, Date>> },
  runs: ReadonlyArray<{
    readonly finalizedAt?: Date
    readonly environmentReadyAt?: Date
    readonly worktreeRemovedAt?: Date
  }>,
): boolean {
  return (
    (turn.state === "running" || turn.state === "finalizing" || turn.state === "interrupted_recovery") &&
    turn.transitionTimestamps?.stopping === undefined &&
    runs.length === 2 &&
    runs.every(
      (run) => run.finalizedAt !== undefined || (run.environmentReadyAt !== undefined && !run.worktreeRemovedAt),
    )
  )
}

/**
 * The summary state a restart leaves when a turn's summary had not settled. A record that settled
 * stands. Otherwise the summary was cut off and can be retried, except in a battle the voter
 * stopped: that never gets a summary, so it reads as one with a failed side does, not as a failure
 * to retry.
 */
export function interruptedComparisonState(
  turn: { readonly transitionTimestamps?: Partial<Record<BattleState, Date>> },
  comparison?: { readonly state: "pending" | "running" | "complete" | "failed" },
): "complete" | "failed" | "skipped" {
  if (comparison?.state === "complete" || comparison?.state === "failed") return comparison.state
  return turn.transitionTimestamps?.stopping === undefined ? "failed" : "skipped"
}

type DecidedRun = { readonly side: Side; readonly selectable?: boolean } & ResumableRun

/**
 * May the voter call this battle a tie?
 *
 * A tie says the two results are as good as each other, so both have to be results the voter could
 * choose. It applies A whatever A is (`voteResolution`): over a failed run it would record a vote for
 * a failure and put that run's unfinished work in the checkout. The service refuses what this
 * refuses, and the app shows Tie from it.
 */
export function canTie(
  turn: { readonly state: BattleState; readonly resolution?: unknown },
  runs: ReadonlyArray<DecidedRun>,
): boolean {
  return (
    (turn.state === "awaiting_vote" || turn.state === "awaiting_stop_resolution") &&
    turn.resolution === undefined &&
    Side.every((side) => runs.some((run) => run.side === side && run.selectable === true))
  )
}

export function isStoppingBattle(turn: {
  readonly state: BattleState
  readonly transitionTimestamps?: Partial<Record<BattleState, Date>>
}) {
  return (
    turn.state === "stopping" ||
    (turn.state === "interrupted_recovery" && turn.transitionTimestamps?.stopping !== undefined)
  )
}

/** A stop in recovery is still a Stop for the voter, even though its worker changed. */
export function canDiscardBattle(
  turn: Parameters<typeof isStoppingBattle>[0] & { readonly resolution?: unknown },
  runs: ReadonlyArray<DecidedRun>,
): boolean {
  if (turn.resolution !== undefined) return false
  // `awaiting_vote` includes a battle `canResumeBattle` reopened; `stopping` allows discarding a
  // stop that is taking too long or got stuck.
  return turn.state === "awaiting_stop_resolution" || turn.state === "awaiting_vote" || isStoppingBattle(turn)
}

/**
 * The stage a discard the voter asked for records; archiving records `archive` itself. A battle the
 * engine's restart cut off waits at `awaiting_vote` once reopened, with its review hidden until
 * Retry, so discarding it there is `recovery`, not a verdict on the results.
 */
export function discardStage(
  turn: { readonly state: BattleState; readonly resolution?: unknown },
  runs: ReadonlyArray<ResumableRun>,
): Exclude<DiscardStage, "archive"> {
  if (turn.state === "finalization_failed" || turn.state === "interrupted_recovery") return "recovery"
  if (canResumeBattle(turn, runs)) return "recovery"
  return turn.state === "awaiting_vote" ? "vote" : "stop"
}

/**
 * May the voter choose this side of a finished battle?
 *
 * Only a result that can be chosen, so a battle whose runs both failed is never voted on: Discard
 * and Retry are its only choices. A tie follows `canTie`, and a battle the engine's restart cut
 * off resumes before anything is chosen. The service refuses what this refuses, and the app shows
 * Choose from it.
 */
export function canVote(
  turn: { readonly state: BattleState; readonly resolution?: unknown },
  runs: ReadonlyArray<DecidedRun>,
  vote: Vote,
): boolean {
  if (vote === "tie") return canTie(turn, runs)
  return (
    turn.state === "awaiting_vote" &&
    turn.resolution === undefined &&
    !canResumeBattle(turn, runs) &&
    runs.some((run) => run.side === vote && run.selectable === true)
  )
}

/**
 * May the voter choose this side early although it has no saved result yet? Yes, once it has answered
 * and only waits for a background command: the vote ends that wait and saves the side first. The mark
 * outlives a wait the vote ended, and the run reads `complete` while it is saved, so the choice does not
 * blink out in between.
 */
export function canChooseWhileWaiting(
  turn: { readonly state: BattleState; readonly resolution?: unknown } | undefined,
  run: { readonly waitingForCommand?: boolean; readonly runState: string; readonly finalizedAt?: Date },
): boolean {
  return (
    turn?.state === "running" &&
    turn.resolution === undefined &&
    run.waitingForCommand === true &&
    run.finalizedAt === undefined &&
    (run.runState === "pending" || run.runState === "complete")
  )
}

/**
 * Is the recorded result this side's latest work? A reply or Retry leaves the earlier attempt's on
 * the run, marked `unknown`, until its own is saved: that save moves the same refs on, and the app
 * shows it meanwhile. It must not be applied, or taken as proof that the worktree is saved.
 */
export function hasCurrentResult<R extends { readonly finalCommit?: string; readonly applicability?: string }>(
  run: R | null | undefined,
): run is R & { readonly finalCommit: string } {
  return !!run?.finalCommit && run.applicability !== "unknown"
}

type AcceptableRun = DecidedRun & {
  readonly error?: string
  readonly applicability?: string
  readonly finalCommit?: string
  readonly finalIndexTree?: string
}

/**
 * May the voter accept this failed side's work anyway?
 *
 * Only a side that ended in error with its result saved. A side whose setup failed can hold edits no
 * contestant made, and a side whose result could not be saved has at most an earlier attempt's
 * result, which would quietly lose the later work. A side still running comes back here through
 * Stop and Keep, and a side the engine's restart cut off resumes first. The service refuses what this
 * refuses, and the app shows Accept from it. The vote does not count (`voteDiscardedReason`).
 */
export function canAcceptFailed(
  turn: { readonly state: BattleState; readonly resolution?: unknown },
  runs: ReadonlyArray<AcceptableRun>,
  side: Side,
): boolean {
  if (turn.state !== "awaiting_vote" || turn.resolution !== undefined || canResumeBattle(turn, runs)) return false
  const run = runs.find((candidate) => candidate.side === side)
  return (
    run !== undefined &&
    run.runState === "error" &&
    run.finalizedAt !== undefined &&
    run.selectable !== true &&
    run.applicability === "applicable" &&
    !run.error?.startsWith(RESULT_NOT_SAVED_MESSAGE) &&
    Boolean(run.finalCommit && run.finalIndexTree)
  )
}

/**
 * The side this resolution applied, if that side had failed. Analysis needs it apart from
 * `voteDiscardedReason`, which also marks a vote for the finished side against a failed one. A side
 * kept after Stop that had already failed counts too.
 */
export function acceptedFailedSide(
  resolution: Resolution | undefined,
  runs: ReadonlyArray<{ readonly side: Side; readonly runState?: string }>,
): Side | undefined {
  if (resolution?.kind !== "vote" && resolution?.kind !== "stopped") return undefined
  const side = resolution.appliedSide
  return side && runs.some((run) => run.side === side && run.runState === "error") ? side : undefined
}

export const VoteDiscardedReason = ["contestant_failed"] as const
export type VoteDiscardedReason = (typeof VoteDiscardedReason)[number]

/**
 * Why this resolution's vote does not count, if it does not.
 *
 * A vote between a result and a failure says nothing about which model is better, so it still
 * applies the chosen side but is recorded as discarded. Analysis and the leaderboard drop it, and
 * the voter is told before choosing. A failed side is one that settled without a result that can
 * be chosen. An early pick needs the other side still working, so it never meets a failure.
 *
 * A side kept after Stop is marked the same way when the other side had already failed: metrics
 * would otherwise file it as a win. A run the stop cut off ends as stopped, so a failure there is
 * a run that ended in error before the stop.
 */
export function voteDiscardedReason(
  resolution: Resolution | undefined,
  runs: ReadonlyArray<DecidedRun>,
): VoteDiscardedReason | undefined {
  if (resolution?.kind === "stopped" && resolution.appliedSide) {
    const failed = runs.some((run) => run.finalizedAt !== undefined && run.runState === "error")
    return failed ? "contestant_failed" : undefined
  }
  if (resolution?.kind !== "vote") return undefined
  const failed = runs.some((run) => run.finalizedAt !== undefined && run.selectable !== true)
  return failed ? "contestant_failed" : undefined
}
