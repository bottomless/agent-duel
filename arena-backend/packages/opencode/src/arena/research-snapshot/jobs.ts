import type { Database } from "bun:sqlite"
import { ensureBattleKeyTable, keyedJobSql } from "../battle-keys"
import { randomBytes } from "node:crypto"
import { ARCHIVE_FORMAT_VERSION } from "./archive"
import { ENVIRONMENT_FORMAT_VERSION } from "./environment"
import { INPUTS_FORMAT_VERSION, READS_FORMAT_VERSION, turnKey } from "./inputs-archive"
import { PATCH_FORMAT_VERSION } from "./patch"
import { REPO_FORMAT_VERSION } from "./repo-bundle"
import { SERVICES_FORMAT_VERSION } from "./service-data"

/**
 * Durable research snapshot jobs, in the same SQLite database as the canonical Arena records.
 * `observe` runs inside the local write transaction, so a turn admitted for collection and its
 * job commit together, and a turn removed before it ran takes its job with it. A failure here
 * rolls back only the job, never the canonical write.
 *
 * A turn has one `base` job (the frozen tree), one `inputs` job (the staged ignored roots), one
 * `environment` job (the machine record) and one `repo` job (the history bundle), admitted once
 * frozen, a `services` job (the data of the project's Docker services) when the project runs any,
 * and per side a `side` job (the patch) and a `reads` job (the external inputs recorded while it
 * ran). Everything but `base` waits for the base and is skipped with it.
 */

export type JobKind = "base" | "side" | "inputs" | "reads" | "repo" | "environment" | "services"
export type JobState =
  | "pending"
  | "preparing_round_diff"
  | "waiting_for_round_link"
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
  /** A side's ending tree. On a `reads` job, the key of the finalization it follows, not a tree ID. */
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
  readonly inventoryIntent?: string | null
  readonly inventoryPolicyDigest?: string | null
  readonly inventorySha256?: string | null
  readonly roundReceipt: string | null
  readonly linkedRound: number
  readonly stagedMeta: string | null
  readonly captureID: string | null
  readonly parts: string | null
  /**
   * Null on a job admitted while its battle ran. On a job the historical backfill admitted, the
   * JSON provenance of what it was recovered from; the collector sends it with the capture.
   */
  readonly recovery: string | null
  readonly admittedAt: number
  readonly updatedAt: number
}

/** One artifact of a battle from before collection, as the historical backfill recovered it. */
export const revisableSkip = (reason: string | null | undefined) =>
  reason != null && ["file_too_large", "total_too_large", "denied_path", "base_skipped"].includes(reason)

export interface HistoricalAdmission {
  readonly alreadyStored?: boolean
  readonly remoteEpoch?: number
  readonly kind: JobKind
  readonly turnID: string
  readonly chatID: string
  readonly projectID: string
  readonly projectRoot: string
  readonly gitDir: string | null
  readonly side?: "a" | "b"
  readonly baseTree: string
  readonly anchorRef: string
  readonly anchorCommit: string
  /** A side's ending tree, or the key a `reads` job is filed under. */
  readonly endTree?: string
  readonly engine: Record<string, unknown>
  /** Where the artifact comes from. Never empty: it is what marks the job as historical. */
  readonly recovery: Record<string, unknown>
  /** Set when the artifact could not be recovered; the job then only reports why. */
  readonly skip?: { readonly reason: string; readonly detail: string }
}

export interface AdmissionScope {
  readonly partition: string
  readonly accountID: string
  readonly destination: string
  readonly now?: () => number
  /** Packaging waits this long after admission so it stays off the battle-start path. */
  readonly exportDelayMs?: number
  /**
   * Only jobs whose battle key the cloud holds: the jobs of a signed-out account, which go on
   * with battle keys while another account is signed in.
   */
  readonly keyedOnly?: boolean
}

// The machine record is a few KB and must not wait behind the staged inputs.
const uploadPriority =
  "CASE kind WHEN 'base' THEN 0 WHEN 'side' THEN 1 WHEN 'repo' THEN 1 WHEN 'environment' THEN 1 WHEN 'reads' THEN 2 ELSE 3 END"
const networkStates = "('staged','uploading')"
const liveFilter = "AND (recovery IS NULL OR state IN " + networkStates + ")"
/**
 * A due job with this detail only polls for its base (finishing the base clears it); it has no work to
 * yield to. A base waiting for its freeze is not due before its deadline, so it needs no such filter.
 */
const pollingDetails = "('waiting_for_base')"
const rankSql = `(${uploadPriority}) * 2 + (recovery IS NOT NULL)`
const KIND_RANK: Record<JobKind, number> = { base: 0, side: 1, repo: 1, environment: 1, reads: 2, inputs: 3, services: 3 }

/**
 * Only the codebase (`base`) and a side's changes (`side`) upload at full speed. The rest, Git
 * history, ignored and read inputs, the machine record and service data, is paced to a share of
 * the link (`UploadPacer`), so it never crowds out the user's own traffic.
 */
export function pacedUpload(kind: JobKind) {
  return kind !== "base" && kind !== "side"
}

/** Lower runs first: the upload tier, then live before historical, the order `next` uses. */
export function uploadRank(job: Pick<SnapshotJob, "kind" | "recovery">) {
  return KIND_RANK[job.kind] * 2 + (job.recovery ? 1 : 0)
}

/** How long a waiting engine's claim on the shared upload lock lasts unless renewed (about once a second). */
export const UPLOAD_DEMAND_LEASE_MS = 3_000

const columns = `job_id AS jobID, kind, partition, account_id AS accountID, destination, turn_id AS turnID,
  chat_id AS chatID, project_id AS projectID, project_root AS projectRoot, git_dir AS gitDir, side,
  base_tree AS baseTree, anchor_ref AS anchorRef, anchor_commit AS anchorCommit, end_tree AS endTree, epoch,
  format_version AS formatVersion, engine, state, reason, detail, attempts, next_attempt AS nextAttempt,
  round_receipt AS roundReceipt, linked_round AS linkedRound, staged_path AS stagedPath, staged_bytes AS stagedBytes, staged_sha256 AS stagedSha256,
  inventory_sha256 AS inventorySha256, inventory_policy_digest AS inventoryPolicyDigest, inventory_intent AS inventoryIntent, staged_meta AS stagedMeta, capture_id AS captureID, parts, recovery, admitted_at AS admittedAt, updated_at AS updatedAt`

const FORMAT_VERSIONS: Record<JobKind, number> = {
  base: ARCHIVE_FORMAT_VERSION,
  side: PATCH_FORMAT_VERSION,
  inputs: INPUTS_FORMAT_VERSION,
  reads: READS_FORMAT_VERSION,
  repo: REPO_FORMAT_VERSION,
  environment: ENVIRONMENT_FORMAT_VERSION,
  services: SERVICES_FORMAT_VERSION,
}

/** The job ID of one artifact of a turn. */
export function jobIDOf(kind: JobKind, turnID: string, side?: string) {
  if (kind === "base") return baseJobID(turnID)
  if (kind === "inputs") return inputsJobID(turnID)
  if (kind === "repo") return repoJobID(turnID)
  if (kind === "environment") return environmentJobID(turnID)
  if (kind === "services") return servicesJobID(turnID)
  if (!side) throw new Error(`A ${kind} job needs a side`)
  return kind === "side" ? sideJobID(turnID, side) : readsJobID(turnID, side)
}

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

export function inputsJobID(turnID: string) {
  return `inputs:${turnID}`
}

export function readsJobID(turnID: string, side: string) {
  return `reads:${turnID}:${side}`
}

export function repoJobID(turnID: string) {
  return `repo:${turnID}`
}

export function environmentJobID(turnID: string) {
  return `environment:${turnID}`
}

/** A follow-up battle waits this long for the previous battle's upload, then uploads on its own. */
export const ROUND_LINK_WAIT_MS = 60 * 60_000

function waitingForLink(base: SnapshotJob) {
  return base.state === "preparing_round_diff" || base.state === "waiting_for_round_link"
}

export function servicesJobID(turnID: string) {
  return `services:${turnID}`
}

/** The artifacts the freeze writes once per turn, before a contestant's tools open. */
export type FrozenKind = "inputs" | "repo" | "environment" | "services"

export class SnapshotJobs {
  /** A migration can rebuild the source for a settled legacy skip while the collector is sweeping. */
  readonly preparingHistoricalSources = new Set<string>()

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
    if (scope.keyedOnly) ensureBattleKeyTable(database)
    // Running engines waiting for the shared upload lock. Only a live, renewed lease counts, so a
    // signed-out or stopped partition's queued jobs never hold another engine back.
    database.run(`CREATE TABLE IF NOT EXISTS arena_snapshot_upload_demand (
      partition TEXT PRIMARY KEY, priority INTEGER NOT NULL, expires_at INTEGER NOT NULL)`)
    // Added with the historical backfill; a table from before it has no such column.
    const present = database.query<{ name: string }, []>("PRAGMA table_info(arena_snapshot_jobs)").all()
    // The daemon or BattleKeys has verified the partition against the upstream service.
    // Replace old loopback URLs even when another account is running the worker.
    database.query("UPDATE arena_snapshot_jobs SET destination = ? WHERE partition = ? AND destination <> ?")
      .run(scope.destination, scope.partition, scope.destination)
    if (!present.some(c => c.name === "battle_receipt")) database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN battle_receipt TEXT")
    if (!present.some(c => c.name === "round_receipt")) database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN round_receipt TEXT")
    if (!present.some(c => c.name === "linked_round")) database.transaction(() => {
      database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN linked_round INTEGER NOT NULL DEFAULT 0")
      database.run("UPDATE arena_snapshot_jobs SET linked_round = 1 WHERE state IN ('preparing_round_diff', 'waiting_for_round_link')")
    })()
    if (!present.some((column) => column.name === "inventory_intent")) database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN inventory_intent TEXT")
    if (!present.some((column) => column.name === "inventory_policy_digest")) database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN inventory_policy_digest TEXT")
    if (!present.some((column) => column.name === "inventory_sha256")) database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN inventory_sha256 TEXT")
    if (!present.some((column) => column.name === "recovery")) {
      database.run("ALTER TABLE arena_snapshot_jobs ADD COLUMN recovery TEXT")
    }
  }

  /**
   * Admits one recovered artifact, reopening only skips from the previous size or path policies.
   * A job ID is unique across partitions, so a turn another account or control plane already
   * holds a job for is left alone, as is one whose base was cancelled (a removed turn, a deleted
   * capture). Returns whether a row was written.
   */
  admitHistorical(job: HistoricalAdmission) {
    const jobID = jobIDOf(job.kind, job.turnID, job.side)
    const existing = this.get(jobID)
    if (existing && !(existing.state === "skipped" && revisableSkip(existing.reason))) return false
    if (!existing && this.database.query("SELECT 1 FROM arena_snapshot_jobs WHERE job_id = ?").get(jobID)) return false
    if (job.kind !== "base") {
      const base = this.get(baseJobID(job.turnID))
      if (!base || waitingForLink(base) || base.state === "cancelled" || base.state === "cancelling" || base.state === "expired") return false
    }
    const now = this.now()
    // HistoricalWorklist.commit holds an immediate transaction across the replacement and insert.
    if (existing) this.database.query("DELETE FROM arena_snapshot_jobs WHERE job_id = ? AND partition = ?").run(jobID, this.partition)
    const epoch = Math.max(1, (existing?.epoch ?? 0) + 1, (job.remoteEpoch ?? 0) + (job.alreadyStored ? 0 : 1))
    this.database
      .query(
        `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, end_tree, format_version,
        engine, state, reason, detail, next_attempt, recovery, admitted_at, updated_at, epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobID,
        job.kind,
        this.scope.partition,
        this.scope.accountID,
        this.scope.destination,
        job.turnID,
        job.chatID,
        job.projectID,
        job.projectRoot,
        job.gitDir,
        job.side ?? null,
        job.baseTree,
        job.anchorRef,
        job.anchorCommit,
        job.endTree ?? null,
        FORMAT_VERSIONS[job.kind],
        JSON.stringify(job.engine),
        job.alreadyStored ? "done" : job.skip ? "skipping" : "pending",
        job.skip?.reason ?? null,
        job.skip?.detail.slice(0, 512) ?? null,
        now,
        JSON.stringify(job.recovery),
        now,
        now,
        epoch,
      )
    return true
  }

  /** Every job of a turn in any partition: whose it is, and whether the backfill admitted it. */
  claims(turnID: string) {
    return this.database
      .query<{ jobID: string; partition: string; historical: number }, [string]>(
        `SELECT job_id AS jobID, partition, recovery IS NOT NULL AS historical FROM arena_snapshot_jobs
        WHERE turn_id = ? ORDER BY job_id`,
      )
      .all(turnID)
      .map((row) => ({ jobID: row.jobID, partition: row.partition, historical: row.historical === 1 }))
  }

  /** How many backfilled jobs of this partition are still unfinished. The backfill paces itself by it. */
  historicalBacklog() {
    return (
      this.database
        .query<{ count: number }, [string]>(
          `SELECT COUNT(*) AS count FROM arena_snapshot_jobs WHERE partition = ? AND recovery IS NOT NULL
          AND state IN ('pending', 'preparing_round_diff', 'staged', 'uploading', 'skipping', 'cancelling')`,
        )
        .get(this.scope.partition)?.count ?? 0
    )
  }

  get scopeOf(): Pick<AdmissionScope, "partition" | "accountID" | "destination"> {
    return { partition: this.scope.partition, accountID: this.scope.accountID, destination: this.scope.destination }
  }

  get partition() {
    return this.scope.partition
  }

  private now() {
    return (this.scope.now ?? Date.now)()
  }

  /** A linked round admitted before this time stops waiting for its previous battle. */
  roundLinkCutoff() {
    return this.now() - ROUND_LINK_WAIT_MS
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

  private hasForeignRound(chatID: string, index: number) {
    return !!this.database.query(`SELECT 1 FROM arena_documents WHERE collection = 'turns'
      AND json_extract(document, '$."chatID"') = ? AND json_extract(document, '$.turnIndex') < ?
      AND json_extract(document, '$.accountId') <> ? LIMIT 1`).get(chatID, index, this.scope.accountID)
  }

  // Only the original battle's partition can establish a receipt. Later rounds can present
  // the saved receipt for a donor in the same destination. Keep it out of exported job data.
  battleReceipt(job: SnapshotJob) {
    const key = [job.partition, job.destination, job.turnID] as const
    const where = "partition = ? AND destination = ? AND turn_id = ? AND kind = 'base'"
    const saved = this.database.query<{ receipt: string | null }, [string, string, string]>(
      `SELECT battle_receipt AS receipt FROM arena_snapshot_jobs WHERE ${where}`
    ).get(...key)?.receipt
    if (saved || job.partition !== this.partition || job.accountID !== this.scope.accountID) return saved
    return this.database.query<{ receipt: string }, [string, string, string, string]>(
      `UPDATE arena_snapshot_jobs SET battle_receipt = coalesce(battle_receipt, ?)
       WHERE ${where} RETURNING battle_receipt AS receipt`
    ).get(randomBytes(32).toString("hex"), ...key)?.receipt
  }

  previousJob(job: SnapshotJob, preferredID?: string) {
    const previous = this.previousRound(job)
    if (!previous) return
    const winner = job.kind === "base" && previous.side && previous.tree !== previous.baseTree
    const query = this.database.query<SnapshotJob, [string, string, string, string, string, string | null]>(
      `SELECT ${columns} FROM arena_snapshot_jobs WHERE turn_id = ? AND chat_id = ? AND project_id = ? AND destination = ?
      AND kind = ? AND side IS ?`
    )
    const key = [previous.turnID, job.chatID, job.projectID, job.destination] as const
    const selected = query.get(...key, winner ? "side" : job.kind, winner ? previous.side : job.side)
    if (winner) {
      const base = query.get(...key, "base", null)
      // A switch can strand a winning patch behind its base. Both trees are valid Git diff sources.
      if (base && this.canDonate(base) &&
          (!this.canDonate(selected) || (preferredID && [base.roundReceipt, base.captureID].includes(preferredID))))
        return base
    }
    return selected
  }

  private canDonate(job: SnapshotJob | null) {
    return job && ((job.state === "done" && job.roundReceipt) || (job.state === "uploading" && job.captureID))
  }

  donor(job: SnapshotJob, preferredID?: string) {
    const parent = this.previousJob(job, preferredID)
    if (parent && this.canDonate(parent)) return parent
  }

  reactivateLinkedBases(now: number) {
    this.database.query(`UPDATE arena_snapshot_jobs SET state = 'preparing_round_diff', next_attempt = ?
      WHERE partition = ? AND kind = 'base' AND state = 'waiting_for_round_link' AND updated_at < ?`)
      .run(now, this.partition, now - 300_000)
  }

  releaseLinkedJobs(turnID: string) {
    this.database.query(`UPDATE arena_snapshot_jobs SET state = CASE WHEN reason IS NULL THEN 'pending' ELSE 'skipping' END,
      next_attempt = ? WHERE partition = ? AND turn_id = ? AND state = 'waiting_for_round_link' AND kind <> 'base'`)
      .run(this.now(), this.partition, turnID)
  }

  previousRound(job: SnapshotJob) {
    return this.database.query<{ turnID: string; tree: string | null; side: "a" | "b" | null; baseTree: string | null }, [string, string]>(
      `SELECT p.id AS turnID, json_extract(p.document, '$.appliedSide') AS side, json_extract(p.document, '$.baseSnapshot.tree') AS baseTree, COALESCE(json_extract(r.document, '$.finalTree'), json_extract(p.document, '$.baseSnapshot.tree')) AS tree
      FROM arena_documents t JOIN arena_documents p ON p.collection = 'turns'
        AND json_extract(p.document, '$."chatID"') = ? AND json_extract(p.document, '$.turnIndex') < json_extract(t.document, '$.turnIndex')
      LEFT JOIN arena_documents r ON r.collection = 'runs' AND r.id = CASE json_extract(p.document, '$.appliedSide')
        WHEN 'a' THEN json_extract(p.document, '$.runIDs.a') WHEN 'b' THEN json_extract(p.document, '$.runIDs.b') END
      WHERE t.collection = 'turns' AND t.id = ? ORDER BY json_extract(p.document, '$.turnIndex') DESC LIMIT 1`
    ).get(job.chatID, job.turnID)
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
    if (!chat || (turn.accountId ?? chat.userId) !== this.scope.accountID || !record(chat.repository)) return
    const root = text(chat.repository.root)
    const projectID = text(chat.repository.projectID)
    if (!root || !projectID) return
    const needsLink = turn.turnIndex !== 0 && (chat.userId !== this.scope.accountID ||
      (typeof turn.turnIndex === "number" && this.hasForeignRound(chatID, turn.turnIndex)))
    const checkout = record(chat.canonicalCheckout) ? chat.canonicalCheckout : undefined
    const now = this.now()
    this.database
      .query(
        `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, format_version, engine,
        linked_round, state, next_attempt, admitted_at, updated_at)
        VALUES (?, 'base', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        Number(needsLink),
        needsLink ? "preparing_round_diff" : "pending",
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
    // A backfilled battle is over. Its side jobs are the ones the backfill recovered, and a run
    // record written again later (the research backfill does that) must not add to or restart them.
    if (base.recovery !== null) return
    const state = waitingForLink(base) ? "waiting_for_round_link" : "pending"
    const now = this.now()
    // The side's recorded external inputs follow its finalization, not its tree: a reply that
    // finalizes the side again packages the whole record again with whatever it read since, also
    // when the reply changed no file. Each finalization verifies the result ref anew, so that
    // moment is the key. The collector waits for the record's writes before it packages.
    const finalized = `${endTree}@${JSON.stringify(run.refVerifiedAt)}`
    for (const job of [
      { jobID: sideJobID(turnID, side), kind: "side", formatVersion: PATCH_FORMAT_VERSION, key: endTree },
      { jobID: readsJobID(turnID, side), kind: "reads", formatVersion: READS_FORMAT_VERSION, key: finalized },
    ] as const) {
      const existing = this.get(job.jobID)
      if (existing?.endTree === job.key) continue
      if (existing) {
        // A reply finalized the side again. The new result supersedes the old one; work on the
        // previous epoch finds its row changed and drops its result.
        this.database
          .query(
            `UPDATE arena_snapshot_jobs SET end_tree = ?, anchor_ref = ?, anchor_commit = ?, epoch = epoch + 1, round_receipt = NULL, inventory_sha256 = NULL, inventory_intent = NULL,
            state = ?, reason = NULL, detail = NULL, attempts = 0, next_attempt = ?, staged_path = NULL,
            staged_bytes = NULL, staged_sha256 = NULL, staged_meta = NULL, capture_id = NULL, parts = NULL,
            updated_at = ? WHERE job_id = ?`,
          )
          .run(job.key, resultRef, endCommit, state, now, now, job.jobID)
        continue
      }
      this.database
        .query(
          `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
          project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, end_tree, format_version,
          engine, state, next_attempt, admitted_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          job.jobID,
          job.kind,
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
          job.key,
          job.formatVersion,
          base.engine,
          state,
          now,
          now,
          now,
        )
    }
  }

  /** The repository of a turn this partition collects, or undefined for any other turn. */
  repositoryOf(turnID: string) {
    const base = this.get(baseJobID(turnID))
    if (!base || base.state === "cancelled" || base.state === "cancelling" || base.state === "expired") return undefined
    return { root: base.projectRoot, ...(base.gitDir ? { gitDir: base.gitDir } : {}) }
  }

  /**
   * Admits the turn's staged inputs, machine record or history bundle once frozen on disk, or
   * records why it was not. Called outside any canonical write, after the freeze. False when the turn has no base job
   * in this partition (BYOK, another account, a turn removed meanwhile) or was admitted already.
   */
  admitFrozen(kind: FrozenKind, turnID: string, skip?: { readonly reason: string; readonly detail: string }) {
    const base = this.get(baseJobID(turnID))
    if (!base || base.state === "cancelled" || base.state === "cancelling" || base.state === "expired") return false
    const jobID = jobIDOf(kind, turnID)
    if (this.get(jobID)) return false
    const now = this.now()
    this.database
      .query(
        `INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, git_dir, side, base_tree, anchor_ref, anchor_commit, format_version, engine,
        state, reason, detail, next_attempt, admitted_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobID,
        kind,
        base.partition,
        base.accountID,
        base.destination,
        turnID,
        base.chatID,
        base.projectID,
        base.projectRoot,
        base.gitDir,
        base.baseTree,
        base.anchorRef,
        base.anchorCommit,
        FORMAT_VERSIONS[kind],
        base.engine,
        waitingForLink(base) ? "waiting_for_round_link" : skip ? "skipping" : "pending",
        skip?.reason ?? null,
        skip?.detail.slice(0, 512) ?? null,
        now,
        now,
        now,
      )
    // The base sleeps until its freeze lands or its deadline passes; wake it now.
    if (kind === "inputs") {
      this.database.query(`UPDATE arena_snapshot_jobs SET next_attempt = ?1, detail = NULL WHERE job_id = ?2 AND partition = ?3
        AND detail = 'waiting_for_freeze' AND next_attempt > ?1`).run(now, base.jobID, this.scope.partition)
    }
    return true
  }

  /**
   * The shared staging sweep needs source directories across all partitions, as `<turn key>/<inputs|environment|services|repo|reads-a|reads-b>`, with whether the job still needs it.
   */
  sources() {
    const rows = this.database
      .query<{ turnID: string; kind: string; side: string | null; state: JobState; updatedAt: number }, []>(
        `SELECT turn_id AS turnID, kind, side, state, updated_at AS updatedAt FROM arena_snapshot_jobs
        WHERE kind IN ('inputs', 'environment', 'services', 'repo', 'reads') OR (kind = 'side' AND recovery IS NOT NULL)`,
      )
      .all()
    return new Map(
      rows.map((row) => [
        `${turnKey(row.turnID)}/${row.kind === "side" ? `patch-${row.side}` : row.kind === "reads" ? `reads-${row.side}` : row.kind}`,
        { active: !TERMINAL_STATES.includes(row.state), updatedAt: row.updatedAt },
      ]),
    )
  }

  private cancelTurn(turnID: string, reason: string) {
    const now = this.now()
    this.database
      .query(
        `UPDATE arena_snapshot_jobs SET state = CASE WHEN capture_id IS NULL THEN 'cancelled' ELSE 'cancelling' END,
        reason = ?, next_attempt = ?, updated_at = ? WHERE turn_id = ? AND partition = ? AND state IN ('waiting_for_round_link', 'preparing_round_diff', 'pending', 'staged', 'uploading', 'skipping')`,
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

  awaitingInitialFreeze(job: SnapshotJob) {
    if (job.recovery || this.get(inputsJobID(job.turnID))) return false
    return !!this.database.query(
      "SELECT 1 FROM arena_documents WHERE collection = 'turns' AND id = ? AND json_extract(document, '$.state') IN ('creating', 'running')"
    ).get(job.turnID)
  }

  wakeBaseDependents(turnID: string) {
    this.database.query("UPDATE arena_snapshot_jobs SET next_attempt = ?, detail = NULL WHERE partition = ? AND turn_id = ? AND state = 'pending' AND detail = 'waiting_for_base'")
      .run(this.now(), this.partition, turnID)
  }

  /** A battle can be deleted or reassigned while this partition is closed. */
  ownsHistoricalTurn(job: SnapshotJob) {
    return !!this.database.query(
      `SELECT 1 FROM arena_documents t JOIN arena_documents c
      ON c.collection = 'chats' AND c.id = json_extract(t.document, '$.chatID')
      WHERE t.collection = 'turns' AND t.id = ? AND c.id = ?
      AND json_extract(c.document, '$.userId') = ? AND COALESCE(json_extract(t.document, '$.accountId'), json_extract(c.document, '$.userId')) = json_extract(c.document, '$.userId') AND json_extract(c.document, '$.repository.projectID') = ?`
    ).get(job.turnID, job.chatID, this.scope.accountID, job.projectID)
  }

  /** The desktop drains all staged payloads. Migration workers only prepare historical jobs. */
  next(now: number, scope?: "live" | { historicalTurn: string }) {
    const filter = (scope === "live" ? "AND (recovery IS NULL OR state IN " + networkStates + ")" : scope ? "AND recovery IS NOT NULL AND state NOT IN " + networkStates + " AND turn_id = ?3" : "") + this.keyed(now)
    return (
      this.database
        .query<SnapshotJob, [string, number, ...string[]]>(
          `SELECT ${columns} FROM arena_snapshot_jobs
          WHERE partition = ? AND state IN ('pending', 'preparing_round_diff', 'staged', 'uploading', 'skipping', 'cancelling')
          AND next_attempt <= ? ${filter} ORDER BY ${uploadPriority}, recovery IS NOT NULL, admitted_at, job_id LIMIT 1`,
        )
        .get(this.scope.partition, now, ...(typeof scope === "object" ? [scope.historicalTurn] : [])) ?? undefined
    )
  }

  private keyed(now: number) {
    return this.scope.keyedOnly ? " " + keyedJobSql(now) : ""
  }

  /** When this partition next has work, or undefined when it has none. */
  nextAttemptAt(liveOnly = false) {
    return (
      this.database
        .query<{ at: number | null }, [string]>(
          `SELECT MIN(next_attempt) AS at FROM arena_snapshot_jobs
          WHERE partition = ? ${liveOnly ? liveFilter : ""}${this.keyed(this.now())} AND state IN ('pending', 'preparing_round_diff', 'staged', 'uploading', 'skipping', 'cancelling')`,
        )
        .get(this.scope.partition)?.at ?? undefined
    )
  }

  /** The best `uploadRank` among this partition's due jobs with work to do, or undefined. */
  nextRank(now: number, liveOnly = false) {
    return (
      this.database
        .query<{ best: number | null }, [string, number]>(
          `SELECT MIN(${rankSql}) AS best FROM arena_snapshot_jobs
          WHERE partition = ? AND state IN ('pending', 'preparing_round_diff', 'staged', 'uploading', 'skipping', 'cancelling')
          AND next_attempt <= ? ${liveOnly ? liveFilter : ""}${this.keyed(now)} AND (detail IS NULL OR detail NOT IN ${pollingDetails})`,
        )
        .get(this.scope.partition, now)?.best ?? undefined
    )
  }

  /** Renews this engine's wait for the shared upload lock, or withdraws it when `rank` is undefined. */
  demandUpload(rank: number | undefined, now: number) {
    if (rank === undefined) {
      this.database.query("DELETE FROM arena_snapshot_upload_demand WHERE partition = ?").run(this.scope.partition)
      return
    }
    this.database
      .query(`INSERT INTO arena_snapshot_upload_demand (partition, priority, expires_at) VALUES (?1, ?2, ?3)
        ON CONFLICT(partition) DO UPDATE SET priority = ?2, expires_at = ?3`)
      .run(this.scope.partition, rank, now + UPLOAD_DEMAND_LEASE_MS)
  }

  /** Whether another running engine waits for the upload lock with work ranked ahead of `rank`, or level with it. */
  demandAhead(rank: number, now: number, orLevel = false) {
    return !!this.database
      .query(`SELECT 1 FROM arena_snapshot_upload_demand WHERE partition <> ? AND expires_at > ? AND priority ${orLevel ? "<=" : "<"} ? LIMIT 1`)
      .get(this.scope.partition, now, rank)
  }

  active() {
    return this.database
      .query<SnapshotJob, []>(
        `SELECT ${columns} FROM arena_snapshot_jobs WHERE state IN ('waiting_for_round_link', 'pending', 'preparing_round_diff', 'staged', 'uploading', 'skipping', 'cancelling')`,
      )
      .all()
  }

  /** Applies `patch` only when the job is still on `epoch`. Returns whether it applied. */
  update(jobID: string, epoch: number, patch: Partial<Record<keyof typeof fieldColumns, string | number | null>>, expectedState?: JobState) {
    const entries = Object.entries(patch).filter(([key]) => key in fieldColumns)
    const assignments = entries.map(([key]) => `${fieldColumns[key as keyof typeof fieldColumns]} = ?`)
    const values = entries.map(([, value]) => value ?? null)
    return this.database.transaction(() => {
      const result = this.database
        .query(
          `UPDATE arena_snapshot_jobs SET ${[...assignments, "updated_at = ?"].join(", ")} WHERE job_id = ? AND epoch = ? AND partition = ?${expectedState ? " AND state = ?" : ""}`,
        )
        .run(...values, this.now(), jobID, epoch, this.scope.partition, ...(expectedState ? [expectedState] : []))
      if (result.changes && jobID.startsWith("base:") && patch.state) {
        const turnID = jobID.slice(5)
        if (patch.state === "done") this.releaseLinkedJobs(turnID)
        if (["skipped", "failed", "cancelled", "expired"].includes(String(patch.state))) {
          this.database.query(`UPDATE arena_snapshot_jobs SET state = 'skipped', reason = 'base_skipped', updated_at = ?
            WHERE partition = ? AND turn_id = ? AND state = 'waiting_for_round_link' AND kind <> 'base'`)
            .run(this.now(), this.partition, turnID)
        }
      }
      return result.changes > 0
    })()
  }

  /** Releases every unfinished local job in this partition older than `maxAgeMs`. */
  expire(now: number, maxAgeMs: number) {
    return this.database
      .query<{ jobID: string; stagedPath: string | null }, [number, number, string]>(
        `UPDATE arena_snapshot_jobs SET state = 'expired', reason = 'local_expiry', updated_at = ?1
        WHERE state IN ('waiting_for_round_link', 'preparing_round_diff', 'pending', 'staged', 'uploading', 'skipping') AND partition = ?3 AND (admitted_at < ?2 OR
          (state = 'waiting_for_round_link' AND EXISTS (SELECT 1 FROM arena_snapshot_jobs base
            WHERE base.job_id = 'base:' || arena_snapshot_jobs.turn_id AND base.partition = ?3 AND base.admitted_at < ?2
            AND base.state NOT IN ('done', 'skipped', 'failed', 'cancelled'))))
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
          AND state IN ('waiting_for_round_link', 'pending', 'staged', 'uploading')`,
        )
        .all()
        .map((row) => row.path),
    )
  }
}

const fieldColumns = {
  linkedRound: "linked_round",
  roundReceipt: "round_receipt",
  state: "state",
  reason: "reason",
  detail: "detail",
  attempts: "attempts",
  nextAttempt: "next_attempt",
  stagedPath: "staged_path",
  stagedBytes: "staged_bytes",
  stagedSha256: "staged_sha256",
  stagedMeta: "staged_meta",
  inventorySha256: "inventory_sha256",
  inventoryPolicyDigest: "inventory_policy_digest",
  inventoryIntent: "inventory_intent",
  captureID: "capture_id",
  parts: "parts",
} as const

export type RowReader = (collection: string, id: string) => Record<string, unknown> | undefined

export * as SnapshotJobStore from "./jobs"
