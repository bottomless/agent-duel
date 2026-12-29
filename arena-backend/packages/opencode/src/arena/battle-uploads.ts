import type { Database } from "bun:sqlite"
import { BattleKeys } from "./battle-keys"
import { ResearchUploader, type ResearchUploadWarning, type ResearchSource } from "./research"
import { ResearchQueue } from "./research-queue"
import { SnapshotCollector, type CollectorOptions, type CollectorWarning } from "./research-snapshot/collector"
import { SnapshotJobs } from "./research-snapshot/jobs"
import { SnapshotTransfer, SnapshotTransferError } from "./research-snapshot/transfer"

const SCAN_INTERVAL_MS = 60_000
const REGISTER_DELAY_MS = 2_000
/** A battle the cloud still has no assignment for after this long never gets one. */
const ASSIGNMENT_WAIT_MS = 60 * 60_000

interface Partition {
  readonly queue: ResearchQueue
  readonly records: Map<string, ResearchSource>
  readonly snapshots: Pick<CollectorOptions, "jobs" | "transfer">
}

export interface BattleUploadOptions {
  readonly database: Database
  readonly sourceID: string
  /** The daemon's runtime route and token. A battle-signed request passes through it with no session. */
  readonly url: string
  readonly token: string
  /** The signed-in account's partition, whose battles get keys. */
  readonly jobs: SnapshotJobs
  readonly queue: ResearchQueue
  readonly migrationWorkers?: CollectorOptions["migrationWorkers"]
  readonly recorded?: CollectorOptions["recorded"]
  readonly historicalProgress?: CollectorOptions["historicalProgress"]
  readonly transfer: SnapshotTransfer
  readonly snapshotDirectory: string
  readonly warnResearch: (warning: ResearchUploadWarning) => void
  readonly warnSnapshot: (warning: CollectorWarning) => void
  readonly now?: () => number
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** How long a battle's research uploader waits after new work, for tests. */
  readonly intervalMs?: number
}

/**
 * Uploads stay with the battle, not the signed-in account. While an account is signed in, each of
 * its battles with upload work gets a key the cloud holds. The queued work of every other account
 * that has such keys goes on here, signed with each battle's key and without that account.
 */
export class BattleUploads {
  readonly keys: BattleKeys
  readonly collector: SnapshotCollector
  private readonly records: ResearchUploader
  private readonly partitions = new Map<string, Partition>()
  private readonly now: () => number
  private registerTimer: ReturnType<typeof setTimeout> | undefined
  private registering: Promise<void> | undefined
  private nextRecovery = 0
  private readonly scanTimer: ReturnType<typeof setInterval>
  /** An older control plane has no key route; ask again after the next restart. */
  private unsupported = false
  private closed = false

  constructor(private readonly options: BattleUploadOptions) {
    this.now = options.now ?? Date.now
    this.keys = new BattleKeys(options.database, { sourceID: options.sourceID, now: this.now })
    this.records = new ResearchUploader({
      url: options.url, token: options.token, sourceID: options.sourceID, queue: options.queue,
      warn: options.warnResearch, fetch: options.fetch, intervalMs: options.intervalMs, now: this.now,
      schedule: () => this.collector?.wake(),
    })
    this.collector = new SnapshotCollector({
      jobs: options.jobs, transfer: options.transfer, sourceID: options.sourceID, directory: options.snapshotDirectory,
      migrationWorkers: options.migrationWorkers, historicalProgress: options.historicalProgress,
      recorded: options.recorded, warn: options.warnSnapshot, now: this.now, records: this.records,
    })
    this.scanTimer = setInterval(() => this.wake(), SCAN_INTERVAL_MS)
    this.scanTimer.unref()
    this.wake()
    this.scan()
  }

  /**
   * New work: register keys for the signed-in account's battles soon, and pick up writes to other
   * accounts' battles, which go to those accounts' queues.
   */
  wake() {
    if (this.closed) return
    this.records.wake()
    this.collector.wake()
    if (this.registerTimer) return
    this.registerTimer = setTimeout(() => {
      this.registerTimer = undefined
      this.scan()
      if (!this.unsupported) this.registering ??= this.register().finally(() => (this.registering = undefined))
    }, REGISTER_DELAY_MS)
    this.registerTimer.unref()
  }

  async register() {
    await Promise.all([this.registerCurrent(), this.recoverLegacyUploads()])
  }

  private async registerCurrent() {
    const { partition, accountID } = this.options.jobs.scopeOf
    for (const battle of this.keys.toRegister(partition, accountID)) {
      if (this.closed) return
      try {
        const answer = await this.options.transfer.registerBattleKey({
          sourceID: this.options.sourceID, turnID: battle.turnID, chatID: battle.chatID, key: battle.publicKey,
        })
        this.keys.registered(partition, battle.turnID, Date.parse(answer.expiresAt))
      } catch (error) {
        if (!(error instanceof SnapshotTransferError)) return
        if (error.status === 400) {
          this.unsupported = true
          return
        }
        if (error.status === 410 || (error.code === "battle_not_ready" && this.now() - battle.createdAt >= ASSIGNMENT_WAIT_MS)) {
          this.keys.refused(partition, battle.turnID)
          continue
        }
        if (error.code === "battle_not_ready") continue
        return
      }
    }
  }

  private async recoverLegacyUploads() {
    if (this.now() < this.nextRecovery) return
    this.nextRecovery = this.now() + SCAN_INTERVAL_MS
    // scan() only sees accounts with a live key. Unprepared records can be the only work
    // left for a legacy battle, so expose their turn IDs before looking for recoverable keys.
    for (const { partition } of this.keys.legacyRecordPartitions(this.options.jobs.scopeOf)) {
      new ResearchQueue(this.options.database, partition).prepareAll()
    }
    for (const { partition, request } of this.keys.legacyUploads(this.options.jobs.scopeOf)) {
      if (this.closed) return
      try {
        const answer = await this.options.transfer.recoverBattleKey(request)
        this.keys.registered(partition, request.turnID, Date.parse(answer.expiresAt))
        this.scan()
      } catch (error) {
        // A stale attempt may have a usable sibling. Leave the owner's registration path intact.
        if (error instanceof SnapshotTransferError && error.code === "battle_recovery_refused") continue
        return
      }
    }
  }

  /** Refresh eligible queues without starting another upload worker. */
  scan() {
    if (this.closed) return
    const sources: ResearchSource[] = []
    const snapshots: Pick<CollectorOptions, "jobs" | "transfer">[] = []
    const active = this.options.jobs.scopeOf
    const live = new Set<string>()
    for (const { partition, accountID } of this.keys.otherPartitions(active)) {
      live.add(partition)
      let entry = this.partitions.get(partition)
      if (!entry) {
        entry = {
          queue: new ResearchQueue(this.options.database, partition),
          records: new Map(),
          snapshots: this.snapshotSource(partition, accountID),
        }
        this.partitions.set(partition, entry)
      }
      snapshots.push(entry.snapshots)
      entry.queue.prepareAll()
      const pending = new Set(entry.queue.battles().filter(turnID => this.keys.has(partition, turnID)))
      for (const turnID of entry.records.keys()) {
        if (!pending.has(turnID)) entry.records.delete(turnID)
      }
      for (const turnID of pending) {
        if (entry.records.has(turnID)) continue
        entry.records.set(turnID, {
          queue: new ResearchQueue(this.options.database, partition, turnID),
          battle: {
            sign: (body) => this.keys.sign(partition, turnID, "/api/research", body),
            observeServerTime: (time) => this.keys.observeServerTime(time),
          },
        })
      }
      sources.push(...entry.records.values())
    }
    for (const partition of this.partitions.keys()) {
      if (!live.has(partition)) this.partitions.delete(partition)
    }
    this.records.setBattles(sources)
    this.collector.setBattleSources(snapshots)
  }

  private snapshotSource(partition: string, accountID: string) {
    const { destination } = this.options.jobs.scopeOf
    const jobs = new SnapshotJobs(this.options.database, {
      partition, accountID, destination, keyedOnly: true, now: this.now,
    })
    const fallback = () => this.keys.keyed(partition)[0]
    const captureTurn = (captureID: string | undefined) =>
      captureID
        ? this.options.database
            .query<{ turnID: string }, [string, string]>(
              "SELECT turn_id AS turnID FROM arena_snapshot_jobs WHERE partition = ? AND capture_id = ?",
            )
            .get(partition, captureID)?.turnID
        : undefined
    const transfer = new SnapshotTransfer({
      url: this.options.url,
      token: this.options.token,
      storage: this.options.migrationWorkers,
      fetch: this.options.fetch,
      battle: {
        sign: (body, turnID, captureID) => {
          const battle = turnID ?? captureTurn(captureID) ?? (captureID ? undefined : fallback())
          return battle ? this.keys.sign(partition, battle, "/api/research/snapshots", body) : undefined
        },
        observeServerTime: (time) => this.keys.observeServerTime(time),
      },
    })
    return { jobs, transfer }
  }

  async close() {
    this.closed = true
    clearInterval(this.scanTimer)
    if (this.registerTimer) clearTimeout(this.registerTimer)
    await Promise.all([this.registering, this.records.close(), this.collector.close()])
  }
}
