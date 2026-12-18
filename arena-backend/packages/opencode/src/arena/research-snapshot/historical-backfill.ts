import { timestampMs } from "./historical-inputs"
import type { MigrationTask, MigrationWorkers } from "./migration-workers"
import type { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isFinalState, type BattleState } from "../domain"
import { hostRepoPath, PRIVATE_REF_PREFIXES } from "../../worktree/layout"
import { SnapshotSkip } from "./archive"
import {
  GitCommandError,
  gitBytes,
  gitText,
  objectFormatOf,
  repositoryEnvironment,
  type ObjectFormat,
  type SnapshotRepository,
} from "./git-objects"
import { repoSource, sourcesDirectory, turnKey } from "./inputs-archive"
import { revisableSkip, type HistoricalAdmission, type JobKind, type SnapshotJobs } from "./jobs"
import { exportSidePatch, type StagedPatch } from "./patch"
import type { EffectiveLimits } from "./policy"
import { freezeRepository, readRepoRecord, REPO_BUNDLE_NAME, type FrozenRef } from "./repo-bundle"
import { SnapshotTransferError, type BackfillStatus } from "./transfer"

/** The backfill admits captures into the live upload queue after checking hosted ownership.
 * A recorded ending tree verifies comparison patches even when the original objects are gone.
 * Only a battle's own frozen bundle or its retained contestant's start-ref namespace can
 * establish historical branches and tags. The canonical checkout's current refs cannot.
 */
type Side = "a" | "b"

const BACKFILL_VERSION = 1
/** A battle that is still open is looked at again this much later. */
const ACTIVE_RECHECK_MS = 5 * 60_000
const MAX_ATTEMPTS = 5
const MAX_BACKOFF_MS = 60 * 60_000
/** Unfinished backfilled jobs above which no further battle is admitted, so the disk use stays bounded. */
const DEFAULT_MAX_BACKLOG = 8
const HISTORICAL_MARKER_NAME = "historical.json"

/** What the control plane has settled for a capture: nothing more is sent for it. */
const SETTLED_REMOTELY = ["ready", "complete", "skipped", "deleted", "expired"]

export type WorklistState = "pending" | "waiting" | "admitted" | "ineligible" | "unrecoverable" | "failed"

export interface ArtifactOutcome {
  /**
   * `admitted`: a job packages it. `skip_reported`: a job reports why it could not be recovered.
   * `remote`: the control plane already holds an answer. `absent`: the battle never had it.
   * `unrecoverable`: nothing identifies it any more, so nothing is reported. `not_admitted`: the
   * job table refused it (its base is gone or another partition holds the slot).
   */
  readonly state: "admitted" | "skip_reported" | "remote" | "absent" | "unrecoverable" | "not_admitted"
  readonly source?: string
  readonly reason?: string
}

export interface WorklistRow {
  readonly turnID: string
  readonly chatID: string
  readonly state: WorklistState
  readonly reason: string | null
  readonly detail: string | null
  readonly artifacts: string | null
  readonly attempts: number
  readonly nextAttempt: number
}

export interface WorklistScope {
  readonly partition: string
  readonly accountID: string
  readonly destination: string
  /** The identity of this desktop's database, which the control plane files captures under. */
  readonly sourceID: string
  readonly now?: () => number
}

/** Read access to the canonical records. The backfill writes none of them. */
export interface HistoricalDocuments {
  row(collection: string, id: string): Record<string, unknown> | undefined
  worktreeOwned?(runID: string, worktree: string): boolean
  /** An artifact with its bytes loaded, or undefined when the record or its file is gone. */
  artifact(id: string): Promise<Record<string, unknown> | undefined>
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** A recorded object ID, or undefined for anything that is not one. Nothing else is handed to Git. */
function oid(value: unknown) {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) ? value : undefined
}

function real(target: string) {
  try {
    return realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

/** The patch a battle stored for its comparison, copied here until the side's job is packaged. */
export function storedPatchSource(root: string, turnID: string, side: Side) {
  return path.join(sourcesDirectory(root), turnKey(turnID), `patch-${side}`)
}

/** The ID of the base-to-side patch a finished battle stored for its comparison. */
export function storedPatchArtifactID(turnID: string, side: Side) {
  return `${turnID}|comparison-base-to-${side}`
}

/**
 * Rebuilds a side's patch from the patch the battle stored, for a side whose ending objects are
 * gone. The stored patch is applied to the base tree in a temporary repository that borrows the
 * project's objects, and is used only when the result is exactly the recorded ending tree. The
 * patch that is sent is then written and verified from those two trees like any other, so its
 * format, limits and denied paths are the live ones. Throws `SnapshotSkip` when the stored patch
 * does not apply or produces another tree. Nothing is written to the user's repository.
 */
export async function exportStoredSidePatch(input: {
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly endTree: string
  /** The file `storedPatchSource` names. */
  readonly patchFile: string
  readonly limits: EffectiveLimits
  readonly destination: string
}): Promise<StagedPatch> {
  const info = await stat(input.patchFile).catch(() => undefined)
  if (!info?.isFile()) throw new SnapshotSkip("missing_object", "historical_stored_patch_gone")
  const objects = await gitText(input.repository, "find_objects_directory", [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ])
  const directory = await mkdtemp(path.join(tmpdir(), "agent-duel-snapshot-recover-"))
  try {
    const home = path.join(directory, "home")
    const worktree = path.join(directory, "repo")
    const globalConfig = path.join(directory, "gitconfig")
    await writeFile(globalConfig, "")
    const env = repositoryEnvironment({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_ATTR_NOSYSTEM: "1",
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_INDEX_FILE: path.join(directory, "index"),
    })
    const init = Bun.spawn(["git", "init", "-q", `--object-format=${objectFormatOf(input.baseTree)}`, worktree], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    if ((await init.exited) !== 0) throw new Error(`git init failed: ${await new Response(init.stderr).text()}`)
    await writeFile(path.join(worktree, ".git", "objects", "info", "alternates"), `${objects}\n`)
    const isolated = { root: worktree }
    await gitBytes(isolated, "read_base_tree", ["read-tree", input.baseTree], { env }).catch(() => {
      throw new SnapshotSkip("missing_object", "historical_base_tree_missing")
    })
    if (info.size > 0) {
      // Git's message can quote the patch; only the outcome leaves this function.
      await gitBytes(
        isolated,
        "apply_stored_patch",
        ["apply", "--cached", "--binary", "--whitespace=nowarn", input.patchFile],
        { env },
      ).catch(() => {
        throw new SnapshotSkip("missing_object", "historical_stored_patch_not_applicable")
      })
    }
    const applied = await gitText(isolated, "write_applied_tree", ["write-tree"], { env })
    // The recorded ending tree is the proof: a stored patch that leads anywhere else is not the side's result.
    if (applied !== input.endTree) throw new SnapshotSkip("missing_object", "historical_stored_patch_mismatch")
    // The temporary repository now holds the ending tree's objects and borrows the base's.
    return await exportSidePatch({
      repository: { root: worktree, gitDir: path.join(worktree, ".git") },
      baseTree: input.baseTree,
      endTree: input.endTree,
      limits: input.limits,
      destination: input.destination,
    })
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The durable worklist, in the same SQLite database as the canonical records and the snapshot jobs.
 * One row per battle of one partition. Rows of another partition are never read or changed, so an
 * account that signs in later finds its predecessor's worklist as it was left.
 */
export class HistoricalWorklist {
  constructor(
    private readonly database: Database,
    private readonly scope: WorklistScope,
    private readonly jobs: SnapshotJobs,
    readonly documents: HistoricalDocuments,
  ) {
    database.run(`CREATE TABLE IF NOT EXISTS arena_snapshot_backfill (
      partition TEXT NOT NULL, turn_id TEXT NOT NULL, account_id TEXT NOT NULL, destination TEXT NOT NULL,
      source_id TEXT NOT NULL, chat_id TEXT NOT NULL, turn_index INTEGER, state TEXT NOT NULL, reason TEXT, detail TEXT,
      artifacts TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(partition, turn_id))`)
    if (!database.query<{ name: string }, []>("PRAGMA table_info(arena_snapshot_backfill)").all().some(column => column.name === "turn_index")) {
      database.transaction(() => {
        database.run("ALTER TABLE arena_snapshot_backfill ADD COLUMN turn_index INTEGER")
        database.run(`UPDATE arena_snapshot_backfill SET turn_index = (
          SELECT json_extract(document, '$.turnIndex') FROM arena_documents WHERE collection = 'turns' AND id = turn_id)`)
      }).immediate()
    }
    database.run(
      "CREATE INDEX IF NOT EXISTS arena_snapshot_backfill_work ON arena_snapshot_backfill(partition, state, next_attempt)",
    )
  }

  get partition() {
    return this.scope.partition
  }

  get accountID() {
    return this.scope.accountID
  }

  get sourceID() {
    return this.scope.sourceID
  }

  now() {
    return (this.scope.now ?? Date.now)()
  }

  private get marker() {
    return `research.snapshots.backfill.v${BACKFILL_VERSION}.${this.scope.partition}`
  }

  /**
   * Lists historical battles including those partially collected under an older policy. A battle
   * created after this is collection's own, and one removed before it is never listed. Returns
   * whether this call did the listing.
   */
  seed() {
    return this.database
      .transaction(() => {
        if (this.database.query("SELECT value FROM arena_metadata WHERE key = ?").get(this.marker)) return false
        const now = this.now()
        this.database
          .query(
            `INSERT OR IGNORE INTO arena_snapshot_backfill (partition, turn_id, account_id, destination, source_id,
            chat_id, turn_index, state, next_attempt, created_at, updated_at)
            SELECT ?1, t.id, ?2, ?3, ?4, json_extract(t.document, '$.chatID'), json_extract(t.document, '$.turnIndex'), 'pending', 0, ?5, ?5
            FROM arena_documents t JOIN arena_documents c ON c.collection = 'chats' AND c.id = json_extract(t.document, '$.chatID')
            WHERE t.collection = 'turns' AND json_extract(c.document, '$.userId') = ?2
            AND COALESCE(json_extract(t.document, '$.accountId'), ?2) = ?2`,
          )
          .run(this.scope.partition, this.scope.accountID, this.scope.destination, this.scope.sourceID, now)
        this.database.query("INSERT INTO arena_metadata (key, value) VALUES (?, ?)").run(this.marker, String(now))
        return true
      })
      .immediate()
  }

  /** Gives the battles that failed on this machine one more pass. Called once per engine start. */
  requeueFailed() {
    this.database
      .query(
        `UPDATE arena_snapshot_backfill SET state = 'pending', attempts = 0, next_attempt = 0, updated_at = ?
        WHERE partition = ? AND state = 'failed'`,
      )
      .run(this.now(), this.scope.partition)
  }

  private static readonly columns = `turn_id AS turnID, chat_id AS chatID, state, reason, detail, artifacts, attempts,
    next_attempt AS nextAttempt`

  get(turnID: string) {
    return (
      this.database
        .query<
          WorklistRow,
          [string, string]
        >(`SELECT ${HistoricalWorklist.columns} FROM arena_snapshot_backfill WHERE partition = ? AND turn_id = ?`)
        .get(this.scope.partition, turnID) ?? undefined
    )
  }

  /** The next battle that is due, a chat at a time. */
  next(now: number) {
    return (
      this.database
        .query<WorklistRow, [string, number]>(
          `SELECT ${HistoricalWorklist.columns} FROM arena_snapshot_backfill
          WHERE partition = ? AND state IN ('pending', 'waiting') AND next_attempt <= ?
          ORDER BY chat_id, turn_index IS NULL, turn_index, turn_id LIMIT 1`,
        )
        .get(this.scope.partition, now) ?? undefined
    )
  }

  /** Rank before filtering retries so a delayed predecessor keeps its place within the chat. */
  nextMigration(now: number, active: readonly MigrationTask[], backlogLimit: number, packaging: boolean) {
    const busyChats = active.filter(task => task.packaging === packaging).map(task => task.chatID)
    // Look past only a turn currently being packaged, and only when selecting recovery.
    // Its immediate successor can prepare. A queued or delayed successor still blocks later turns.
    const lookPast = packaging ? [] : active.filter(task => task.packaging).map(task => task.turnID)
    const preparing = active.filter(task => !task.packaging).map(task => task.turnID)
    const row = this.database.query<Omit<MigrationTask, "packaging"> & { packaging: number }, [string, string, number, number, string, string, number]>(
      `WITH unfinished AS (
        SELECT turn_id, chat_id, MIN(CASE WHEN state NOT IN ('staged','uploading') THEN next_attempt ELSE 9223372036854775807 END) AS due,
          MIN(CASE kind WHEN 'inputs' THEN 2 WHEN 'reads' THEN 1 ELSE 0 END) AS tier FROM arena_snapshot_jobs
        WHERE partition = ?1 AND recovery IS NOT NULL
          AND state IN ('pending','staged','uploading','skipping','cancelling') GROUP BY turn_id, chat_id
      ), candidates AS (
        SELECT b.chat_id, b.turn_id, b.turn_index, COALESCE(j.due,b.next_attempt) AS due,
          j.turn_id IS NOT NULL AS packaging, COALESCE(j.tier,0) AS tier
        FROM arena_snapshot_backfill b LEFT JOIN unfinished j ON j.turn_id = b.turn_id
        WHERE b.partition = ?1 AND (b.state IN ('pending','waiting') OR j.turn_id IS NOT NULL)
        UNION ALL
        SELECT chat_id, turn_id, NULL, due, 1, tier FROM unfinished j WHERE NOT EXISTS (
          SELECT 1 FROM arena_snapshot_backfill b WHERE b.partition = ?1 AND b.turn_id = j.turn_id)
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY tier, turn_index IS NULL, turn_index, turn_id) AS position FROM candidates
        WHERE (packaging OR ?4) AND chat_id NOT IN (SELECT value FROM json_each(?2))
          AND turn_id NOT IN (SELECT value FROM json_each(?5))
      )
      SELECT chat_id AS chatID, turn_id AS turnID, packaging FROM ranked
      WHERE position = 1 AND due <= ?3 AND (packaging OR ?4) AND packaging = ?7
        AND turn_id NOT IN (SELECT value FROM json_each(?6))
      ORDER BY tier, chat_id LIMIT 1`
    ).get(this.partition, JSON.stringify(busyChats), now, Number(this.jobs.historicalBacklog() < backlogLimit),
      JSON.stringify(lookPast), JSON.stringify(preparing), Number(packaging))
    return row ? { ...row, packaging: Boolean(row.packaging) } : undefined
  }

  /** How many battles are still undecided, due or not. */
  open() {
    return (
      this.database
        .query<
          { count: number },
          [string]
        >("SELECT COUNT(*) AS count FROM arena_snapshot_backfill WHERE partition = ? AND state IN ('pending', 'waiting')")
        .get(this.scope.partition)?.count ?? 0
    )
  }

  /** The partition's battles by state. */
  status(): Partial<Record<WorklistState, number>> {
    const rows = this.database
      .query<
        { state: WorklistState; count: number },
        [string]
      >("SELECT state, COUNT(*) AS count FROM arena_snapshot_backfill WHERE partition = ? GROUP BY state")
      .all(this.scope.partition)
    return Object.fromEntries(rows.map((row) => [row.state, row.count]))
  }

  settle(
    turnID: string,
    patch: {
      readonly state: WorklistState
      readonly reason?: string | null
      readonly detail?: string | null
      readonly artifacts?: Readonly<Record<string, ArtifactOutcome>>
      readonly attempts?: number
      readonly nextAttempt?: number
    },
  ) {
    this.database
      .query(
        `UPDATE arena_snapshot_backfill SET state = ?1, reason = ?2, detail = ?3,
        artifacts = COALESCE(?4, artifacts), attempts = COALESCE(?5, attempts), next_attempt = COALESCE(?6, next_attempt),
        updated_at = ?7 WHERE partition = ?8 AND turn_id = ?9`,
      )
      .run(
        patch.state,
        patch.reason ?? null,
        patch.detail?.slice(0, 512) ?? null,
        patch.artifacts ? JSON.stringify(patch.artifacts) : null,
        patch.attempts ?? null,
        patch.nextAttempt ?? null,
        this.now(),
        this.scope.partition,
        turnID,
      )
  }

  /** A battle whose records are gone has nothing to recover and leaves no trace here. */
  remove(turnID: string) {
    this.database
      .query("DELETE FROM arena_snapshot_backfill WHERE partition = ? AND turn_id = ?")
      .run(this.scope.partition, turnID)
  }

  /** The turn record as stored, to tell later whether it changed. */
  storedTurn(turnID: string) {
    return (
      this.database
        .query<
          { document: string },
          [string]
        >("SELECT document FROM arena_documents WHERE collection = 'turns' AND id = ?")
        .get(turnID)?.document ?? undefined
    )
  }

  /** The IDs of a turn's runs, for a turn that does not name them. */
  runIDs(turnID: string) {
    return this.database
      .query<{ id: string }, [string]>(
        "SELECT id FROM arena_documents WHERE collection = 'runs' AND json_extract(document, '$.turnID') = ? ORDER BY id",
      )
      .all(turnID)
      .map((row) => row.id)
  }

  /**
   * Admits a battle's recovered artifacts and closes its row in one transaction, but only while
   * the turn record is still the one that was examined: a battle resumed, voted on or removed
   * meanwhile is decided again. Returns each artifact's outcome, or undefined when the turn changed.
   */
  commit(
    turnID: string,
    examined: string,
    admissions: readonly HistoricalAdmission[],
    outcomes: Readonly<Record<string, ArtifactOutcome>>,
  ) {
    return this.database
      .transaction(() => {
        const chatID = this.get(turnID)?.chatID
        if (
          !chatID ||
          this.documents.row("chats", chatID)?.userId !== this.accountID ||
          (this.documents.row("turns", turnID)?.accountId ?? this.accountID) !== this.accountID ||
          this.storedTurn(turnID) !== examined
        )
          return undefined
        const result: Record<string, ArtifactOutcome> = { ...outcomes }
        let admitted = 0
        for (const admission of admissions) {
          const key = artifactKey(admission.kind, admission.side)
          const source = text(admission.recovery.recoveredFrom)
          if (!this.jobs.admitHistorical(admission)) {
            result[key] = { state: "not_admitted", ...(source ? { source } : {}) }
            continue
          }
          admitted++
          if (admission.alreadyStored) continue
          result[key] = admission.skip
            ? { state: "skip_reported", reason: admission.skip.detail, ...(source ? { source } : {}) }
            : { state: "admitted", ...(source ? { source } : {}) }
        }
        this.settle(turnID, {
          state: admitted > 0 || result.base?.state === "remote" ? "admitted" : "unrecoverable",
          reason: admitted > 0 || result.base?.state === "remote" ? null : "nothing_recovered",
          artifacts: result,
        })
        return result
      })
      .immediate()
  }
}

export function artifactKey(kind: JobKind, side?: Side) {
  return side ? `${kind}:${side}` : kind
}

/** What the git recovery found for a battle, handed to the input recovery as its context. */
export interface HistoricalProvenance {
  readonly base: { readonly tree: string; readonly source: "frozen_tree" | "start_commit_only" }
  readonly startCommit?: string
  readonly sides: Readonly<Partial<Record<Side, { readonly endTree?: string; readonly source: string }>>>
}

/** One battle whose staged inputs and external reads may be recoverable from local evidence. */
export interface HistoricalInputsRequest {
  /** `$PASEO_HOME/arena/research-snapshots`. Materialize into `inputsSource` and `readsSource` under it. */
  readonly directory: string
  readonly turnID: string
  readonly chatID: string
  readonly projectID: string
  readonly repository: SnapshotRepository
  /** The turn record as stored, read-only. */
  readonly turn: Readonly<Record<string, unknown>>
  /** The sides that have a run, with the run record as stored. Reads are asked for these only. */
  readonly sides: readonly {
    readonly side: Side
    readonly runID: string
    readonly run: Readonly<Record<string, unknown>>
  }[]
  /** Whether each artifact is still wanted; one the control plane already settled is not. */
  readonly deniedPaths: readonly string[]
  readonly wanted: { readonly inputs: boolean; readonly reads: readonly Side[] }
  readonly provenance: HistoricalProvenance
  readonly documents: HistoricalDocuments
  readonly signal: AbortSignal
}

/**
 * A candidate the input recovery materialized on disk in the layout the collector packages
 * (`frozen.json` and `ignored/` for inputs, `log.jsonl` and `blobs/` for reads), or why it could not.
 */
export type HistoricalCandidate =
  | { readonly status: "materialized"; readonly provenance: Readonly<Record<string, unknown>> }
  | { readonly status: "unavailable"; readonly reason: string; readonly provenance?: Readonly<Record<string, unknown>> }

export interface HistoricalInputsResult {
  readonly inputs?: HistoricalCandidate
  readonly reads?: Readonly<Partial<Record<Side, HistoricalCandidate>>>
}

/** Implemented by `historical-inputs.ts`. Must be safe to call again for the same battle. */
export interface HistoricalInputs {
  recoverInputs(request: HistoricalInputsRequest): Promise<HistoricalInputsResult>
}

export interface HistoricalBackfillOptions {
  readonly worklist: HistoricalWorklist
  readonly jobs: SnapshotJobs
  readonly transfer: {
    backfillStatus(input: {
      sourceID: string
      turnID: string
      chatID: string
      projectID: string
    }): Promise<BackfillStatus>
  }
  /** `$PASEO_HOME/arena/research-snapshots`. */
  readonly directory: string
  readonly deniedPathsFor: (projectRoot: string) => Promise<readonly string[] | undefined>
  readonly inputs?: HistoricalInputs
  /** Called once jobs were admitted, so the collector looks at them. */
  readonly wake?: () => void
  readonly migration?: {
    readonly workers: MigrationWorkers
    readonly packageTurn: (turnID: string, signal: AbortSignal) => Promise<void>
  }
  readonly maxBacklog?: number
}

/**
 * `done`: every battle is decided. `pending`: some wait (a running battle, a retry, the pass was
 * stopped); call again later. `unavailable`: the control plane does not take a backfill now (an
 * older one, collection off, the account refused); nothing was decided, and the next start asks again.
 */
export type BackfillPass = "done" | "pending" | "unavailable"

class PassUnavailable extends Error {}

interface ResolvedRepository {
  readonly repository: SnapshotRepository
  readonly gitDir: string | null
  readonly objectFormat: ObjectFormat
}

/**
 * The chat's own repository, or undefined when it is not there now. A recorded Git directory is
 * used as recorded. Without one, the recorded root must itself be a checkout's top level, so a
 * project that was deleted inside another repository never resolves to that other repository.
 */
async function resolveRepository(root: string, gitDir: string | undefined): Promise<ResolvedRepository | undefined> {
  const repository: SnapshotRepository = gitDir ? { gitDir, root } : { root }
  try {
    if (!gitDir) {
      const top = await gitText(repository, "read_toplevel", ["rev-parse", "--show-toplevel"])
      if (real(top) !== real(root)) return undefined
    }
    const format = await gitText(repository, "read_object_format", ["rev-parse", "--show-object-format"])
    return { repository, gitDir: gitDir ?? null, objectFormat: format === "sha256" ? "sha256" : "sha1" }
  } catch {
    return undefined
  }
}

async function objectType(repository: SnapshotRepository, id: string) {
  return gitText(repository, "read_object_type", ["cat-file", "-t", id]).catch(() => undefined)
}

/** The tree a commit or tree names, or undefined when the object is gone. */
async function treeOf(repository: SnapshotRepository, id: string) {
  return gitText(repository, "read_tree_id", ["rev-parse", "--verify", "--quiet", `${id}^{tree}`]).catch(
    () => undefined,
  )
}

interface BaseDecision {
  readonly tree: string
  readonly anchorRef: string
  readonly anchorCommit: string
  readonly source: "frozen_tree" | "start_commit_only"
  readonly present: boolean
}

export class HistoricalBackfill {
  private requeued = false

  constructor(private readonly options: HistoricalBackfillOptions) {}

  /** The partition's battles by worklist state. */
  status() {
    return this.options.worklist.status()
  }

  /** Process due historical work until the queue drains, capacity runs out, or a retry is due later. */
  async run(signal: AbortSignal): Promise<BackfillPass> {
    const { worklist, jobs } = this.options
    try {
      const migration = this.options.migration
      if (migration) {
        return await migration.workers.exclusive(async (): Promise<BackfillPass> => {
          this.seed()
          await migration.workers.drain(signal,
            (active, packaging) => worklist.nextMigration(worklist.now(), active, this.options.maxBacklog ?? DEFAULT_MAX_BACKLOG, packaging),
            async task => {
              if (task.packaging) return migration.packageTurn(task.turnID, signal)
              const row = worklist.get(task.turnID)
              if (row) await this.prepare(row, signal)
            })
          return worklist.open() || jobs.historicalBacklog() ? "pending" : "done"
        }) ?? "pending"
      }
      this.seed()
      for (;;) {
        if (signal.aborted) return "pending"
        const row = worklist.next(worklist.now())
        if (!row) break
        if (jobs.historicalBacklog() >= (this.options.maxBacklog ?? DEFAULT_MAX_BACKLOG)) return "pending"
        await this.prepare(row, signal)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      return worklist.open() === 0 ? "done" : "pending"
    } catch (error) {
      if (error instanceof PassUnavailable) return "unavailable"
      // The store closed under the pass, or the table could not be read: the next call starts over.
      if (!signal.aborted) console.warn("[arena-research-snapshot] Historical backfill pass stopped", errorName(error))
      return "pending"
    }
  }

  private seed() {
    this.options.worklist.seed()
    if (this.requeued) return
    this.options.worklist.requeueFailed()
    this.requeued = true
  }

  private async prepare(row: WorklistRow, signal: AbortSignal) {
    const key = turnKey(row.turnID)
    this.options.jobs.preparingHistoricalSources.add(key)
    try {
      await this.decide(row, signal)
    } finally {
      this.options.jobs.preparingHistoricalSources.delete(key)
    }
  }

  private async decide(row: WorklistRow, signal: AbortSignal) {
    const { worklist } = this.options
    try {
      await this.recover(row, signal)
    } catch (error) {
      if (error instanceof PassUnavailable) throw error
      if (signal.aborted) return
      const attempts = row.attempts + 1
      const failed = attempts >= MAX_ATTEMPTS
      const wait = Math.max(
        Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (attempts - 1)),
        error instanceof SnapshotTransferError ? (error.retryAfterMs ?? 0) : 0,
      )
      // An error's message can name a path under the home directory; only what kind it was is kept.
      worklist.settle(row.turnID, {
        state: failed ? "failed" : "pending",
        reason: failed ? "recovery_failed" : "retry",
        detail: errorName(error),
        attempts,
        nextAttempt: worklist.now() + wait,
      })
      console.warn("[arena-research-snapshot] Historical battle not recovered yet", {
        state: failed ? "failed" : "retry",
        detail: errorName(error),
      })
    }
  }

  private async recover(row: WorklistRow, signal: AbortSignal) {
    const { worklist, jobs, directory } = this.options
    const { turnID } = row
    const examined = worklist.storedTurn(turnID)
    const turn = worklist.documents.row("turns", turnID)
    // A removed battle is not recovered, and nothing of it is reported.
    if (!examined || !turn) return worklist.remove(turnID)
    const chatID = text(turn.chatID)
    const chat = chatID ? worklist.documents.row("chats", chatID) : undefined
    if (!chatID || !chat) return worklist.remove(turnID)
    if (chat.userId !== worklist.accountID || (turn.accountId ?? chat.userId) !== worklist.accountID) return worklist.settle(turnID, { state: "ineligible", reason: "not_owned" })
    const claims = jobs.claims(turnID)
    if (claims.some((claim) => claim.partition !== worklist.partition)) {
      return worklist.settle(turnID, { state: "ineligible", reason: "claimed_elsewhere" })
    }
    const local = jobs.forTurn(turnID)
    if (local.some((job) => ["cancelled", "cancelling", "expired"].includes(job.state) && job.kind === "base")) {
      return worklist.settle(turnID, { state: "ineligible", reason: "local_base_removed" })
    }
    if (local.some((job) => ["waiting_for_round_link", "preparing_round_diff", "pending", "staged", "uploading", "skipping", "cancelling"].includes(job.state))) {
      return worklist.settle(turnID, {
        state: "waiting",
        reason: "collection_in_progress",
        nextAttempt: worklist.now() + ACTIVE_RECHECK_MS,
      })
    }
    if (turn.state === "creation_failed")
      return worklist.settle(turnID, { state: "ineligible", reason: "battle_not_started" })
    // A battle that is still open can be resumed, replied to and finalized again. It is looked at
    // again later and recovered once it is over.
    if (!isFinalState(turn.state as BattleState) || chat.activeTurnID === turnID) {
      return worklist.settle(turnID, {
        state: "waiting",
        reason: "battle_active",
        nextAttempt: worklist.now() + ACTIVE_RECHECK_MS,
      })
    }
    const root = record(chat.repository) ? text(chat.repository.root) : undefined
    const projectID = record(chat.repository) ? text(chat.repository.projectID) : undefined
    if (!root || !projectID) return worklist.settle(turnID, { state: "ineligible", reason: "no_repository" })

    // Asked before anything is read from the repository or written to disk.
    const remote = await this.options.transfer
      .backfillStatus({ sourceID: worklist.sourceID, turnID, chatID, projectID })
      .catch((error: unknown) => {
        // An older control plane (no such action), collection switched off, or the account refused.
        if (error instanceof SnapshotTransferError && [400, 401, 403, 404].includes(error.status))
          throw new PassUnavailable()
        throw error
      })
    if (remote.status === "not_eligible" && remote.reason === "battle_not_ready") {
      throw new Error("Historical metadata pending")
    }
    if (remote.status !== "eligible") {
      return worklist.settle(turnID, {
        state: "ineligible",
        reason: remote.status.slice(0, 64),
        ...(remote.reason ? { detail: remote.reason } : {}),
      })
    }
    const epochs = new Map(
      remote.captures.map((capture) => [artifactKey(capture.kind, capture.side), capture.epoch ?? 0]),
    )
    const settled = new Map(
      (remote.captures ?? [])
        .filter(
          (capture) =>
            SETTLED_REMOTELY.includes(capture.status) &&
            !(capture.status === "skipped" && revisableSkip(capture.skipReason)),
        )
        .map((capture) => [artifactKey(capture.kind, capture.side), capture.status] as const),
    )
    const outcomes: Record<string, ArtifactOutcome> = {}
    for (const [key, status] of settled) outcomes[key] = { state: "remote", reason: status }
    // A terminal base prevents adding its dependent captures. A ready one needs only a local receipt.
    const remoteBase = settled.get("base")
    if (remoteBase && remoteBase !== "ready" && remoteBase !== "complete") {
      return worklist.settle(turnID, { state: "ineligible", reason: `base_${remoteBase}`, artifacts: outcomes })
    }

    if (settled.size === 7)
      return worklist.settle(turnID, { state: "admitted", reason: "complete_remotely", artifacts: outcomes })
    const deniedPaths = await this.options.deniedPathsFor(root)
    if (!deniedPaths) throw new PassUnavailable()
    const checkout = record(chat.canonicalCheckout) ? text(chat.canonicalCheckout.commonGitDir) : undefined
    const resolved = await resolveRepository(root, checkout)
    // The project may be on a volume that is not mounted now; that is retried, then given up on.
    if (!resolved) throw new RepositoryUnavailable()
    const { repository } = resolved

    const engine = record(turn.build) ? turn.build : {}
    const common = { turnID, chatID, projectID, projectRoot: root, gitDir: resolved.gitDir, engine }
    const provenance = (source: string, more: Record<string, unknown> = {}) => ({
      source: "backfill",
      version: BACKFILL_VERSION,
      recoveredFrom: source,
      ...more,
    })

    const base = await this.base(repository, turn)
    if (!base) {
      // Neither a frozen tree nor a start commit that still resolves: no capture can be named.
      return worklist.settle(turnID, { state: "unrecoverable", reason: "base_unknown", artifacts: outcomes })
    }
    const anchored = { ...common, baseTree: base.tree, anchorRef: base.anchorRef, anchorCommit: base.anchorCommit }
    const storedBase = remote.captures.find((capture) => capture.kind === "base" && capture.status === "ready")
    if (storedBase && storedBase.baseTree !== base.tree) {
      return worklist.settle(turnID, { state: "unrecoverable", reason: "remote_base_mismatch", artifacts: outcomes })
    }
    if (!base.present && !storedBase) {
      // The sides, inputs and history all wait for the base and are skipped with it.
      const admission: HistoricalAdmission = {
        ...anchored,
        kind: "base",
        recovery: provenance(base.source, { preTurn: true }),
        remoteEpoch: epochs.get("base") ?? 0,
        skip: { reason: "missing_object", detail: "historical_base_missing" },
      }
      return this.commit(row, examined, [admission], outcomes)
    }
    const admissions: HistoricalAdmission[] =
      local.some((job) => job.kind === "base" && job.state === "done") && storedBase
        ? []
        : [
            {
              ...anchored,
              kind: "base",
              recovery: provenance(base.source, { preTurn: true }),
              alreadyStored: !!storedBase,
            },
          ]

    const comparisonID = text(turn.comparisonID)
    const comparison = comparisonID ? worklist.documents.row("comparisons", comparisonID) : undefined
    const matchedComparison =
      comparison?.turnID === turnID && comparison.baseTree === base.tree && comparison.baseCommit === turn.frozenBaseSHA
        ? comparison
        : undefined
    const runIDs = record(turn.runIDs) ? turn.runIDs : {}
    const unnamed =
      text(runIDs.a) && text(runIDs.b) ? [] : worklist.runIDs(turnID).map((id) => worklist.documents.row("runs", id))
    const sides: { side: Side; runID: string; run: Record<string, unknown>; endTree?: string; source: string }[] = []
    for (const side of ["a", "b"] as const) {
      const named = text(runIDs[side])
      const run = named ? worklist.documents.row("runs", named) : unnamed.find((candidate) => candidate?.side === side)
      const runID = named ?? text(run?._id)
      if (!run || !runID || run.turnID !== turnID || run.side !== side) {
        outcomes[artifactKey("side", side)] ??= { state: "absent", reason: "no_run" }
        outcomes[artifactKey("reads", side)] ??= { state: "absent", reason: "no_run" }
        continue
      }
      if (signal.aborted) return
      const decided = settled.has(artifactKey("side", side))
        ? { endTree: oid(run.finalTree), source: "remote" }
        : await this.side({
            repository,
            turnID,
            side,
            run,
            comparisonTree:
              matchedComparison?.[side + "Commit"] === run.finalCommit && oid(run.finalCommit)
                ? oid(matchedComparison?.[side + "Tree"])
                : undefined,
          })
      sides.push({ side, runID, run, ...(decided.endTree ? { endTree: decided.endTree } : {}), source: decided.source })
      if (settled.has(artifactKey("side", side))) continue
      if (!decided.endTree) {
        outcomes[artifactKey("side", side)] = {
          state: decided.source === "not_finalized" ? "absent" : "unrecoverable",
          reason: decided.source,
        }
        continue
      }
      admissions.push({
        ...common,
        kind: "side",
        side,
        baseTree: base.tree,
        anchorRef: text(run.permanentRef) ?? "",
        anchorCommit: decided.anchorCommit ?? decided.endTree,
        endTree: decided.endTree,
        recovery: provenance(decided.source, { base: base.source, ...(decided.details ?? {}) }),
        ...(decided.skip ? { skip: { reason: "missing_object", detail: decided.skip } } : {}),
      })
    }

    const startCommit =
      oid(record(turn.baseSnapshot) ? turn.baseSnapshot.canonicalHead : undefined) ?? oid(turn.frozenBaseSHA)
    if (!settled.has("repo")) {
      if (signal.aborted) return
      const history = await this.history({ resolved, turnID, startCommit, sides, battleTime: timestampMs(turn.createdAt) })
      admissions.push({
        ...anchored,
        kind: "repo",
        recovery: provenance(history.source, {
          ...history.details,
          preTurn: true,
          history: { start_commit_only: "commit_only", start_refs: "start_refs", frozen_record: "full" }[
            history.source
          ],
        }),
        ...(history.skip ? { skip: history.skip } : {}),
      })
    }

    const wanted = {
      inputs: !settled.has("inputs"),
      reads: sides.map((entry) => entry.side).filter((side) => !settled.has(artifactKey("reads", side))),
    }
    if (wanted.inputs || wanted.reads.length) {
      if (signal.aborted) return
      const recovered = await this.inputs({
        directory,
        deniedPaths,
        turnID,
        chatID,
        projectID,
        repository,
        turn,
        sides: sides.map(({ side, runID, run }) => ({ side, runID, run })),
        wanted,
        provenance: {
          base: { tree: base.tree, source: base.source },
          ...(startCommit ? { startCommit } : {}),
          sides: Object.fromEntries(
            sides.map((entry) => [
              entry.side,
              { ...(entry.endTree ? { endTree: entry.endTree } : {}), source: entry.source },
            ]),
          ),
        },
        documents: worklist.documents,
        signal,
      })
      const candidate = (found: HistoricalCandidate | undefined, missing: string) => ({
        recovery: provenance(found?.status === "materialized" ? "local_evidence" : "unavailable", {
          preTurn: false,
          evidence: found?.provenance ?? {},
        }),
        ...(found?.status === "materialized"
          ? {}
          : {
              skip: {
                reason: "inputs_not_frozen",
                detail: `${missing}:${(found?.reason ?? "no_evidence").slice(0, 64)}`,
              },
            }),
      })
      if (wanted.inputs)
        admissions.push({
          ...anchored,
          kind: "inputs",
          ...candidate(recovered.inputs, "historical_inputs_unavailable"),
        })
      for (const side of wanted.reads) {
        const entry = sides.find((item) => item.side === side)!
        admissions.push({
          ...anchored,
          kind: "reads",
          side,
          // A reads job is filed under the finalization it follows; a finished battle has one.
          endTree: `${entry.endTree ?? "none"}@historical`,
          ...candidate(recovered.reads?.[side], "historical_reads_unavailable"),
        })
      }
    }
    if (signal.aborted) return
    this.commit(
      row,
      examined,
      admissions.map((job) => ({ ...job, remoteEpoch: epochs.get(artifactKey(job.kind, job.side)) ?? 0 })),
      outcomes,
    )
  }

  private commit(
    row: WorklistRow,
    examined: string,
    admissions: readonly HistoricalAdmission[],
    outcomes: Readonly<Record<string, ArtifactOutcome>>,
  ) {
    const { worklist } = this.options
    const result = worklist.commit(row.turnID, examined, admissions, outcomes)
    // The battle changed while it was examined. It stays due and is decided again from its new record.
    if (!result) return
    this.options.wake?.()
  }

  /** The tree both sides started from, and whether it is still in the repository. */
  private async base(repository: SnapshotRepository, turn: Record<string, unknown>): Promise<BaseDecision | undefined> {
    const snapshot = record(turn.baseSnapshot) ? turn.baseSnapshot : undefined
    const frozenCommit = oid(turn.frozenBaseSHA)
    const frozenTree = oid(snapshot?.tree)
    if (frozenTree) {
      const present = (await objectType(repository, frozenTree)) === "tree"
      // The collector checks the anchor's tree; a tree names itself when its commit is gone.
      const anchorCommit =
        present && frozenCommit && (await treeOf(repository, frozenCommit)) === frozenTree ? frozenCommit : frozenTree
      return {
        tree: frozenTree,
        anchorRef: text(snapshot?.permanentRef) ?? "",
        anchorCommit,
        source: "frozen_tree",
        present,
      }
    }
    // Before frozen trees a turn recorded only the commit it started from.
    const tree = frozenCommit ? await treeOf(repository, frozenCommit) : undefined
    if (!frozenCommit || !tree) return undefined
    return { tree, anchorRef: "", anchorCommit: frozenCommit, source: "start_commit_only", present: true }
  }

  /** A side's ending tree and where its patch will come from. */
  private async side(input: {
    readonly repository: SnapshotRepository
    readonly turnID: string
    readonly side: Side
    readonly run: Record<string, unknown>
    readonly comparisonTree: string | undefined
  }): Promise<{
    readonly endTree?: string
    readonly anchorCommit?: string
    readonly source: string
    readonly skip?: string
    readonly details?: Record<string, unknown>
  }> {
    const { repository, run } = input
    const finalCommit = oid(run.finalCommit)
    const finalTree = oid(run.finalTree) ?? input.comparisonTree
    if (!finalCommit && !finalTree) return { source: "not_finalized" }
    const commitTree = finalCommit ? await treeOf(repository, finalCommit) : undefined
    if (finalTree && (await objectType(repository, finalTree)) === "tree") {
      return {
        endTree: finalTree,
        anchorCommit: finalCommit && commitTree === finalTree ? finalCommit : finalTree,
        source: "ending_tree",
      }
    }
    // An older run recorded its result commit without the tree.
    if (!finalTree && finalCommit && commitTree)
      return { endTree: commitTree, anchorCommit: finalCommit, source: "ending_commit" }
    // Without a recorded ending tree nothing can prove a patch, so none is sent.
    if (!finalTree) return { source: "end_tree_unknown" }
    const stored = await this.storedPatch(input.turnID, input.side)
    if (!stored) return { endTree: finalTree, source: "ending_tree", skip: "historical_side_missing" }
    return {
      endTree: finalTree,
      source: "stored_patch",
      details: { storedPatchSha256: stored.sha256, storedPatchBytes: stored.bytes },
    }
  }

  /** Copies the patch the battle stored to where the collector packages it from. */
  private async storedPatch(turnID: string, side: Side) {
    const artifact = await this.options.worklist.documents.artifact(storedPatchArtifactID(turnID, side))
    if (!artifact || artifact.kind !== "patch" || artifact.turnID !== turnID || artifact.truncated === true)
      return undefined
    if (artifact.compression !== undefined && artifact.compression !== "none") return undefined
    if (!(artifact.data instanceof Uint8Array)) return undefined
    const bytes = Buffer.from(artifact.data)
    const target = storedPatchSource(this.options.directory, turnID, side)
    const partial = `${target}.partial-${randomUUID()}`
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    try {
      await writeFile(partial, bytes, { mode: 0o600 })
      await rename(partial, target)
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined)
      throw error
    }
    return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
  }

  /** Read the immutable-at-admission ref namespace only from a surviving, uniquely owned contestant host. */
  private async recordedRefs(
    root: string,
    startCommit: string,
    sides: readonly { runID: string; run: Record<string, unknown> }[],
  ) {
    const allowed = path.join(real(root), ".agent-duel", "worktrees")
    for (const { runID, run } of sides) {
      const tree = text(run.worktree)
      if (!tree || run.worktreeRemovedAt || !this.options.worklist.documents.worktreeOwned?.(runID, tree)) continue
      if (
        path.dirname(real(tree)) !== allowed ||
        real(hostRepoPath(tree)) !== path.join(allowed, path.basename(tree) + ".git")
      )
        continue
      const host = real(hostRepoPath(tree))
      const common = await gitText({ root: tree }, "read_worktree_host", [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]).catch(() => undefined)
      if (!common || real(common) !== host) continue
      const prefix = "refs/agent-duel/start/"
      const listing = await gitText({ root: tree, gitDir: host }, "read_battle_start_refs", [
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        prefix,
      ]).catch(() => "")
      const refs: FrozenRef[] = []
      for (const line of listing.split("\n")) {
        const [object, name] = line.split(" ")
        if (!oid(object) || !name?.startsWith(prefix)) continue
        const ref = "refs/" + name.slice(prefix.length)
        if (!/^refs\/(heads|tags|remotes)\//.test(ref) || PRIVATE_REF_PREFIXES.some((value) => ref.startsWith(value)))
          continue
        refs.push({ name: ref, oid: object! })
      }
      const branch = text(run.branchAtRun)
      const head =
        branch && refs.find((ref) => [branch, "refs/heads/" + branch].includes(ref.name) && ref.oid === startCommit)
      if (head) return { refs, ref: head.name, objects: path.join(host, "objects") }
    }
    return undefined
  }

  /**
   * The history bundle's source. Refs come only from a freeze of the battle itself that survived
   * on disk. Today's refs are never read: they say nothing about what the battle started with.
   */
  private async history(input: {
    readonly resolved: ResolvedRepository
    readonly turnID: string
    readonly battleTime: number | undefined
    readonly startCommit: string | undefined
    readonly sides: readonly { runID: string; run: Record<string, unknown> }[]
  }): Promise<{
    readonly source: "frozen_record" | "start_refs" | "start_commit_only"
    readonly details: Record<string, unknown>
    readonly skip?: { readonly reason: string; readonly detail: string }
  }> {
    const { repository, objectFormat } = input.resolved
    const { startCommit } = input
    const destination = repoSource(this.options.directory, input.turnID)
    const unproven = { refs: "not_recovered" }
    if (!startCommit || (await objectType(repository, startCommit)) !== "commit") {
      return {
        source: "start_commit_only",
        details: unproven,
        skip: { reason: "repo_not_frozen", detail: "historical_start_commit_missing" },
      }
    }
    const frozen = await readRepoRecord(destination)
    const marker = await readFile(path.join(destination, HISTORICAL_MARKER_NAME), "utf8").then(
      (value) => JSON.parse(value) as { startCommit?: string; source?: "start_refs" | "start_commit_only" },
      () => undefined,
    )
    const intact = frozen
      ? await stat(path.join(destination, frozen.pinned ? "pinned.git" : REPO_BUNDLE_NAME)).then(
          (info) => frozen.pinned ? info.isDirectory() : info.size === frozen.bundleBytes,
          () => false,
        )
      : false
    // A record this backfill did not write, with refs, for this very start commit: the battle's own freeze.
    if (frozen && intact && !marker && frozen.refs.length > 0 && frozen.head.oid === startCommit) {
      return { source: "frozen_record", details: { refs: frozen.refs.length, frozenAt: frozen.frozenAt } }
    }
    const details = { ...unproven, startCommit }
    if (frozen && intact && marker?.startCommit === startCommit) {
      return marker.source === "start_refs"
        ? { source: "start_refs", details: { refs: frozen.refs.length, symbolicRefs: "not_recorded" } }
        : { source: "start_commit_only", details }
    }
    const recorded = await this.recordedRefs(repository.root, startCommit, input.sides)
    const source = recorded ? "start_refs" : "start_commit_only"
    try {
      const shallow = await gitText(repository, "read_shallow", ["rev-parse", "--is-shallow-repository"])
      await rm(destination, { recursive: true, force: true })
      await mkdir(destination, { recursive: true, mode: 0o700 })
      // Written first, so a bundle left by an interrupted pass is never taken for the battle's own freeze.
      await writeFile(path.join(destination, HISTORICAL_MARKER_NAME), `${JSON.stringify({ startCommit, source })}\n`, {
        mode: 0o600,
      })
      await freezeRepository({
        pinObjects: true,
        repository,
        frozen: {
          objectFormat,
          head: { oid: startCommit, ref: recorded?.ref ?? null },
          refs: recorded?.refs ?? [],
          shallow: shallow === "true",
        },
        ...(recorded ? { alternates: [recorded.objects] } : {}),
        destination,
        now: new Date(input.battleTime ?? this.options.worklist.now()).toISOString(),
      })
      return { source, details: recorded ? { refs: recorded.refs.length, symbolicRefs: "not_recorded" } : details }
    } catch (error) {
      await rm(destination, { recursive: true, force: true }).catch(() => undefined)
      const skip =
        error instanceof SnapshotSkip
          ? { reason: error.reason, detail: `historical:${error.detail}` }
          : {
              reason: "repo_not_frozen",
              detail: `historical_freeze_failed:${error instanceof GitCommandError ? error.operation : "error"}`,
            }
      return { source: "start_commit_only", details, skip }
    }
  }

  /** Asks the input recovery, which may fail without costing the battle its Git captures. */
  private async inputs(request: HistoricalInputsRequest): Promise<HistoricalInputsResult> {
    if (!this.options.inputs) return {}
    try {
      return await this.options.inputs.recoverInputs(request)
    } catch (error) {
      console.warn("[arena-research-snapshot] Historical inputs were not recovered", errorName(error))
      const failed = { status: "unavailable", reason: "recovery_failed" } as const
      return { inputs: failed, reads: { a: failed, b: failed } }
    }
  }
}

class RepositoryUnavailable extends Error {
  constructor() {
    super("The project's repository is not available")
    this.name = "repository_unavailable"
  }
}

function errorName(error: unknown) {
  if (error instanceof SnapshotTransferError) return `transfer_${error.status}${error.code ? `_${error.code}` : ""}`
  if (error instanceof GitCommandError) return `git_${error.operation}`
  return error instanceof Error ? error.name : "error"
}

export * as SnapshotHistoricalBackfill from "./historical-backfill"
