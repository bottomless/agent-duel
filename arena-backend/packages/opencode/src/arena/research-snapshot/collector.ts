import { projectRecipe, type ProjectFrame } from "./inputs-archive"
import { ProjectFrameCache } from "./project-frame-cache"
import { fileInventory, inventoryKind } from "./inventory"
import type { MigrationWorkers } from "./migration-workers"
import { createReadStream } from "node:fs"
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, rm, rmdir, stat } from "node:fs/promises"
import path from "node:path"
import { exportTreeArchive, SnapshotSkip } from "./archive"
import { environmentSearch, environmentSource, exportEnvironment } from "./environment"
import { exportServices, SERVICES_FORMAT_VERSION, servicesSource } from "./service-data"
import { startedContainers } from "./services"
import { gitText, MissingObjectError, type SnapshotRepository } from "./git-objects"
import {
  exportInputsArchive,
  exportReadsArchive,
  inputsSource,
  READS_LOG_NAME,
  readsSource,
  repoSource,
  sourcesDirectory,
  turnKey,
} from "./inputs-archive"
import { baseJobID, pacedUpload, uploadRank, type SnapshotJob, type SnapshotJobs } from "./jobs"
import { rememberHistoryProjection } from "./history-checkpoint"
import { makeGitDelta, makePinnedRepoDelta, rememberGit } from "./incremental-git"
import { CONTENT_INDEX_PAGE_SIZE, knownSupplementalObjects, supplementalEncoder, rememberInputs, uploadedContentHashes } from "./incremental-inputs"
import { exportSidePatch } from "./patch"
import { verifyRepoBundle } from "./repo-bundle"
import { exportStoredSidePatch, storedPatchSource } from "./historical-backfill"
import { DEFAULT_LOCAL_EXPIRY_MS, effectiveLimits, readSnapshotSettings, type CollectionPolicy, type EffectiveLimits } from "./policy"
import { SnapshotTransferError, type CaptureIdentity, type SnapshotTransfer, type UploadedPart } from "./transfer"

const MAX_RETRY_MS = 60_000
const MAX_EXPORT_RETRY_MS = 15 * 60_000
const BASE_WAIT_MS = 15_000
const POLICY_TTL_MS = 5 * 60_000
const IDLE_CHECK_MS = 5 * 60_000
const SOURCE_SWEEP_MS = 60 * 60_000
const LOCK_RETRY_MS = 1000
/** Longer than a waiter's retry, so an engine that stepped aside does not take the lock straight back. */
const LOCK_YIELD_MS = 2 * LOCK_RETRY_MS
/** A live base waits at most this long after admission for its turn's staged inputs to freeze. */
export const INITIAL_FREEZE_WAIT_MS = 2 * 60_000

export interface CollectorWarning {
  readonly jobID: string
  readonly state: string
  readonly reason?: string
  readonly status?: number
  readonly retryAt?: number
}

export interface CollectorOptions {
  readonly records?: Pick<import("../research").ResearchUploader, "nextAttemptAt" | "flush">
  readonly detector?: import("./regenerable").KondoDetector
  readonly historicalProgress?: () => void
  readonly migrationWorkers?: MigrationWorkers
  readonly jobs: SnapshotJobs
  readonly transfer: SnapshotTransfer
  readonly sourceID: string
  /** `$PASEO_HOME/arena/research-snapshots`; staged files live in its `staging` directory. */
  readonly directory: string
  readonly warn: (warning: CollectorWarning) => void
  /**
   * Resolves once every external input recorded so far for the side is on disk. A side's reads are
   * packaged only after it, so the package never races the record's last write.
   */
  readonly recorded?: (turnID: string, side: "a" | "b") => Promise<void>
  readonly now?: () => number
  readonly random?: () => number
}

function stagingName(job: SnapshotJob) {
  const hash = createHash("sha256").update(job.jobID).digest("hex").slice(0, 32)
  return `${hash}-e${job.epoch}.${job.kind === "side" ? "patch" : job.kind === "environment" ? "json.gz" : "tar.zst"}`
}

/**
 * The staged inputs, machine record, service data, history bundle and external reads, which only a
 * control plane that names their format takes.
 */
function extended(job: Pick<SnapshotJob, "kind">): job is { readonly kind: "inputs" | "reads" | "repo" | "environment" | "services" } {
  return job.kind === "inputs" || job.kind === "reads" || job.kind === "repo" || job.kind === "environment" || job.kind === "services"
}

/** One whole object per turn: no file list goes ahead of it and it is never a delta. */
function single(job: Pick<SnapshotJob, "kind">) {
  return job.kind === "environment" || job.kind === "services"
}

function accepts(policy: CollectionPolicy, job: Pick<SnapshotJob, "kind" | "formatVersion">) {
  return !extended(job) || policy.formatVersions?.[job.kind] === job.formatVersion
}

function repository(job: SnapshotJob): SnapshotRepository {
  return job.gitDir ? { gitDir: job.gitDir, root: job.projectRoot } : { root: job.projectRoot }
}

function identity(job: SnapshotJob, sourceID: string): CaptureIdentity {
  return {
    sourceID,
    turnID: job.turnID,
    chatID: job.chatID,
    projectID: job.projectID,
    kind: job.kind,
    ...(job.side ? { side: job.side } : {}),
    formatVersion: job.formatVersion,
    baseTree: job.baseTree,
    // A reads job keeps its side's ending tree only to follow a newer result; it is no part of its identity.
    ...(job.kind === "side" && job.endTree ? { endTree: job.endTree } : {}),
    epoch: job.epoch,
  }
}

function parse<T>(value: string | null, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

interface ContentIndexProgress {
  objectID: string
  page: number
  failures: number
}

type StagedTransport =
  | { dependencies: string[]; lazy?: false; fullBytes: number; fullSha256: string }
  | { dependencies: string[]; lazy: true }

function stagedMetadata(job: SnapshotJob) {
  return parse<Record<string, unknown> & { forceFull?: boolean; contentIndex?: ContentIndexProgress; transport?: StagedTransport }>(job.stagedMeta, {})
}

type SnapshotSource = Pick<CollectorOptions, "jobs" | "transfer">

/** One scheduler owns the desktop staging directory, the upload lock and all due work. */
export class SnapshotCollector {
  private readonly primary: SnapshotProcessor
  private readonly sources = new Map<SnapshotJobs, SnapshotProcessor>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerAt = Infinity
  private nextLockAttempt = 0
  private steppedAside = false
  private inFlight: Promise<void> | undefined
  private readonly shutdown = new AbortController()
  private closed = false
  private reconciled = false
  private sourcesSweptAt = -Infinity
  private readonly now: () => number
  private readonly staging: string

  constructor(private readonly options: CollectorOptions) {
    this.now = options.now ?? Date.now
    this.staging = path.join(options.directory, "staging")
    this.primary = new SnapshotProcessor(options, this.shutdown, (job) => this.shouldYieldUpload(job))
    this.sources.set(options.jobs, this.primary)
    this.wake()
  }

  /** Whether this account's collection policy takes the services record; see {@link SnapshotProcessor.acceptsServices}. */
  acceptsServices() {
    return this.primary.acceptsServices()
  }

  /** Each source carries its own authorization and cache. None has its own timer or drain loop. */
  setBattleSources(sources: SnapshotSource[]) {
    const keep = new Set(sources.map(source => source.jobs))
    for (const jobs of this.sources.keys()) {
      if (jobs !== this.options.jobs && !keep.has(jobs)) this.sources.delete(jobs)
    }
    for (const source of sources) {
      if (this.sources.has(source.jobs)) continue
      const options = { ...this.options, ...source, recorded: undefined, historicalProgress: undefined }
      this.sources.set(source.jobs, new SnapshotProcessor(options, this.shutdown, job => this.shouldYieldUpload(job)))
    }
    this.wake()
  }

  private nextRank(now: number) {
    let best = Infinity
    for (const jobs of this.sources.keys()) {
      best = Math.min(best, jobs.nextRank(now, Boolean(this.options.migrationWorkers)) ?? Infinity)
    }
    return best === Infinity ? undefined : best
  }

  private next(now: number) {
    let best: { job: SnapshotJob; processor: SnapshotProcessor } | undefined
    for (const [jobs, processor] of this.sources) {
      const job = jobs.next(now, this.options.migrationWorkers ? "live" : undefined)
      if (!job) continue
      if (!best || uploadRank(job) < uploadRank(best.job) ||
          (uploadRank(job) === uploadRank(best.job) && job.admittedAt < best.job.admittedAt)) {
        best = { job, processor }
      }
    }
    return best
  }

  wake() {
    if (this.closed || this.inFlight) return
    const now = this.now()
    let next = Math.min(now + IDLE_CHECK_MS, this.options.records?.nextAttemptAt ?? Infinity)
    for (const jobs of this.sources.keys()) {
      next = Math.min(next, jobs.nextAttemptAt(Boolean(this.options.migrationWorkers)) ?? Infinity)
    }
    const at = Math.max(now, this.nextLockAttempt, next)
    if (this.timer && this.timerAt <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.timerAt = at
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.timerAt = Infinity
      void this.flush()
    }, at - now)
    this.timer.unref()
  }

  /** Runs every job that is due, one at a time. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight
    if (this.closed) return Promise.resolve()
    this.inFlight = (this.options.migrationWorkers ? this.drainShared(this.options.migrationWorkers) : this.drain())
      .catch((error) => console.warn("[arena-research-snapshot] Worker pass failed", error))
      .finally(() => {
        this.inFlight = undefined
        this.wake()
      })
    return this.inFlight
  }

  /**
   * Engines of every account and control plane on this desktop share one upload lock. An engine
   * that cannot take it records the rank of its best due job under a short lease, renewed on each
   * retry. The holder steps aside between jobs for a waiter ranked level with or ahead of its next
   * job, and after an acknowledged part for one strictly ahead. A stopped or signed-out engine
   * renews nothing, so its queued jobs never hold anyone back.
   */
  private async drainShared(workers: MigrationWorkers) {
    const jobs = this.options.jobs
    const rank = this.nextRank(this.now())
    if (rank !== undefined && jobs.demandAhead(rank, this.now())) {
      jobs.demandUpload(rank, this.now())
      this.nextLockAttempt = this.now() + LOCK_RETRY_MS
      return
    }
    const acquired = await workers.exclusive(async () => {
      this.steppedAside = false
      jobs.demandUpload(undefined, this.now())
      await this.drain()
      return true
    }, "upload")
    if (acquired) {
      this.nextLockAttempt = this.steppedAside ? this.now() + LOCK_YIELD_MS : 0
      return
    }
    jobs.demandUpload(this.nextRank(this.now()), this.now())
    this.nextLockAttempt = this.now() + LOCK_RETRY_MS
  }

  private async drain() {
    const settings = readSnapshotSettings(path.join(this.options.directory, "pilot.json"))
    const maintain = () => this.housekeeping(settings?.localExpiryMs ?? DEFAULT_LOCAL_EXPIRY_MS)
    if (this.options.migrationWorkers) {
      await mkdir(this.staging, { recursive: true })
      await this.options.migrationWorkers.exclusive(maintain)
    } else await maintain()
    for (;;) {
      if (this.closed) return
      const records = this.options.records
      if (records && records.nextAttemptAt <= this.now()) await records.flush()
      if (this.closed) return
      const next = this.next(this.now())
      if (!next) return
      const { job, processor } = next
      if (this.options.migrationWorkers && this.options.jobs.demandAhead(uploadRank(job), this.now(), true)) {
        this.steppedAside = true
        return
      }
      await processor.process(job, settings)
    }
  }

  async packageHistoricalTurn(turnID: string, signal: AbortSignal) {
    await mkdir(this.staging, { recursive: true })
    const settings = readSnapshotSettings(path.join(this.options.directory, "pilot.json"))
    while (!this.closed && !signal.aborted) {
      const job = this.options.jobs.next(this.now(), { historicalTurn: turnID })
      if (!job) return
      await this.primary.process(job, settings)
      this.wake()
    }
  }

  private async housekeeping(localExpiryMs: number) {
    await mkdir(this.staging, { recursive: true })
    for (const [jobs, processor] of this.sources) {
      for (const expired of jobs.expire(this.now(), localExpiryMs)) {
        await processor.removeStaged(expired.stagedPath)
        this.options.warn({ jobID: expired.jobID, state: "expired", reason: "local_expiry" })
      }
      jobs.reactivateLinkedBases(this.now())
    }
    await this.sweepSources(localExpiryMs).catch(() => undefined)
    if (this.reconciled) return
    // Staged files survive restarts for the jobs that need them. Anything else, including a file
    // a crash left half written, goes.
    const keep = this.options.jobs.referencedStagingFiles()
    for (const file of [...keep]) {
      if (file.endsWith(".delta")) keep.add(file.slice(0, -".delta".length))
      if (file.endsWith(".project")) {
        const full = file.slice(0, -".project".length)
        keep.add(full)
        keep.add(full + ".units")
      }
    }
    for (const name of await readdir(this.staging).catch(() => [] as string[])) {
      const file = path.join(this.staging, name)
      if (!keep.has(file)) await rm(file, { recursive: true, force: true }).catch(() => undefined)
    }
    this.reconciled = true
  }

  /**
   * Removes the local copies no job needs any more, at most once an hour. A finished `inputs` or
   * `repo` job has no further use for its frozen copy. A side's `reads` record stays for the local expiry,
   * because a reply can finalize the side again and package the record again; so does a directory
   * with no job in this partition, which belongs to a side still running, an interrupted freeze,
   * or another account.
   */
  private async sweepSources(localExpiryMs: number) {
    const now = this.now()
    if (now - this.sourcesSweptAt < SOURCE_SWEEP_MS) return
    this.sourcesSweptAt = now
    const root = sourcesDirectory(this.options.directory)
    const known = this.options.jobs.sources()
    for (const turn of await readdir(root).catch(() => [] as string[])) {
      const directory = path.join(root, turn)
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        const source = path.join(directory, name)
        const job = known.get(`${turn}/${name}`)
        if (job?.active) continue
        // A side's log is written on every event, so a side that still records is never idle,
        // with or without a job.
        const written = await Promise.all(
          [source, path.join(source, READS_LOG_NAME)].map((file) => stat(file).then((info) => info.mtimeMs, () => 0)),
        )
        const idleSince = Math.max(job?.updatedAt ?? 0, ...written) || now
        if (this.options.jobs.preparingHistoricalSources.has(turn)) continue
        if (now - idleSince >= (job && !name.startsWith("reads-") ? 0 : localExpiryMs)) {
          await rm(source, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      // Fails while anything is left in it.
      await rmdir(directory).catch(() => undefined)
    }
  }

  private shouldYieldUpload(job: SnapshotJob) {
    const now = this.now()
    if (this.options.records && this.options.records.nextAttemptAt <= now) return true
    const rank = uploadRank(job)
    const ahead = this.nextRank(now)
    return (ahead !== undefined && ahead < rank) ||
      (Boolean(this.options.migrationWorkers) && this.options.jobs.demandAhead(rank, now))
  }

  async close() {
    this.closed = true
    this.shutdown.abort()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    await this.inFlight
    if (this.options.migrationWorkers) {
      try {
        this.options.jobs.demandUpload(undefined, this.now())
      } catch {}
    }
  }
}

/** Executes a selected job with its original partition's credentials, receipts and cache. */
class SnapshotProcessor {
  private readonly frameCache = new ProjectFrameCache()
  private readonly now: () => number
  private readonly staging: string
  private readonly cacheDirectory: string
  private policy: { readonly value: CollectionPolicy; readonly at: number } | undefined

  constructor(
    private readonly options: CollectorOptions,
    private readonly shutdown: AbortController,
    private readonly higherPriorityWork: (job: SnapshotJob) => boolean,
  ) {
    this.now = options.now ?? Date.now
    this.staging = path.join(options.directory, "staging")
    const partition = createHash("sha256").update(JSON.stringify([options.jobs.partition, options.sourceID])).digest("hex")
    this.cacheDirectory = path.join(options.directory, "incremental", partition)
  }

  private get closed() {
    return this.shutdown.signal.aborted
  }

  private shouldYieldUpload(job: SnapshotJob) {
    return !this.uploadActive(job) || this.higherPriorityWork(job)
  }

  async removeStaged(file: string | null) {
    if (!file) return
    await rm(file, { force: true }).catch(() => undefined)
    if (path.dirname(file) === this.staging && file.endsWith(".project")) {
      const full = file.slice(0, -".project".length)
      await Promise.all([rm(full, { force: true }), rm(full + ".units", { recursive: true, force: true })])
    }
    if (file.endsWith(".delta") && path.dirname(file) === this.staging) {
      await rm(file.slice(0, -".delta".length), { force: true }).catch(() => undefined)
    }
  }

  /** A turn's frozen roots and bundle are sent once; the copy goes as soon as its job is settled. */
  private async releaseSource(job: SnapshotJob) {
    if (this.options.jobs.get(job.jobID)?.epoch !== job.epoch || this.options.jobs.preparingHistoricalSources.has(turnKey(job.turnID))) return
    if (job.kind === "side" && job.recovery && job.side) {
      await rm(storedPatchSource(this.options.directory, job.turnID, job.side), { force: true }).catch(() => undefined)
    }
    if (job.kind !== "inputs" && job.kind !== "repo" && job.kind !== "environment" && job.kind !== "services") return
    const source = (
      job.kind === "inputs" ? inputsSource : job.kind === "repo" ? repoSource : job.kind === "services" ? servicesSource : environmentSource
    )(this.options.directory, job.turnID)
    await rm(source, { recursive: true, force: true }).catch(() => undefined)
  }

  /**
   * The cloud reports collection off, which a bad deploy can do for minutes. Keep the job: a
   * cancelled base is never collected again, not even by the backfill. Release any open attempt's
   * storage and look again later. Local expiry ends a job whose collection stays off.
   */
  private async pause(job: SnapshotJob) {
    const released = !job.captureID || await this.options.transfer.abort(job.captureID).then(() => true, (error: unknown) =>
      error instanceof SnapshotTransferError && [404, 409, 410].includes(error.status))
    this.options.jobs.update(job.jobID, job.epoch, {
      ...(released && job.captureID ? { captureID: null, parts: null, ...(job.state === "uploading" ? { state: "staged" } : {}) } : {}),
      detail: "collection_disabled",
      nextAttempt: this.now() + POLICY_TTL_MS,
    })
  }

  private cancel(job: SnapshotJob, reason: string) {
    if (!this.options.jobs.update(job.jobID, job.epoch, {
      state: job.captureID ? "cancelling" : "cancelled",
      reason,
      nextAttempt: this.now(),
    })) return
    if (!job.captureID) void this.removeStaged(job.stagedPath)
  }

  /**
   * Whether the control plane takes service data, from the policy already at hand: a battle's start
   * never waits for the network. A stale or missing policy is refreshed for the next battle.
   */
  acceptsServices() {
    const cached = this.policy
    if (!cached || this.now() - cached.at >= POLICY_TTL_MS) void this.currentPolicy().catch(() => undefined)
    return cached?.value.enabled === true && cached.value.formatVersions?.services === SERVICES_FORMAT_VERSION
  }

  private async currentPolicy(): Promise<CollectionPolicy> {
    const now = this.now()
    if (this.policy && now - this.policy.at < POLICY_TTL_MS) return this.policy.value
    try {
      const value = await this.options.transfer.policy()
      this.policy = { value, at: now }
      return value
    } catch (error) {
      // 404: a control plane from before this route, which collects nothing.
      if (error instanceof SnapshotTransferError && (error.status === 403 || error.status === 404)) {
        const value = { enabled: false }
        this.policy = { value, at: now }
        return value
      }
      throw error
    }
  }

  private retry(job: SnapshotJob, error: unknown, cap = MAX_RETRY_MS) {
    const attempts = job.attempts + 1
    const exponential = Math.min(cap, 1000 * 2 ** Math.min(attempts - 1, 20))
    const delay = Math.ceil(exponential * (0.5 + (this.options.random ?? Math.random)() * 0.5))
    const retryAt = this.now() + Math.max(delay, error instanceof SnapshotTransferError ? error.retryAfterMs ?? 0 : 0)
    const status = error instanceof SnapshotTransferError ? error.status : undefined
    const detail = error instanceof Error ? error.message.slice(0, 512) : String(error)
    this.options.jobs.update(job.jobID, job.epoch, { attempts, nextAttempt: retryAt, detail })
    this.options.warn({ jobID: job.jobID, state: job.state, reason: "retry", status, retryAt })
  }

  private skip(job: SnapshotJob, reason: string, detail: string) {
    if (!this.options.jobs.update(job.jobID, job.epoch, {
      state: "skipping",
      reason,
      detail: detail.slice(0, 512),
      nextAttempt: this.now(),
    })) return
    // Frozen sources are shared across epochs. Housekeeping releases them after the job settles.
    return this.removeStaged(job.stagedPath)
  }

  async process(job: SnapshotJob, settings: ReturnType<typeof readSnapshotSettings>) {
    let sendingInventory = false
    try {
      if (job.state === "cancelling") return await this.finishCancel(job)
      if (job.recovery && !this.options.jobs.ownsHistoricalTurn(job)) {
        this.cancel(job, "turn_removed")
        await this.releaseSource(job)
        return
      }
      if (job.state === "skipping" && (job.kind !== "base" || job.inventorySha256 || job.reason === "inventory_too_large")) return await this.reportSkip(job)
      const policy = await this.currentPolicy()
      if (!policy.enabled) return await this.pause(job)
      if (!settings) throw new Error("Cannot read local snapshot path exclusions")
      const limits = effectiveLimits(policy, settings.deniedPathsFor(job.projectRoot))
      if (!limits) return this.cancel(job, "collection_disabled")
      const policyDigest = createHash("sha256").update(JSON.stringify(["projected-kondo-year-v2", ...[...limits.deniedPaths].sort()])).digest("hex")
      if (job.state === "preparing_round_diff") {
        // A control plane that cannot link battles takes this one as an independent checkpoint.
        if (!policy.battleLinkVersion) return await this.restageRound(job, true)
        if (this.options.jobs.donor(job)) {
          if (this.options.jobs.update(job.jobID, job.epoch, { state: "pending", stagedPath: null, stagedMeta: null }, job.state))
            await this.removeStaged(job.stagedPath)
          return
        }
        const parent = this.options.jobs.previousJob(job)
        // A previous round still on its way can become a donor until the link deadline.
        if (!parent || ["done", "skipped", "failed", "expired", "cancelled"].includes(parent.state) || job.admittedAt <= this.options.jobs.roundLinkCutoff()) {
          return await this.restageRound(job, true)
        }
        return await this.prepareRoundDiff(job, limits, policyDigest)
      }
      const staged = stagedMetadata(job)
      // Legacy storage cannot reopen a previously skipped non-side slot at a newer epoch.
      // Keep the recovered job queued for the cloud upgrade, within normal local retention.
      if (!policy.inventoryVersion && job.recovery && !job.side && job.epoch > 1) {
        this.options.jobs.update(job.jobID, job.epoch, { detail: "waiting_for_cloud_upgrade", nextAttempt: this.now() + POLICY_TTL_MS })
        return
      }
      if (staged.contentIndex) {
        if (policy.incrementalVersion !== 1 || staged.policyDigest !== policyDigest) return await this.markDone(job)
        return await this.publishContentIndex(job, staged.contentIndex)
      }
      // The machine record and the service data are each one object: no file list goes ahead of them.
      if (policy.inventoryVersion && job.kind !== "environment" && job.kind !== "services" && (!job.inventorySha256 || job.inventoryPolicyDigest !== policyDigest) &&
          (job.kind === "base" || this.options.jobs.get(baseJobID(job.turnID))?.state === "done")) {
        const freezeDeadline = job.admittedAt + INITIAL_FREEZE_WAIT_MS
        if (job.kind === "base" && policy.formatVersions?.inputs && this.now() < freezeDeadline &&
            this.options.jobs.awaitingInitialFreeze(job)) {
          // Sleep until the freeze admits the inputs job (which wakes this one) or the deadline; after
          // it the inventory records the missing frozen tree. Polling every second made each in-flight
          // multipart upload yield to a job with nothing to send.
          this.options.jobs.update(job.jobID, job.epoch, { detail: "waiting_for_freeze", nextAttempt: freezeDeadline })
          return
        }
        if (job.kind === "reads") await this.options.recorded?.(job.turnID, job.side!)
        sendingInventory = true
        const plan = await fileInventory(job, this.options.directory, limits, policyDigest)
        // Persist intent before the request: after a crash, changing A -> B -> A must be
        // distinguishable from a delayed duplicate of the first A request.
        const previous = parse<{ sha256?: string; generation?: number }>(job.inventoryIntent ?? null, {})
        const intent = previous.sha256 === plan.sha256 ? previous : { sha256: plan.sha256, generation: (previous.generation ?? 0) + 1 }
        if (previous !== intent && !this.options.jobs.update(job.jobID, job.epoch, { inventoryIntent: JSON.stringify(intent) })) return
        const begin = await this.options.transfer.begin({
          inventoryGeneration: intent.generation ?? 1,
          ...identity(job, this.options.sourceID), kind: inventoryKind[job.kind], bytes: plan.bytes, sha256: plan.sha256,
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1", engine: {}, diagnostics: {},
        })
        if (begin.status !== "ready") {
          const parts = await this.options.transfer.uploadParts({ finishWhenStored: policy.finishWhenStored, captureID: begin.captureID, file: plan.file, bytes: plan.bytes,
            partBytes: begin.partBytes, done: begin.parts, background: pacedUpload(job.kind), onPart: () => {}, signal: this.shutdown.signal })
          await this.options.transfer.complete({ captureID: begin.captureID, parts })
        }
        this.options.jobs.update(job.jobID, job.epoch, { inventorySha256: plan.sha256, inventoryPolicyDigest: policyDigest })
        return
      }
      if (job.state === "skipping") return await this.reportSkip(job)
      if (job.state === "pending") return await this.stage(job, policy, limits, policyDigest)
      if (parse<Record<string, unknown>>(job.stagedMeta, {}).policyDigest !== policyDigest) {
        // A queued multipart upload can survive an upgrade or a change to the exclusions.
        if (job.captureID) await this.options.transfer.abort(job.captureID).catch((error: unknown) => {
          if (!(error instanceof SnapshotTransferError && error.status === 404)) throw error
        })
        // Older workers could stage the original repo bundle in place. Keep that source for reprojection.
        if (job.stagedPath && path.dirname(job.stagedPath) === this.staging) await this.removeStaged(job.stagedPath)
        this.options.jobs.update(job.jobID, job.epoch, {
          state: "pending", stagedMeta: null, stagedBytes: null, stagedSha256: null, stagedPath: null, captureID: null, parts: null,
        })
        return
      }
      return await this.upload(job, policy)
    } catch (error) {
      if (this.closed) return
      if (job.state === "preparing_round_diff") return this.retry(job, error, MAX_EXPORT_RETRY_MS)
      if (error instanceof SnapshotTransferError) {
        if (sendingInventory && error.status === 413) return this.skip(job, "inventory_too_large", error.message)
        if (sendingInventory && ["superseded", "upload_expired", "not_uploading"].includes(error.code ?? "")) return this.retry(job, error)
        return this.transferFailed(job, error)
      }
      this.retry(job, error, job.state === "pending" ? MAX_EXPORT_RETRY_MS : MAX_RETRY_MS)
    }
  }

  private async prepareRoundDiff(job: SnapshotJob, limits: EffectiveLimits, policyDigest: string) {
    if (job.stagedPath && stagedMetadata(job).policyDigest === policyDigest && await stat(job.stagedPath).then(s => s.size === job.stagedBytes, () => false)) {
      this.options.jobs.update(job.jobID, job.epoch, { state: "waiting_for_round_link" }, job.state)
      return
    }
    const previous = this.options.jobs.previousRound(job)
    const wait = (detail: string) => {
      this.options.jobs.update(job.jobID, job.epoch, { state: "waiting_for_round_link", detail }, job.state)
      this.options.warn({ jobID: job.jobID, state: "waiting_for_round_link", reason: detail })
    }
    if (!previous?.tree) return wait("previous_tree_unavailable")
    try {
      await this.verifyAnchor(job)
      const patch = await exportSidePatch({
        repository: repository(job), baseTree: previous.tree, endTree: job.baseTree, limits,
        destination: path.join(this.staging, stagingName(job) + ".round.patch"),
      })
      const saved = this.options.jobs.update(job.jobID, job.epoch, {
        state: "waiting_for_round_link", stagedPath: patch.path, stagedBytes: patch.bytes, stagedSha256: patch.sha256,
        stagedMeta: JSON.stringify({ previousTurnID: previous.turnID, ...patch.summary, policyDigest }),
      }, job.state)
      if (!saved) await this.removeStaged(patch.path)
      else this.options.warn({ jobID: job.jobID, state: "waiting_for_round_link" })
    } catch (error) {
      if (error instanceof SnapshotSkip) return wait(error.reason)
      throw error
    }
  }

  private async finishCancel(job: SnapshotJob) {
    if (job.captureID) {
      await this.options.transfer.abort(job.captureID).catch((error: unknown) => {
        if (!(error instanceof SnapshotTransferError) || error.status >= 500 || error.status === 0) throw error
      })
    }
    if (this.options.jobs.update(job.jobID, job.epoch, { state: "cancelled", captureID: null, parts: null })) await this.removeStaged(job.stagedPath)
  }

  private async reportSkip(job: SnapshotJob) {
    // A control plane from before these artifacts has no slot to record the skip in.
    if (extended(job) && !accepts(await this.currentPolicy(), job)) {
      this.options.jobs.update(job.jobID, job.epoch, { state: "skipped" })
      return
    }
    const diagnostics = stagedMetadata(job)
    delete diagnostics.transport
    delete diagnostics.forceFull
    delete diagnostics.contentIndex
    await this.options.transfer.skip({
      ...identity(job, this.options.sourceID),
      reason: job.reason ?? "unknown",
      ...(job.detail ? { detail: job.detail } : {}),
      diagnostics: { ...diagnostics, ...(job.recovery ? { recovery: parse(job.recovery, {}) } : {}) },
    })
    this.options.jobs.update(job.jobID, job.epoch, { state: "skipped" })
    this.options.warn({ jobID: job.jobID, state: "skipped", reason: job.reason ?? undefined })
  }

  /** The anchor ref must still hold the recorded commit, whose tree must be the recorded tree. */
  private async verifyAnchor(job: SnapshotJob) {
    const repo = repository(job)
    const ref = await gitText(repo, "read_anchor_ref", ["rev-parse", "--verify", "--quiet", job.anchorRef]).catch(
      () => undefined,
    )
    const tree = await gitText(repo, "read_anchor_tree", ["rev-parse", "--verify", `${job.anchorCommit}^{tree}`]).catch(
      () => undefined,
    )
    const expected = job.kind === "base" ? job.baseTree : job.endTree
    if (tree !== expected) throw new MissingObjectError(job.anchorCommit)
    return { anchorHeld: ref === job.anchorCommit }
  }

  private async stage(job: SnapshotJob, policy: CollectionPolicy, limits: EffectiveLimits, policyDigest: string) {
    // Nothing of a kind the control plane does not name is packaged or sent.
    if (!accepts(policy, job)) return this.cancel(job, "unsupported_by_control_plane")
    if (job.kind !== "base") {
      const base = this.options.jobs.get(baseJobID(job.turnID))
      if (!base || ["skipping", "skipped", "failed", "cancelled", "cancelling", "expired"].includes(base.state)) {
        return this.skip(job, "base_skipped", `base job is ${base?.state ?? "missing"}`)
      }
      if (base.state !== "done") {
        this.options.jobs.update(job.jobID, job.epoch, { detail: "waiting_for_base", nextAttempt: this.now() + BASE_WAIT_MS })
        return
      }
    }
    let anchor = { anchorHeld: false }
    // The staged inputs and external reads are packaged from their local copies, not from Git.
    const recovery = parse<Record<string, unknown>>(job.recovery, {})
    const storedPatch = job.kind === "side" && recovery.recoveredFrom === "stored_patch"
    if (!extended(job) && !storedPatch) {
      try {
        anchor = await this.verifyAnchor(job)
      } catch (error) {
        if (error instanceof MissingObjectError) return this.skip(job, "missing_object", error.message)
        throw error
      }
    }
    // A full checkpoint can exceed the upload limit while its delta fits. Bound local staging by
    // the battle allowance; begin still enforces the physical payload limit for every format.
    const stagingLimits = policy.incrementalVersion === 1 && policy.battleBytes
      ? { ...limits, maxArchiveBytes: Math.max(limits.maxArchiveBytes, policy.battleBytes),
          maxRepoBytes: Math.max(limits.maxRepoBytes ?? limits.maxArchiveBytes, policy.battleBytes) }
      : limits
    const destination = path.join(this.staging, stagingName(job))
    const engine = parse<Record<string, unknown>>(job.engine, {})
    try {
      if (job.kind === "environment") {
        const staged = await exportEnvironment({
          source: environmentSource(this.options.directory, job.turnID),
          baseTree: job.baseTree,
          limits,
          destination,
          engine,
        })
        const meta = {
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
          exportMs: staged.exportMs,
          admissionToStagedMs: this.now() - job.admittedAt,
        }
        if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, { ...meta, policyDigest })) await this.removeStaged(staged.path)
        return
      }
      if (job.kind === "services") {
        const staged = await exportServices({
          source: servicesSource(this.options.directory, job.turnID),
          baseTree: job.baseTree,
          limits,
          destination,
          engine,
        })
        const meta = {
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
          exportMs: staged.exportMs,
          admissionToStagedMs: this.now() - job.admittedAt,
          ...staged.diagnostics,
        }
        if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, { ...meta, policyDigest })) await this.removeStaged(staged.path)
        return
      }
      if (job.kind === "repo") {
        // Package the frozen refs under the same path policy as the starting tree.
        const source = repoSource(this.options.directory, job.turnID)
        if (this.canStageDelta(job, policy) && !this.options.jobs.get(baseJobID(job.turnID))?.linkedRound) {
          const offer = await this.options.transfer
            .incrementalCandidates(identity(job, this.options.sourceID), [])
            .catch((error: unknown) => {
              // Discovery may be the only way to fit this history. Keep its frozen source for retry.
              if (
                !(error instanceof SnapshotTransferError) ||
                error.status === 0 ||
                error.status === 429 ||
                error.status >= 500
              )
                throw error
              return undefined
            })
          const candidates = offer?.candidates.filter((c) => c.kind === "repo" && c.policyDigest === policyDigest) ?? []
          const maxBytes = Math.min(limits.maxRepoBytes ?? limits.maxArchiveBytes, offer?.maxPayloadBytes ?? Infinity)
          if (!maxBytes) throw new SnapshotSkip("archive_too_large", "no compressed bytes remain in the battle budget")
          const output = destination + ".delta"
          const delta =
            candidates.length &&
            (await makePinnedRepoDelta({
              source,
              job,
              output,
              cacheDirectory: this.cacheDirectory,
              policyDigest,
              candidates,
              limits: stagingLimits,
              maxBytes,
            }).catch(() => undefined))
          if (delta) return this.stageLazyDelta(job, output, delta, { ...delta.metadata, policyDigest })
        }
        const scratch = `${destination}.check`
        await rm(scratch, { recursive: true, force: true })
        await mkdir(scratch, { recursive: true })
        const staged = await verifyRepoBundle({
          source,
          limits: stagingLimits,
          scratch,
          destination,
          rememberProjection: policy.incrementalVersion === 1,
        }).finally(() => rm(scratch, { recursive: true, force: true }).catch(() => undefined))
        const meta = {
          ...staged.diagnostics,
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
          exportMs: staged.exportMs,
        }
        await this.recordArtifact(job, staged, { ...meta, policyDigest }, policy, limits)
        return
      }
      if (extended(job)) {
        if (job.kind === "reads") await this.options.recorded?.(job.turnID, job.side ?? "a")
        const capture = identity(job, this.options.sourceID)
        const linked = !stagedMetadata(job).forceFull && this.options.jobs.get(baseJobID(job.turnID))?.linkedRound
        const prior = linked ? this.roundDonor(job, policyDigest) : undefined
        const cacheDirectory = prior?.cacheDirectory ?? this.cacheDirectory
        const tryDelta = this.canStageDelta(job, policy)
        const ids = tryDelta ? await knownSupplementalObjects({ job, cacheDirectory }).catch(() => []) : []
        let lookupFailure: unknown
        const onLookupFailure = (error: unknown) => {
          if (tryDelta && (!(error instanceof SnapshotTransferError) || ![400, 404, 405].includes(error.status))) lookupFailure = error
        }
        const offer = prior ? { candidates: [prior.candidate], hasContentCatalog: false, maxPayloadBytes: undefined } : policy.incrementalVersion === 1
          ? await this.options.transfer.incrementalCandidates(capture, ids).catch(error => { onLookupFailure(error); return undefined })
          : undefined
        const physicalLimits = { ...limits, maxArchiveBytes: Math.min(limits.maxArchiveBytes, offer?.maxPayloadBytes ?? Infinity) }
        if (!physicalLimits.maxArchiveBytes) throw new SnapshotSkip("archive_too_large", "no compressed bytes remain in the battle budget")
        const candidates = tryDelta ? (offer?.candidates ?? []).filter(candidate =>
          (candidate.kind === "inputs" || candidate.kind === "reads") && candidate.policyDigest === policyDigest &&
          !(candidate.turnID === job.turnID && candidate.kind === job.kind && (candidate.side ?? null) === job.side)
        ) : []
        const encoder = policy.incrementalVersion === 1 ? supplementalEncoder({
          job, indexProject: policy.battleLinkVersion === 1, ...(prior ? { donorScope: prior.donor } : {}), output: destination + ".delta", cacheDirectory, limits: physicalLimits, policyDigest, candidates,
          hasContentCatalog: tryDelta && offer ? offer.hasContentCatalog : false,
          findContents: async hashes => {
            if (prior) return { matches: [] }
            try { return await this.options.transfer.findContents(capture, { policyDigest, hashes }) }
            catch (error) { onLookupFailure(error); throw error }
          },
        }) : undefined
        const staged = await (
          job.kind === "inputs"
            ? exportInputsArchive({
                source: inputsSource(this.options.directory, job.turnID),
                regenerable: { repository: repository(job), detector: this.options.detector },
                baseTree: job.baseTree,
                limits: policy.projectUnitsVersion ? stagingLimits : physicalLimits,
                frameCache: policy.projectUnitsVersion && !stagedMetadata(job).forceProjectBytes ? this.frameCache : undefined,
                frameScope: JSON.stringify([job.projectID, policyDigest]),
                encoder,
                projectUnits: !linked && policy.projectUnitsVersion === 1 && !stagedMetadata(job).forceFull,
                destination,
                engine,
              })
            : exportReadsArchive({
                source: readsSource(this.options.directory, job.turnID, job.side ?? "a"),
                side: job.side ?? "a",
                limits: policy.projectUnitsVersion ? stagingLimits : physicalLimits,
                frameCache: policy.projectUnitsVersion && !stagedMetadata(job).forceProjectBytes ? this.frameCache : undefined,
                frameScope: JSON.stringify([job.projectID, policyDigest]),
                encoder,
                projectUnits: !linked && policy.projectUnitsVersion === 1 && !stagedMetadata(job).forceFull,
                destination,
                engine,
              })).catch(error => {
          // A temporary lookup outage can hide donors that would bring the archive under budget.
          if (lookupFailure && error instanceof SnapshotSkip && error.reason === "archive_too_large") throw lookupFailure
          throw error
        })
        const meta = {
          ...staged.diagnostics,
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
          exportMs: staged.exportMs,
          admissionToStagedMs: this.now() - job.admittedAt,
        }
        if (linked && !staged.delta && Number(staged.diagnostics.totalBytes) > 0) {
          await this.removeStaged(staged.path)
          await this.restageRound(job, true)
          return
        }
        if (prior && staged.delta?.dependencies.length === 1 && staged.delta.dependencies[0] === prior.candidate.id) {
          if (!this.stageRecorded(job, staged.path, staged.delta.bytes, staged.delta.sha256, { ...meta, policyDigest, roundParentID: prior.candidate.id, roundInputsIndex: staged.delta.transport.inputsIndex }))
            await this.removeStaged(staged.path)
        } else if (staged.delta) await this.stageLazyDelta(job, staged.path, staged.delta, { ...meta, policyDigest })
        else if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, { ...meta, policyDigest, ...(staged.roundInputsIndex ? { roundInputsIndex: staged.roundInputsIndex } : {}) })) await this.removeStaged(staged.path)
        return
      }
      if (job.kind === "base") {
        const staged = await exportTreeArchive({
          repository: repository(job),
          tree: job.baseTree,
          limits: stagingLimits,
          destination,
          engine,
        })
        const meta = {
          ...staged.diagnostics,
          objectFormat: staged.objectFormat,
          exportMs: staged.exportMs,
          admissionToStagedMs: this.now() - job.admittedAt,
          anchorHeld: anchor.anchorHeld,
        }
        await this.recordArtifact(job, staged, { ...meta, policyDigest }, policy, limits)
        return
      }
      const exportPatch = storedPatch ? exportStoredSidePatch : exportSidePatch
      const staged = await exportPatch({
        patchFile: storedPatchSource(this.options.directory, job.turnID, job.side!),
        repository: repository(job),
        baseTree: job.baseTree,
        endTree: job.endTree!,
        limits,
        destination,
      })
      // Containers the side left running, read while they still are: a recovered side is long over.
      const begun = job.recovery ? undefined : this.options.jobs.get(baseJobID(job.turnID))?.admittedAt
      const started = begun === undefined ? undefined : await startedContainers({
        root: job.projectRoot, search: environmentSearch(job.projectRoot), side: job.side!, since: begun,
      })
      const meta = {
        ...staged.summary,
        appliedTree: staged.appliedTree,
        exportMs: staged.exportMs,
        objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
        anchorHeld: anchor.anchorHeld,
        ...(started && (started.side.length || started.unattributed.length) ? { startedContainers: started } : {}),
      }
      if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, { ...meta, policyDigest })) await this.removeStaged(staged.path)
    } catch (error) {
      if (error instanceof SnapshotSkip) return this.skip(job, error.reason, error.detail)
      if (error instanceof MissingObjectError) return this.skip(job, "missing_object", error.message)
      throw error
    }
  }

  private roundDonor(job: SnapshotJob, policyDigest: unknown) {
    const donor = this.options.jobs.donor(job)
    const id = donor?.roundReceipt ?? donor?.captureID
    if (!donor || !id || !donor.stagedSha256 || typeof policyDigest !== "string") return
    const meta = stagedMetadata(donor)
    if (meta.policyDigest !== policyDigest || donor.kind === "environment" || donor.kind === "services") return
    const retained = donor.kind === "side" ? meta.retainedEndTree ?? donor.endTree : meta.retainedBaseTree ?? donor.baseTree
    const cacheDirectory = path.join(this.options.directory, "incremental", createHash("sha256")
      .update(JSON.stringify([donor.partition, this.options.sourceID])).digest("hex"))
    return { donor, cacheDirectory, candidate: { id, kind: donor.kind, chatID: donor.chatID, turnID: donor.turnID,
      tree: typeof retained === "string" ? retained : undefined, sha256: donor.stagedSha256, side: donor.side ?? undefined, depth: 0, policyDigest } }
  }

  private async recordArtifact(
    job: SnapshotJob,
    full: { path: string; bytes: number; sha256: string },
    fullMeta: Record<string, unknown>,
    policy: CollectionPolicy,
    limits: EffectiveLimits,
  ) {
    const output = full.path + ".delta"
    if (!stagedMetadata(job).forceFull && (job.linkedRound || (job.kind === "repo" && this.options.jobs.get(baseJobID(job.turnID))?.linkedRound))) {
      const prior = this.roundDonor(job, fullMeta.policyDigest)
      if (!policy.battleLinkVersion || !prior) {
        await this.removeStaged(full.path)
        await this.restageRound(job, true)
        return
      }
      const delta = await makeGitDelta({ job, fullPath: full.path, fullMeta, output, limits, cacheDirectory: prior.cacheDirectory,
        requireDelta: true, candidates: [prior.candidate] })
      if (!delta) {
        await this.removeStaged(full.path)
        await this.restageRound(job, true)
        return
      }
      const digest = createHash("sha256")
      for await (const chunk of createReadStream(output)) digest.update(chunk)
      if (!this.stageRecorded(job, output, (await stat(output)).size, digest.digest("hex"), { ...fullMeta, roundParentID: prior.candidate.id }))
        await this.removeStaged(output)
      return
    }
    const cacheDirectory = this.cacheDirectory
    // A history cut at one year is a delta too: it names its boundaries, and the control plane cuts
    // the rebuilt bundle there.
    if (this.canStageDelta(job, policy)) {
      const input = { job, fullPath: full.path, fullMeta, output, limits, cacheDirectory }
      const offered = await this.options.transfer.incrementalCandidates(identity(job, this.options.sourceID), []).catch(() => ({ candidates: [] }))
      // A delta can carry deleted bytes or keep an older object alive. Never reuse a donor
      // captured under a different set of path exclusions.
      const candidates = offered.candidates.filter(candidate =>
        candidate.policyDigest === fullMeta.policyDigest && !(candidate.turnID === job.turnID && candidate.kind === job.kind && (candidate.side ?? null) === job.side)
      )
      if (candidates.length) {
        const delta = await makeGitDelta({ ...input, candidates }).catch(() => undefined)
        if (delta?.dependencies.length && delta.dependencies.every(id => candidates.some(candidate => candidate.id === id))) {
          const bytes = (await stat(output)).size
          if (bytes > 0 && bytes < full.bytes) {
            const digest = createHash("sha256")
            for await (const chunk of createReadStream(output)) digest.update(chunk)
            const transport = { version: 1, dependencies: delta.dependencies, fullBytes: full.bytes, fullSha256: full.sha256 }
            if (!this.stageRecorded(job, output, bytes, digest.digest("hex"), { ...fullMeta, transport })) {
              await this.removeStaged(output)
            }
            return
          }
        }
        await rm(output, { force: true })
      }
    }
    if (policy.projectUnitsVersion && !stagedMetadata(job).forceFull) {
      const project = await projectRecipe(full.path, job.kind, [
        {
          sha256: full.sha256,
          bytes: full.bytes,
          fingerprint: createHash("sha256")
            .update(
              JSON.stringify(
                job.kind === "base"
                  ? [job.kind, fullMeta.retainedBaseTree ?? job.baseTree, job.engine]
                  : [job.kind, fullMeta.refsDigest, fullMeta.head, fullMeta.boundaryDigest],
              ),
            )
            .digest("hex"),
        },
      ])
      if (!this.stageRecorded(job, project.path, project.bytes, project.sha256, fullMeta))
        await this.removeStaged(project.path)
      return
    }
    if (!this.stageRecorded(job, full.path, full.bytes, full.sha256, fullMeta)) await this.removeStaged(full.path)
  }

  private canStageDelta(job: SnapshotJob, policy: CollectionPolicy) {
    return policy.incrementalVersion === 1 && !stagedMetadata(job).forceFull
  }

  /** The job retains its frozen source until the accepted delta is recorded. */
  private async stageLazyDelta(
    job: SnapshotJob,
    file: string,
    delta: { bytes: number; sha256: string; dependencies: string[]; transport?: Record<string, unknown> },
    meta: object,
  ) {
    const transport = { ...delta.transport, version: 1, dependencies: delta.dependencies, lazy: true }
    if (!this.stageRecorded(job, file, delta.bytes, delta.sha256, { ...meta, transport })) await this.removeStaged(file)
  }

  private stageRecorded(job: SnapshotJob, file: string, bytes: number, sha256: string, meta: object) {
    return this.options.jobs.update(job.jobID, job.epoch, {
      state: "staged",
      stagedPath: file,
      stagedBytes: bytes,
      stagedSha256: sha256,
      stagedMeta: JSON.stringify(job.recovery ? { ...meta, recovery: parse(job.recovery, {}) } : meta),
      attempts: 0,
      nextAttempt: this.now(),
      detail: null,
    }, job.state)
  }

  private async upload(job: SnapshotJob, policy: CollectionPolicy) {
    const present = job.stagedPath ? await stat(job.stagedPath).then((info) => info.size, () => undefined) : undefined
    if (!job.stagedPath || job.stagedBytes === null || !job.stagedSha256 || present !== job.stagedBytes) {
      // The staged file is gone or changed size since it was recorded: export it again.
      if (job.captureID) await this.options.transfer.abort(job.captureID).catch(() => undefined)
      this.options.jobs.update(job.jobID, job.epoch, {
        state: "pending",
        stagedPath: null,
        captureID: null,
        parts: null,
      })
      return
    }
    this.shutdown.signal.throwIfAborted()
    let { transport, roundParentID, gitFrame, roundInputsIndex: _localIndex, roundAttemptID: _localAttempt, ...meta } = stagedMetadata(job)
    if (job.stagedPath.endsWith(".project")) {
      const frames = JSON.parse(await readFile(job.stagedPath, "utf8")).frames as ProjectFrame[]
      const full = job.stagedPath.slice(0, -".project".length)
      const dependencies = new Set<string>()
      for (const [index, frame] of frames.entries()) {
        if ("inline" in frame) continue
        // A previous desktop may already have uploaded parts of this unit. A lookup only
        // finds finished units and would restart the file in a separate upload.
        const singleGit = !job.captureID && policy.battleLinkVersion && frames.length === 1 && (job.kind === "base" || job.kind === "repo")
        if (singleGit) gitFrame = frame.fingerprint
        const begin = await this.options.transfer.begin({
          ...identity(job, this.options.sourceID),
          ...(singleGit ? { lookupGitUnit: true as const } : {}),
          projectUnit: frame.fingerprint,
          inventoryVersion: 1,
          inventorySha256: job.inventorySha256 ?? undefined,
          objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
          diagnostics: { policyDigest: meta.policyDigest },
          engine: {},
          bytes: frame.bytes,
          sha256: frame.sha256,
        }).catch(async (error: unknown) => {
          if (!singleGit || !(error instanceof SnapshotTransferError && error.code === "project_unit_missing")) throw error
          // A cold frame is the battle's whole Git artifact. Authorize its final slot before the first PUT.
          const size = await stat(full).catch(() => undefined)
          if (size?.size !== frame.bytes) {
            await this.restageRound(job, true)
          } else if (this.options.jobs.update(job.jobID, job.epoch, { state: "staged", stagedPath: full, stagedBytes: frame.bytes,
            stagedSha256: frame.sha256, stagedMeta: JSON.stringify({ ...meta, gitFrame }), captureID: null, parts: null })) {
            await rm(job.stagedPath!, { force: true })
          }
        })
        if (!begin) return
        let objectID = begin.objectID
        if (begin.status !== "ready") {
          const file = job.kind === "base" || job.kind === "repo" ? full : path.join(full + ".units", String(index))
          if (!this.options.jobs.update(job.jobID, job.epoch, { state: "uploading", captureID: begin.captureID }))
            return
          if ((await stat(file).catch(() => undefined))?.size !== frame.bytes) {
            // A cached fingerprint survived local eviction or cloud retention. Rebuild from the
            // frozen source, also after an interrupted staging write.
            await this.options.transfer.abort(begin.captureID)
            if (
              this.options.jobs.update(job.jobID, job.epoch, {
                state: "pending",
                stagedPath: null,
                stagedSha256: null,
                stagedBytes: null,
                stagedMeta: JSON.stringify({ forceProjectBytes: true }),
                captureID: null,
                parts: null,
              })
            ) {
              await this.removeStaged(job.stagedPath)
            }
            return
          }
          const parts = await this.options.transfer.uploadParts({
            finishWhenStored: policy.finishWhenStored,
            captureID: begin.captureID,
            file,
            bytes: frame.bytes,
            partBytes: begin.partBytes,
            done: begin.parts,
            background: pacedUpload(job.kind),
            signal: this.shutdown.signal,
            onPart: () => {},
            yieldAfterPart: () => this.shouldYieldUpload(job),
          })
          if (!this.uploadActive(job) || parts.length < Math.ceil(frame.bytes / begin.partBytes)) return
          objectID = (await this.options.transfer.complete({ captureID: begin.captureID, parts }))?.objectID
        }
        if (!objectID) throw new Error("Storage did not confirm the project unit")
        this.options.jobs.update(job.jobID, job.epoch, { captureID: null, parts: null })
        dependencies.add(objectID)
        if (this.shouldYieldUpload(job)) return
      }
      transport = { dependencies: [...dependencies], lazy: true }
    }
    const verification =
      job.kind === "side" && typeof meta.appliedTree === "string"
        ? { applied: meta.appliedTree === (meta.retainedEndTree ?? job.endTree), resultTree: meta.appliedTree }
        : undefined
    const receipt = policy.battleLinkVersion ? this.options.jobs.battleReceipt(job) : undefined
    const donor = typeof roundParentID === "string" ? this.options.jobs.donor(job, roundParentID) : undefined
    const previousReceipt = donor && this.options.jobs.battleReceipt(donor)
    if (typeof roundParentID === "string" && donor && roundParentID !== donor.roundReceipt && roundParentID !== donor.captureID && roundParentID !== stagedMetadata(donor).roundAttemptID) {
      return this.restageRound(job, false)
    }
    if (typeof roundParentID === "string" && (!donor || !previousReceipt)) {
      throw new SnapshotTransferError(409, "round_parent_unavailable", "Previous battle receipt unavailable")
    }
    const begun = await this.options.transfer.begin({
      ...(typeof gitFrame === "string" ? { gitFrame } : {}),
      ...(receipt ? { battleReceiptHash: createHash("sha256").update(receipt).digest("hex") } : {}),
      ...(typeof roundParentID === "string" && donor && previousReceipt ? { roundParentID,
        previousBattle: { accountID: donor.accountID, turnID: donor.turnID, receipt: previousReceipt } } : {}),
      ...identity(job, this.options.sourceID),
      ...(policy.inventoryVersion ? { inventoryVersion: 1, inventorySha256: job.inventorySha256 ?? undefined } : {}),
      objectFormat: typeof meta.objectFormat === "string" ? meta.objectFormat : "sha1",
      bytes: job.stagedBytes,
      sha256: job.stagedSha256,
      engine: parse(job.engine, {}),
      diagnostics: meta,
      ...(transport ? { incremental: { version: 1 as const, dependencies: transport.dependencies } } : {}),
      ...(job.stagedBytes === 0 && verification ? { verification } : {}),
    })
    if (begun.status === "ready") return this.finish(job, policy, begun.objectID)
    if (!this.options.jobs.update(job.jobID, job.epoch, { state: "uploading", captureID: begun.captureID })) return
    const parts = await this.options.transfer.uploadParts({
      finishWhenStored: policy.finishWhenStored, verification,
      captureID: begun.captureID,
      file: job.stagedPath,
      bytes: job.stagedBytes,
      partBytes: begun.partBytes,
      done: begun.parts,
      background: pacedUpload(job.kind),
      // Yield only to work ranked strictly ahead: in this partition, or a live engine waiting for the
      // shared lock. A job that only polls for its base does not count.
      yieldAfterPart: ()=>this.shouldYieldUpload(job),
      signal: this.shutdown.signal,
      onPart: (uploaded: readonly UploadedPart[]) => {
        this.options.jobs.update(job.jobID, job.epoch, { parts: JSON.stringify(uploaded) })
      },
    })
    this.shutdown.signal.throwIfAborted()
    if (parts.length < Math.ceil(job.stagedBytes / begun.partBytes) || !this.uploadActive(job)) return
    const completed = await this.options.transfer.complete({ captureID: begun.captureID, parts, ...(verification ? { verification } : {}) })
    await this.finish(job, policy, completed?.objectID)
  }

  private async finish(job: SnapshotJob, policy: CollectionPolicy, objectID?: string) {
    if (objectID) this.options.jobs.update(job.jobID, job.epoch, { roundReceipt: objectID })
    // The machine record and the service data are stored whole and never a delta donor: nothing to remember locally.
    if (single(job)) return this.markDone(job)
    if (objectID && job.stagedPath && (stagedMetadata(job).roundInputsIndex || !(job.stagedPath.endsWith(".project") && (job.kind === "inputs" || job.kind === "reads")))) {
      const fullPath = job.stagedPath.replace(/\.(?:delta|project)$/, "")
      const supplemental = job.kind === "inputs" || job.kind === "reads"
      if (supplemental && policy.incrementalVersion === 1) {
        const contentIndex = { objectID, page: 0, failures: 0 }
        // Once the object is ready, retries have only catalog pages to send. Persist this before
        // touching the local index or making a catalog request.
        if (!this.uploadActive(job) || !this.options.jobs.update(job.jobID, job.epoch, { state: "staged", captureID: null, parts: null,
          stagedMeta: JSON.stringify({ ...stagedMetadata(job), roundAttemptID: this.options.jobs.get(job.jobID)?.captureID, contentIndex }) })) return
        const current = this.options.jobs.get(job.jobID)
        if (!current || current.epoch !== job.epoch) return
        return this.publishContentIndex(current, contentIndex)
      }
      if (job.kind === "repo" && policy.incrementalVersion === 1) {
        await rememberHistoryProjection(
          repoSource(this.options.directory, job.turnID),
          this.cacheDirectory,
          objectID,
          job,
        ).catch(() => undefined)
      }
      const remember = supplemental ? rememberInputs : rememberGit
      await remember({ job, fullPath, objectID, cacheDirectory: this.cacheDirectory }).catch(() => undefined)
    }
    return this.markDone(job)
  }

  private async publishContentIndex(job: SnapshotJob, progress: ContentIndexProgress) {
    const { objectID } = progress
    let page = progress.page
    const meta = stagedMetadata(job)
    const checkpoint = (failures: number, nextAttempt: number) =>
      this.uploadActive(job) && this.options.jobs.update(job.jobID, job.epoch, {
        stagedMeta: JSON.stringify({ ...meta, contentIndex: { objectID, page, failures } }),
        nextAttempt,
      })
    try {
      const fullPath = job.stagedPath?.replace(/\.delta$/, "")
      if (!fullPath) return await this.markDone(job)
      const input = { job, fullPath, cacheDirectory: this.cacheDirectory }
      if (page === 0) await rememberInputs({ ...input, objectID })
      const hashes = await uploadedContentHashes(input)
      const capture = identity(job, this.options.sourceID)
      while (page * CONTENT_INDEX_PAGE_SIZE < hashes.length) {
        if (this.closed || !this.uploadActive(job)) return
        const start = page * CONTENT_INDEX_PAGE_SIZE
        const result = await this.options.transfer.indexContents(capture, { objectID, page, hashes: hashes.slice(start, start + CONTENT_INDEX_PAGE_SIZE) })
        if (!result.indexed) break
        page++
        // Large catalogs yield the worker to other captures while retaining every accepted page.
        const yieldWorker = page % 32 === 0 && page * CONTENT_INDEX_PAGE_SIZE < hashes.length
        if (!checkpoint(0, this.now() + (yieldWorker ? 100 : 0)) || yieldWorker) return
      }
    } catch (error) {
      if (this.closed) return
      const failures = (page === progress.page ? progress.failures : 0) + 1
      const transient = !(error instanceof SnapshotTransferError) || error.status === 0 || error.status === 429 || error.status >= 500
      if (transient && failures < 3) {
        const wait = error instanceof SnapshotTransferError ? error.retryAfterMs ?? 0 : 0
        checkpoint(failures, this.now() + Math.min(MAX_RETRY_MS, Math.max(1000 * 2 ** failures, wait)))
        return
      }
      this.options.warn({ jobID: job.jobID, state: "done", reason: "content_index_unavailable" })
    }
    return this.markDone(job)
  }

  private uploadActive(job: SnapshotJob) {
    const current = this.options.jobs.get(job.jobID)
    return current?.epoch === job.epoch && (current.state === "staged" || current.state === "uploading")
  }

  private async markDone(job: SnapshotJob) {
    if (this.uploadActive(job) && this.options.jobs.update(job.jobID, job.epoch, { state: "done", attempts: 0, detail: null })) {
      if (job.kind === "base") {
        this.options.jobs.wakeBaseDependents(job.turnID)
      }
      if (job.recovery) this.options.historicalProgress?.()
      await this.removeStaged(job.stagedPath)
      await this.releaseSource(job)
      this.options.jobs.update(job.jobID, job.epoch, { stagedPath: null })
    }
  }

  private async restageRound(job: SnapshotJob, checkpoint: boolean) {
    const current = this.options.jobs.get(job.jobID)
    if (!current || current.epoch !== job.epoch) return
    if (current.captureID) await this.options.transfer.abort(current.captureID).catch((error: unknown) => {
      if (!(error instanceof SnapshotTransferError && [404, 409, 410].includes(error.status))) throw error
    })
    if (this.options.jobs.update(job.jobID, job.epoch, {
      state: "pending", captureID: null, parts: null, stagedPath: null, stagedBytes: null, stagedSha256: null,
      stagedMeta: checkpoint ? JSON.stringify({ forceFull: true }) : null,
      ...(checkpoint && job.kind === "base" ? { linkedRound: 0 } : {}),
      nextAttempt: this.now(),
    }, current.state)) await this.removeStaged(current.stagedPath)
  }

  private async transferFailed(job: SnapshotJob, error: SnapshotTransferError) {
    if (error.code === "round_checkpoint_required") return this.restageRound(job, true)
    if (error.code === "round_parent_unavailable") {
      const parentID = stagedMetadata(job).roundParentID
      const donor = this.options.jobs.donor(job)
      const replaced = donor && parentID !== donor.captureID && parentID !== donor.roundReceipt && parentID !== stagedMetadata(donor).roundAttemptID
      return this.restageRound(job, !replaced)
    }
    if (error.code === "round_parent_pending") {
      // A previous upload can stay open for the cloud's whole abandon window. Stop waiting for it.
      if (job.admittedAt <= this.options.jobs.roundLinkCutoff()) return this.restageRound(job, true)
      this.options.jobs.update(job.jobID, job.epoch, { detail: error.code, nextAttempt: this.now() + POLICY_TTL_MS })
      this.options.warn({ jobID: job.jobID, state: job.state, reason: error.code })
      return
    }
    if (error.code === "inventory_not_ready") {
      this.options.jobs.update(job.jobID, job.epoch, { inventorySha256: null })
      return this.retry(job, error)
    }
    if (error.code === "dependency_unavailable" && job.stagedPath?.endsWith(".project")) return this.restageRound(job, true)
    if (error.code === "dependency_unavailable" && job.stagedPath?.endsWith(".delta")) {
      const { transport, ...meta } = stagedMetadata(job)
      if (transport) {
        const fullPath = job.stagedPath.slice(0, -".delta".length)
        if (job.captureID) await this.options.transfer.abort(job.captureID).catch((err: unknown) => {
          if (!(err instanceof SnapshotTransferError && [404, 409, 410].includes(err.status))) throw err
        })
        if (transport.lazy) {
          // No full payload exists locally. Rebuild it from the same frozen inputs, once, even
          // after a restart or while discovery still advertises the rejected dependency.
          if (this.options.jobs.update(job.jobID, job.epoch, {
            state: "pending", captureID: null, parts: null, stagedPath: null, stagedBytes: null,
            stagedSha256: null, stagedMeta: JSON.stringify({ forceFull: true }), nextAttempt: this.now(),
          })) await rm(job.stagedPath, { force: true })
          return
        }
        if (this.options.jobs.update(job.jobID, job.epoch, {
          state: "staged", captureID: null, parts: null, stagedPath: fullPath, stagedBytes: transport.fullBytes,
          stagedSha256: transport.fullSha256, stagedMeta: JSON.stringify(meta), nextAttempt: this.now(),
        })) await rm(job.stagedPath, { force: true })
        return
      }
    }
    if (error.status === 403 && error.code === "collection_disabled") {
      this.policy = { value: { enabled: false }, at: this.now() }
      const current = this.options.jobs.get(job.jobID)
      if (current?.epoch === job.epoch) await this.pause(current)
      return
    }
    if (error.status === 409 && (error.code === "base_skipped" || error.code === "capture_skipped")) {
      // The control plane already holds this skip; nothing is left to report.
      this.options.jobs.update(job.jobID, job.epoch, { state: "skipped", reason: job.reason ?? error.code })
      return this.removeStaged(job.stagedPath)
    }
    if (error.status === 409 && error.code === "stale_epoch") {
      // The control plane holds a newer result for this side than this job: this one is obsolete.
      this.options.jobs.update(job.jobID, job.epoch, { state: "failed", reason: "stale_epoch", captureID: null })
      return this.removeStaged(job.stagedPath)
    }
    if (error.status === 409 && error.code === "superseded") {
      // Another attempt replaced this one: begin again with the same staged file.
      this.options.jobs.update(job.jobID, job.epoch, { state: "staged", captureID: null, parts: null })
      return this.retry(job, error)
    }
    if (error.status === 410 && error.code === "capture_deleted") {
      // The turn's captures were deleted or expired on the control plane, and deletion is final.
      this.options.jobs.update(job.jobID, job.epoch, { state: "cancelled", reason: error.code, captureID: null, parts: null })
      return this.removeStaged(job.stagedPath)
    }
    if (error.status === 409 && error.code === "capture_conflict") {
      // The control plane holds a different capture for this slot; retrying cannot change it.
      this.options.jobs.update(job.jobID, job.epoch, { state: "failed", reason: error.code, detail: error.message })
      return this.removeStaged(job.stagedPath)
    }
    if (error.status === 409 && error.code === "base_not_ready") {
      this.options.jobs.update(job.jobID, job.epoch, { nextAttempt: this.now() + BASE_WAIT_MS })
      return
    }
    if (error.status === 413) {
      // Over the battle's byte budget, or over its own size limit: this capture stops here and says
      // why. Nothing already stored is removed to make room.
      if (error.code === "battle_budget_exceeded") return this.skip(job, error.code, error.message)
      return this.skip(job, job.kind === "side" ? "patch_too_large" : "archive_too_large", error.message)
    }
    if (error.status === 410 || error.status === 422) {
      // The upload expired or the stored bytes did not match: start a fresh upload of the staged file.
      this.options.jobs.update(job.jobID, job.epoch, { state: "staged", captureID: null, parts: null })
      return this.retry(job, error)
    }
    if (error.status === 400) {
      this.options.jobs.update(job.jobID, job.epoch, { state: "failed", reason: "refused", detail: error.message })
      return this.removeStaged(job.stagedPath)
    }
    return this.retry(job, error)
  }

}

export * as SnapshotCollection from "./collector"
