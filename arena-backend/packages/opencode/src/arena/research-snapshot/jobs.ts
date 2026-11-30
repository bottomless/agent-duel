import type { Database } from "bun:sqlite"
import { ARCHIVE_FORMAT_VERSION } from "./archive"
import { PATCH_FORMAT_VERSION } from "./patch"

/**
 * Durable research snapshot jobs, in the same SQLite database as the canonical Arena records.
 * `observe` runs inside the local write transaction, so a turn admitted for collection and its
 * job commit together, and a turn removed before it ran takes its job with it. A failure here
 * rolls back only the job, never the canonical write.
 */

export type JobKind = "base" | "side"
export type JobState =
  | "pending"
  | "staged"
  | "uploading"
  | "skipping"
  | "cancelling"
  | "done"
  | "skipped"
  | "cancelled"
  | "expired"
  | "failed"

export const TERMINAL_STATES: readonly JobState[] = ["done", "skipped", "cancelled", "expired", "failed"]

export interface SnapshotJob {
  readonly jobID: string
  readonly kind: JobKind
  readonly partition: string
  readonly accountID: string
  readonly destination: string
  readonly turnID: string
  readonly chatID: string
  readonly projectID: string
  readonly projectRoot: string
  readonly gitDir: string | null
  readonly side: "a" | "b" | null
  readonly baseTree: string
  readonly anchorRef: string
  readonly anchorCommit: string
  readonly endTree: string | null
  readonly epoch: number
  readonly formatVersion: number
  readonly engine: string
  readonly state: JobState
  readonly reason: string | null
  readonly detail: string | null
  readonly attempts: number
  readonly nextAttempt: number
  readonly stagedPath: string | null
  readonly stagedBytes: number | null
  readonly stagedSha256: string | null
  readonly stagedMeta: string | null
  readonly captureID: string | null
  readonly parts: string | null
  readonly admittedAt: number
  readonly updatedAt: number
}

export interface AdmissionScope {
  readonly partition: string
  readonly accountID: string
  readonly destination: string
  /** Whether the pilot covers this project root. Read from memory: admission cannot wait. */
  readonly inScope: (root: string) => boolean
  readonly now?: () => number
  /** Packaging waits this long after admission so it stays off the battle-start path. */
  readonly exportDelayMs?: number
}

const columns = `job_id AS jobID, kind, partition, account_id AS accountID, destination, turn_id AS turnID,
  chat_id AS chatID, project_id AS projectID, project_root AS projectRoot, git_dir AS gitDir, side,
  base_tree AS baseTree, anchor_ref AS anchorRef, anchor_commit AS anchorCommit, end_tree AS endTree, epoch,
  format_version AS formatVersion, engine, state, reason, detail, attempts, next_attempt AS nextAttempt,
  staged_path AS stagedPath, staged_bytes AS stagedBytes, staged_sha256 AS stagedSha256,
  staged_meta AS stagedMeta, capture_id AS captureID, parts, admitted_at AS admittedAt, updated_at AS updatedAt`

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function baseJobID(turnID: string) {
  return `base:${turnID}`
}

export function sideJobID(turnID: string, side: string) {
  return `side:${turnID}:${side}`
}

export class SnapshotJobs {
  constructor(
    private readonly database: Database,
    private readonly scope: AdmissionScope,
  ) {
    database.run(`CREATE TABLE IF NOT EXISTS arena_snapshot_jobs (
      job_id TEXT PRIMARY KEY, kind TEXT NOT NULL, partition TEXT NOT NULL, account_id TEXT NOT NULL,
      destination TEXT NOT NULL, turn_id TEXT NOT NULL, chat_id TEXT NOT NULL, project_id TEXT NOT NULL,
      project_root TEXT NOT NULL, git_dir TEXT, side TEXT, base_tree TEXT NOT NULL, anchor_ref TEXT NOT NULL,
      anchor_commit TEXT NOT NULL, end_tree TEXT, epoch INTEGER NOT NULL DEFAULT 1,
      format_version INTEGER NOT NULL, engine TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL, staged_path TEXT,
      staged_bytes INTEGER, staged_sha256 TEXT, staged_meta TEXT, capture_id TEXT, parts TEXT,
      admitted_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    database.run(
      "CREATE INDEX IF NOT EXISTS arena_snapshot_jobs_work ON arena_snapshot_jobs(partition, state, next_attempt)",
    )
    database.run("CREATE INDEX IF NOT EXISTS arena_snapshot_jobs_turn ON arena_snapshot_jobs(turn_id)")
  }

  get partition() {
    return this.scope.partition
  }

  private now() {
    return (this.scope.now ?? Date.now)()
  }

  /**
   * Called for every canonical mutation inside its transaction. Runs in a savepoint and swallows
   * its own failures: collection must never cost the user a battle write.
   */
  observe(collection: string, id: string, document: Record<string, unknown> | null, row: RowReader) {
    if (collection !== "turns" && collection !== "runs") return
    this.database.run("SAVEPOINT arena_snapshot_admission")
    try {
      if (collection === "turns") this.observeTurn(id, document, row)
      else if (document) this.observeRun(document)
      this.database.run("RELEASE arena_snapshot_admission")
    } catch (error) {
      this.database.run("ROLLBACK TO arena_snapshot_admission")
      this.database.run("RELEASE arena_snapshot_admission")
      console.warn("[arena-research-snapshot] Admission skipped after an error", error)
    }
  }

  private observeTurn(turnID: string, turn: Record<string, unknown> | null, row: RowReader) {
    const existing = this.get(baseJobID(turnID))
    if (!turn) {
      this.cancelTurn(turnID, "turn_removed")
      return
    }
    if (existing) {
      if (turn.state === "creation_failed") this.cancelTurn(turnID, "battle_not_started")
      return
    }
    // Prospective only: a job is recorded when the turn is first written, which is its admission.
    if (turn.state !== "creating") return
    const snapshot = turn.baseSnapshot
    if (!record(snapshot)) return
    const tree = text(snapshot.tree)
    const anchorRef = text(snapshot.permanentRef)
    const anchorCommit = text(turn.frozenBaseSHA)
    const chatID = text(turn.chatID)
    if (!tree || !anchorRef || !anchorCommit || !chatID) return
    const chat = row("chats", chatID)
    if (!chat || chat.userId !== this.scope.accountID || !record(chat.repository)) return
    const root = text(chat.repository.root)
    const projectID = text(chat.repository.projectID)
    if (!root || !projectID || !this.scope.inScope(root)) return
    const checkout = record(chat.canonicalCheckout) ? chat.canonicalCheckout : undefined
    const now = this.now()
    this.database
      .query(
        `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, format_version, engine,
        state, next_attempt, admitted_at, updated_at)
        VALUES (?, 'base', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        baseJobID(turnID),
        this.scope.partition,
        this.scope.accountID,
        this.scope.destination,
        turnID,
        chatID,
        projectID,
        root,
        text(checkout?.commonGitDir) ?? null,
        tree,
        anchorRef,
        anchorCommit,
        ARCHIVE_FORMAT_VERSION,
        JSON.stringify(record(turn.build) ? turn.build : {}),
        now + (this.scope.exportDelayMs ?? 5_000),
        now,
        now,
      )
  }

  private observeRun(run: Record<string, unknown>) {
    const turnID = text(run.turnID)
    const side = run.side === "a" || run.side === "b" ? run.side : undefined
    const endTree = text(run.finalTree)
    const endCommit = text(run.finalCommit)
    const resultRef = text(run.permanentRef)
    // A result counts once finalization recorded its tree and verified its ref, whatever the run's
    // state: a stopped or failed run with a saved result is captured like a completed one.
    if (!turnID || !side || !endTree || !endCommit || !resultRef || !run.refVerifiedAt) return
    const base = this.get(baseJobID(turnID))
    if (!base || base.state === "cancelled" || base.state === "cancelling" || base.state === "expired") return
    const jobID = sideJobID(turnID, side)
    const existing = this.get(jobID)
    const now = this.now()
    if (existing?.endTree === endTree) return
    if (existing) {
      // A reply finalized the side again. The new result supersedes the old one; work on the
      // previous epoch finds its row changed and drops its result.
      this.database
        .query(
          `UPDATE arena_snapshot_jobs SET end_tree = ?, anchor_ref = ?, anchor_commit = ?, epoch = epoch + 1,
          state = 'pending', reason = NULL, detail = NULL, attempts = 0, next_attempt = ?, staged_path = NULL,
          staged_bytes = NULL, staged_sha256 = NULL, staged_meta = NULL, capture_id = NULL, parts = NULL,
          updated_at = ? WHERE job_id = ?`,
        )
        .run(endTree, resultRef, endCommit, now, now, jobID)
      return
    }
    this.database
      .query(
        `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, end_tree, format_version,
        engine, state, next_attempt, admitted_at, updated_at)
        VALUES (?, 'side', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        jobID,
        base.partition,
        base.accountID,
        base.destination,
        turnID,
        base.chatID,
        base.projectID,
        base.projectRoot,
        base.gitDir,
        side,
        base.baseTree,
        resultRef,
        endCommit,
        endTree,
        PATCH_FORMAT_VERSION,
        base.engine,
        now,
        now,
        now,
      )
  }

  private cancelTurn(turnID: string, reason: string) {
    const now = this.now()
    this.database
      .query(
        `UPDATE arena_snapshot_jobs SET state = CASE WHEN capture_id IS NULL THEN 'cancelled' ELSE 'cancelling' END,
        reason = ?, next_attempt = ?, updated_at = ? WHERE turn_id = ? AND partition = ? AND state IN ('pending', 'staged', 'uploading')`,
      )
      .run(reason, now, now, turnID, this.scope.partition)
  }

  get(jobID: string) {
    return (
      this.database
        .query<SnapshotJob, [string, string]>(`SELECT ${columns} FROM arena_snapshot_jobs WHERE job_id = ? AND partition = ?`)
        .get(jobID, this.scope.partition) ?? undefined
    )
  }

  forTurn(turnID: string) {
    return this.database
      .query<SnapshotJob, [string, string]>(`SELECT ${columns} FROM arena_snapshot_jobs WHERE turn_id = ? AND partition = ? ORDER BY job_id`)
      .all(turnID, this.scope.partition)
  }

  /** The next job this partition may work on, base jobs first. */
  next(now: number) {
    return (
      this.database
        .query<SnapshotJob, [string, number]>(
          `SELECT ${columns} FROM arena_snapshot_jobs
          WHERE partition = ? AND state IN ('pending', 'staged', 'uploading', 'skipping', 'cancelling')
          AND next_attempt <= ? ORDER BY CASE kind WHEN 'base' THEN 0 ELSE 1 END, admitted_at, job_id LIMIT 1`,
        )
        .get(this.scope.partition, now) ?? undefined
    )
  }

  /** When this partition next has work, or undefined when it has none. */
  nextAttemptAt() {
    return (
      this.database
        .query<{ at: number | null }, [string]>(
          `SELECT MIN(next_attempt) AS at FROM arena_snapshot_jobs
          WHERE partition = ? AND state IN ('pending', 'staged', 'uploading', 'skipping', 'cancelling')`,
        )
        .get(this.scope.partition)?.at ?? undefined
    )
  }

  active() {
    return this.database
      .query<SnapshotJob, []>(
        `SELECT ${columns} FROM arena_snapshot_jobs WHERE state IN ('pending', 'staged', 'uploading', 'skipping', 'cancelling')`,
      )
      .all()
  }

  /** Applies `patch` only when the job is still on `epoch`. Returns whether it applied. */
  update(jobID: string, epoch: number, patch: Partial<Record<keyof typeof fieldColumns, string | number | null>>) {
    const entries = Object.entries(patch).filter(([key]) => key in fieldColumns)
    const assignments = entries.map(([key]) => `${fieldColumns[key as keyof typeof fieldColumns]} = ?`)
    const values = entries.map(([, value]) => value ?? null)
    const result = this.database
      .query(
        `UPDATE arena_snapshot_jobs SET ${[...assignments, "updated_at = ?"].join(", ")} WHERE job_id = ? AND epoch = ? AND partition = ?`,
      )
      .run(...values, this.now(), jobID, epoch, this.scope.partition)
    return result.changes > 0
  }

  /** Releases every unfinished local job in this partition older than `maxAgeMs`. */
  expire(now: number, maxAgeMs: number) {
    return this.database
      .query<{ jobID: string; stagedPath: string | null }, [number, number, string]>(
        `UPDATE arena_snapshot_jobs SET state = 'expired', reason = 'local_expiry', updated_at = ?1
        WHERE state IN ('pending', 'staged', 'uploading', 'skipping') AND admitted_at < ?2 AND partition = ?3
        RETURNING job_id AS jobID, staged_path AS stagedPath`,
      )
      .all(now, now - maxAgeMs, this.scope.partition)
  }

  /** Every staged file an unfinished job still needs. */
  referencedStagingFiles() {
    return new Set(
      this.database
        .query<{ path: string }, []>(
          `SELECT staged_path AS path FROM arena_snapshot_jobs WHERE staged_path IS NOT NULL
          AND state IN ('pending', 'staged', 'uploading')`,
        )
        .all()
        .map((row) => row.path),
    )
  }
}

const fieldColumns = {
  state: "state",
  reason: "reason",
  detail: "detail",
  attempts: "attempts",
  nextAttempt: "next_attempt",
  stagedPath: "staged_path",
  stagedBytes: "staged_bytes",
  stagedSha256: "staged_sha256",
  stagedMeta: "staged_meta",
  captureID: "capture_id",
  parts: "parts",
} as const

export type RowReader = (collection: string, id: string) => Record<string, unknown> | undefined

export * as SnapshotJobStore from "./jobs"
