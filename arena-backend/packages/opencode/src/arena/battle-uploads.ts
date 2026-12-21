import type { Database } from "bun:sqlite"
import { BattleKeys } from "./battle-keys"
import { ResearchUploader, type ResearchUploadWarning } from "./research"
import { ResearchQueue } from "./research-queue"
import { SnapshotCollector, type CollectorWarning } from "./research-snapshot/collector"
import { SnapshotJobs } from "./research-snapshot/jobs"
import { SnapshotTransfer, SnapshotTransferError } from "./research-snapshot/transfer"

const SCAN_INTERVAL_MS = 60_000
const REGISTER_DELAY_MS = 2_000
/** A battle the cloud still has no assignment for after this long never gets one. */
const ASSIGNMENT_WAIT_MS = 60 * 60_000

interface Partition {
  collector?: SnapshotCollector
  readonly uploaders: Map<string, ResearchUploader>
}

export interface BattleUploadOptions {
  readonly database: Database
  readonly sourceID: string
  /** The daemon's runtime route and token. A battle-signed request passes through it with no session. */
  readonly url: string
  readonly token: string
  /** The signed-in account's partition, whose battles get keys. */
  readonly active: { readonly partition: string; readonly accountID: string }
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
  private readonly partitions = new Map<string, Partition>()
  private readonly now: () => number
  private registerTimer: ReturnType<typeof setTimeout> | undefined
  private registering: Promise<void> | undefined
  private readonly scanTimer: ReturnType<typeof setInterval>
  /** An older control plane has no key route; ask again after the next restart. */
  private unsupported = false
  private closed = false

  constructor(private readonly options: BattleUploadOptions) {
    this.now = options.now ?? Date.now
    this.keys = new BattleKeys(options.database, { sourceID: options.sourceID, now: this.now })
    this.scanTimer = setInterval(() => {
      this.wake()
      this.scan()
    }, SCAN_INTERVAL_MS)
    this.scanTimer.unref()
    this.wake()
    this.scan()
  }

  /**
   * New work: register keys for the signed-in account's battles soon, and pick up writes to other
   * accounts' battles, which go to those accounts' queues.
   */
  wake() {
    if (this.closed || this.registerTimer) return
    this.registerTimer = setTimeout(() => {
      this.registerTimer = undefined
      this.scan()
      for (const entry of this.partitions.values()) {
        entry.collector?.wake()
        for (const uploader of entry.uploaders.values()) uploader.wake()
      }
      if (!this.unsupported) this.registering ??= this.register().finally(() => (this.registering = undefined))
    }, REGISTER_DELAY_MS)
    this.registerTimer.unref()
  }

  async register() {
    const { partition, accountID } = this.options.active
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

  /** Starts work for each other account's keyed battles, and stops what has none left. */
  scan() {
    if (this.closed) return
    for (const { partition, accountID } of this.keys.otherPartitions(this.options.active.partition)) {
      let entry = this.partitions.get(partition)
      if (!entry) this.partitions.set(partition, (entry = { uploaders: new Map() }))
      const keyed = new Set(this.keys.keyed(partition))
      this.startCollector(entry, partition, accountID)
      const queue = new ResearchQueue(this.options.database, partition)
      queue.prepareAll()
      for (const turnID of queue.battles()) {
        if (!keyed.has(turnID) || entry.uploaders.has(turnID)) continue
        entry.uploaders.set(turnID, new ResearchUploader({
          url: this.options.url,
          token: this.options.token,
          sourceID: this.options.sourceID,
          queue: new ResearchQueue(this.options.database, partition, turnID),
          warn: this.options.warnResearch,
          fetch: this.options.fetch,
          intervalMs: this.options.intervalMs,
          battle: {
            sign: (body) => this.keys.sign(partition, turnID, "/api/research", body),
            observeServerTime: (time) => this.keys.observeServerTime(time),
          },
        }))
      }
      for (const [turnID, uploader] of entry.uploaders) {
        if (keyed.has(turnID) && new ResearchQueue(this.options.database, partition, turnID).count) continue
        entry.uploaders.delete(turnID)
        void uploader.close()
      }
    }
  }

  private startCollector(entry: Partition, partition: string, accountID: string) {
    if (entry.collector) return
    const destinations = this.options.database
      .query<{ destination: string }, [string]>("SELECT DISTINCT destination FROM arena_snapshot_jobs WHERE partition = ?")
      .all(partition)
    // Rows from before a destination change need their owner to move them.
    if (destinations.length !== 1) return
    const jobs = new SnapshotJobs(this.options.database, {
      partition, accountID, destination: destinations[0]!.destination, keyedOnly: true, now: this.now,
    })
    if (jobs.nextAttemptAt() === undefined) return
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
      fetch: this.options.fetch,
      battle: {
        sign: (body, turnID, captureID) => {
          const battle = turnID ?? captureTurn(captureID) ?? (captureID ? undefined : fallback())
          return battle ? this.keys.sign(partition, battle, "/api/research/snapshots", body) : undefined
        },
        observeServerTime: (time) => this.keys.observeServerTime(time),
      },
    })
    entry.collector = new SnapshotCollector({
      jobs,
      transfer,
      sourceID: this.options.sourceID,
      directory: this.options.snapshotDirectory,
      warn: this.options.warnSnapshot,
      now: this.now,
    })
  }

  async close() {
    this.closed = true
    clearInterval(this.scanTimer)
    if (this.registerTimer) clearTimeout(this.registerTimer)
    await this.registering
    await Promise.all(
      [...this.partitions.values()].flatMap((entry) => [
        entry.collector?.close(),
        ...[...entry.uploaders.values()].map((uploader) => uploader.close()),
      ]),
    )
  }
}
