import { createHash } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { exportTreeArchive, SnapshotSkip } from "./archive"
import { gitText, MissingObjectError, type SnapshotRepository } from "./git-objects"
import { baseJobID, type SnapshotJob, type SnapshotJobs } from "./jobs"
import { exportSidePatch } from "./patch"
import { effectiveLimits, pilotProject, readPilot, type CollectionPolicy, type Pilot } from "./policy"
import { SnapshotTransferError, type CaptureIdentity, type SnapshotTransfer, type UploadedPart } from "./transfer"

const MAX_RETRY_MS = 60_000
const MAX_EXPORT_RETRY_MS = 15 * 60_000
const BASE_WAIT_MS = 15_000
const POLICY_TTL_MS = 5 * 60_000
const IDLE_CHECK_MS = 5 * 60_000

/** Keeps the pilot file's current answer in memory, for admission inside a write transaction. */
export class PilotWatch {
  current: Pilot
  constructor(readonly file: string) {
    this.current = readPilot(file)
  }
  refresh() {
    this.current = readPilot(this.file)
    return this.current
  }
  inScope = (root: string) => pilotProject(this.current, root) !== undefined
}

export interface CollectorWarning {
  readonly jobID: string
  readonly state: string
  readonly reason?: string
  readonly status?: number
  readonly retryAt?: number
}

export interface CollectorOptions {
  readonly jobs: SnapshotJobs
  readonly transfer: SnapshotTransfer
  readonly sourceID: string
  /** `$PASEO_HOME/arena/research-snapshots`; staged files live in its `staging` directory. */
  readonly directory: string
  readonly pilot: PilotWatch
  readonly warn: (warning: CollectorWarning) => void
  readonly now?: () => number
  readonly random?: () => number
}

function stagingName(job: SnapshotJob) {
  const hash = createHash("sha256").update(job.jobID).digest("hex").slice(0, 32)
  return `${hash}-e${job.epoch}.${job.kind === "base" ? "tar.zst" : "patch"}`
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
    ...(job.endTree ? { endTree: job.endTree } : {}),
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

/**
 * One bounded background worker per hosted engine. It works only on its own partition (verified
 * account and control plane), so another account's jobs wait, untouched, until that account signs
 * in again. Nothing here runs on the battle-start path: admission only records a row.
 */
export class SnapshotCollector {
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerAt = Infinity
  private inFlight: Promise<void> | undefined
  private readonly shutdown = new AbortController()
  private closed = false
  private reconciled = false
  private policy: { readonly value: CollectionPolicy; readonly at: number } | undefined
  private readonly now: () => number
  private readonly staging: string

  constructor(private readonly options: CollectorOptions) {
    this.now = options.now ?? Date.now
    this.staging = path.join(options.directory, "staging")
    this.wake()
  }

  wake() {
    if (this.closed || this.inFlight) return
    const now = this.now()
    const at = Math.max(now, Math.min(this.options.jobs.nextAttemptAt() ?? Infinity, now + IDLE_CHECK_MS))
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
    this.inFlight = this.drain()
      .catch((error) => console.warn("[arena-research-snapshot] Worker pass failed", error))
      .finally(() => {
        this.inFlight = undefined
        this.wake()
      })
    return this.inFlight
  }

  private async drain() {
    await this.housekeeping()
    for (;;) {
      if (this.closed) return
      const job = this.options.jobs.next(this.now())
      if (!job) return
      await this.process(job)
    }
  }

  private async removeStaged(file: string | null) {
    if (file) await rm(file, { force: true }).catch(() => undefined)
  }

  private async housekeeping() {
    const pilot = this.options.pilot.refresh()
    await mkdir(this.staging, { recursive: true })
    for (const expired of this.options.jobs.expire(this.now(), pilot.localExpiryMs)) {
      await this.removeStaged(expired.stagedPath)
      this.options.warn({ jobID: expired.jobID, state: "expired", reason: "local_expiry" })
    }
    for (const job of this.options.jobs.active()) {
      if (job.partition !== this.options.jobs.partition) continue
      if (!["pending", "staged", "uploading"].includes(job.state)) continue
      if (pilotProject(pilot, job.projectRoot)) continue
      this.cancel(job, "project_out_of_scope")
    }
    if (this.reconciled) return
    // Staged files survive restarts for the jobs that need them. Anything else, including a file
    // a crash left half written, goes.
    const keep = this.options.jobs.referencedStagingFiles()
    for (const name of await readdir(this.staging).catch(() => [] as string[])) {
      const file = path.join(this.staging, name)
      if (!keep.has(file)) await rm(file, { force: true }).catch(() => undefined)
    }
    this.reconciled = true
  }

  private cancel(job: SnapshotJob, reason: string) {
    this.options.jobs.update(job.jobID, job.epoch, {
      state: job.captureID ? "cancelling" : "cancelled",
      reason,
      nextAttempt: this.now(),
    })
    if (!job.captureID) void this.removeStaged(job.stagedPath)
  }

  private async currentPolicy() {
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
    this.options.jobs.update(job.jobID, job.epoch, {
      state: "skipping",
      reason,
      detail: detail.slice(0, 512),
      nextAttempt: this.now(),
    })
    void this.removeStaged(job.stagedPath)
  }

  private async process(job: SnapshotJob) {
    try {
      if (job.state === "cancelling") return await this.finishCancel(job)
      if (job.state === "skipping") return await this.reportSkip(job)
      const policy = await this.currentPolicy()
      if (!policy.enabled) {
        for (const active of this.options.jobs.active()) {
          if (active.partition === this.options.jobs.partition && active.state !== "cancelling") {
            this.cancel(active, "collection_disabled")
          }
        }
        return
      }
      if (job.state === "pending") return await this.stage(job, policy)
      return await this.upload(job)
    } catch (error) {
      if (this.closed) return
      if (error instanceof SnapshotTransferError) return this.transferFailed(job, error)
      this.retry(job, error, job.state === "pending" ? MAX_EXPORT_RETRY_MS : MAX_RETRY_MS)
    }
  }

  private async finishCancel(job: SnapshotJob) {
    if (job.captureID) {
      await this.options.transfer.abort(job.captureID).catch((error: unknown) => {
        if (!(error instanceof SnapshotTransferError) || error.status >= 500 || error.status === 0) throw error
      })
    }
    await this.removeStaged(job.stagedPath)
    this.options.jobs.update(job.jobID, job.epoch, { state: "cancelled", captureID: null, parts: null })
  }

  private async reportSkip(job: SnapshotJob) {
    await this.options.transfer.skip({
      ...identity(job, this.options.sourceID),
      reason: job.reason ?? "unknown",
      ...(job.detail ? { detail: job.detail } : {}),
      diagnostics: parse(job.stagedMeta, {}),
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

  private async stage(job: SnapshotJob, policy: CollectionPolicy) {
    const project = pilotProject(this.options.pilot.current, job.projectRoot)
    const limits = project ? effectiveLimits(policy, project) : undefined
    if (!limits) return this.cancel(job, project ? "collection_disabled" : "project_out_of_scope")
    if (job.kind === "side") {
      const base = this.options.jobs.get(baseJobID(job.turnID))
      if (!base || ["skipping", "skipped", "failed", "cancelled", "cancelling", "expired"].includes(base.state)) {
        return this.skip(job, "base_skipped", `base job is ${base?.state ?? "missing"}`)
      }
      if (base.state !== "done") {
        this.options.jobs.update(job.jobID, job.epoch, { nextAttempt: this.now() + BASE_WAIT_MS })
        return
      }
    }
    let anchor: { anchorHeld: boolean }
    try {
      anchor = await this.verifyAnchor(job)
    } catch (error) {
      if (error instanceof MissingObjectError) return this.skip(job, "missing_object", error.message)
      throw error
    }
    const destination = path.join(this.staging, stagingName(job))
    const engine = parse<Record<string, unknown>>(job.engine, {})
    try {
      if (job.kind === "base") {
        const staged = await exportTreeArchive({
          repository: repository(job),
          tree: job.baseTree,
          limits,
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
        if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, meta)) await this.removeStaged(staged.path)
        return
      }
      const staged = await exportSidePatch({
        repository: repository(job),
        baseTree: job.baseTree,
        endTree: job.endTree!,
        limits,
        destination,
      })
      const meta = {
        ...staged.summary,
        appliedTree: staged.appliedTree,
        exportMs: staged.exportMs,
        objectFormat: job.baseTree.length === 64 ? "sha256" : "sha1",
        anchorHeld: anchor.anchorHeld,
      }
      if (!this.stageRecorded(job, staged.path, staged.bytes, staged.sha256, meta)) await this.removeStaged(staged.path)
    } catch (error) {
      if (error instanceof SnapshotSkip) return this.skip(job, error.reason, error.detail)
      if (error instanceof MissingObjectError) return this.skip(job, "missing_object", error.message)
      throw error
    }
  }

  private stageRecorded(job: SnapshotJob, file: string, bytes: number, sha256: string, meta: object) {
    return this.options.jobs.update(job.jobID, job.epoch, {
      state: "staged",
      stagedPath: file,
      stagedBytes: bytes,
      stagedSha256: sha256,
      stagedMeta: JSON.stringify(meta),
      attempts: 0,
      nextAttempt: this.now(),
      detail: null,
    })
  }

  private async upload(job: SnapshotJob) {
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
    const checkScope = () => {
      this.shutdown.signal.throwIfAborted()
      if (!pilotProject(this.options.pilot.refresh(), job.projectRoot)) {
        throw new SnapshotTransferError(403, "project_out_of_scope", "Project removed from the snapshot pilot")
      }
    }
    checkScope()
    const meta = parse<Record<string, unknown>>(job.stagedMeta, {})
    const verification =
      job.kind === "side" && typeof meta.appliedTree === "string"
        ? { applied: meta.appliedTree === job.endTree, resultTree: meta.appliedTree }
        : undefined
    const begun = await this.options.transfer.begin({
      ...identity(job, this.options.sourceID),
      objectFormat: typeof meta.objectFormat === "string" ? meta.objectFormat : "sha1",
      bytes: job.stagedBytes,
      sha256: job.stagedSha256,
      engine: parse(job.engine, {}),
      diagnostics: meta,
      ...(job.stagedBytes === 0 && verification ? { verification } : {}),
    })
    if (begun.status === "ready") return this.finish(job)
    if (!this.options.jobs.update(job.jobID, job.epoch, { state: "uploading", captureID: begun.captureID })) return
    const parts = await this.options.transfer.uploadParts({
      captureID: begun.captureID,
      file: job.stagedPath,
      bytes: job.stagedBytes,
      partBytes: begun.partBytes,
      done: begun.parts,
      signal: this.shutdown.signal,
      beforePart: checkScope,
      onPart: (uploaded: readonly UploadedPart[]) => {
        this.options.jobs.update(job.jobID, job.epoch, { parts: JSON.stringify(uploaded) })
      },
    })
    checkScope()
    await this.options.transfer.complete({ captureID: begun.captureID, parts, ...(verification ? { verification } : {}) })
    await this.finish(job)
  }

  private async finish(job: SnapshotJob) {
    if (this.options.jobs.update(job.jobID, job.epoch, { state: "done", attempts: 0, detail: null })) {
      await this.removeStaged(job.stagedPath)
      this.options.jobs.update(job.jobID, job.epoch, { stagedPath: null })
    }
  }

  private transferFailed(job: SnapshotJob, error: SnapshotTransferError) {
    if (error.status === 403 && error.code === "project_out_of_scope") {
      const current = this.options.jobs.get(job.jobID)
      if (current?.epoch === job.epoch) this.cancel(current, "project_out_of_scope")
      return
    }
    if (error.status === 403 && error.code === "collection_disabled") {
      this.policy = { value: { enabled: false }, at: this.now() }
      const current = this.options.jobs.get(job.jobID)
      if (current?.epoch === job.epoch) this.cancel(current, "collection_disabled")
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
      return this.skip(job, job.kind === "base" ? "archive_too_large" : "patch_too_large", error.message)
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

  async close() {
    this.closed = true
    this.shutdown.abort()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    await this.inFlight
  }
}

export * as SnapshotCollection from "./collector"
