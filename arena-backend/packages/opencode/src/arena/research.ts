import { z } from "zod"
import { MAX_RESEARCH_BATCH_BYTES, MAX_RESEARCH_BATCH_RECORDS } from "@agent-duel/arena-service/research-protocol"
import type { ResearchQueue, QueuedResearchRecord } from "./research-queue"

const receiptSchema = z.object({ received: z.number().int().nonnegative(), stored: z.number().int().nonnegative() })
const FLUSH_INTERVAL_MS = 1000
const UPLOAD_TIMEOUT_MS = 60_000
const MAX_RETRY_MS = 60_000
const REJECTED_RETRY_MS = 60 * 60_000

export interface ResearchUploadWarning {
  reason: "upload_failed" | "upload_rejected"
  records: number
  bytes: number
  status?: number
  retryAt: number
}
export interface ResearchUploadOptions {
  url: string
  token: string
  sourceID: string
  queue: ResearchQueue
  warn: (warning: ResearchUploadWarning) => void
  intervalMs?: number
  timeoutMs?: number
  retryBaseMs?: number
  maxRetryMs?: number
  rejectedRetryMs?: number
  now?: () => number
  random?: () => number
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** When hosted, one desktop scheduler drives both record batches and snapshot jobs. */
  schedule?: () => void
  /**
   * Signs a batch with a battle key, for a queue that holds one battle of a signed-out account.
   * Returns undefined while no key is live. The daemon then sends the batch without a session.
   */
  battle?: {
    sign(body: string): Record<string, string> | undefined
    observeServerTime(serverTime: unknown): void
  }
}

export type ResearchSource = Pick<ResearchUploadOptions, "queue" | "battle">

export class ResearchUploader {
  private sources: ResearchSource[]
  private cursor = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerAt = Infinity
  private inFlight: Promise<void> | undefined
  private controller: AbortController | undefined
  private closed = false
  private readonly prefix: string
  private readonly now: () => number

  constructor(private readonly options: ResearchUploadOptions) {
    this.sources = [options]
    this.prefix = `{"version":1,"sourceID":${JSON.stringify(options.sourceID)},"records":[`
    this.now = options.now ?? Date.now
    this.wake()
  }

  setBattles(battles: ResearchSource[]) {
    this.sources = [this.options, ...battles]
    this.wake()
  }

  get nextAttemptAt() {
    return this.timerAt
  }

  private due(queue: ResearchQueue, now: number) {
    const recovery = queue.recoveryAt(now, this.options.rejectedRetryMs ?? REJECTED_RETRY_MS)
    const work = Math.min(queue.count ? now : Infinity, recovery ?? Infinity)
    return work === Infinity ? Infinity : Math.max(work, queue.retry().nextAttempt)
  }

  /** New writes only wake the uploader. They are already durable in the local write transaction. */
  wake() {
    if (this.closed || this.inFlight) return
    const now = this.now()
    let due = Infinity
    for (const { queue } of this.sources) due = Math.min(due, this.due(queue, now))
    const at = Math.max(now + (this.options.intervalMs ?? FLUSH_INTERVAL_MS), due)
    if (this.timerAt <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.timerAt = at
    if (this.options.schedule) return this.options.schedule()
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, at - now)
    this.timer.unref()
  }

  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight
    if (this.closed) return Promise.resolve()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.timerAt = Infinity
    // Rotate after one batch. A busy battle or a backed-off request cannot block another queue.
    const now = this.now()
    let source: ResearchSource | undefined
    for (let i = 0; i < this.sources.length; i++) {
      this.cursor %= this.sources.length
      const candidate = this.sources[this.cursor++]!
      if (this.due(candidate.queue, now) <= now) {
        source = candidate
        break
      }
    }
    if (!source) {
      this.wake()
      return Promise.resolve()
    }
    const { queue } = source
    const records: QueuedResearchRecord[] = []
    let bytes = Buffer.byteLength(this.prefix) + 2
    let pending: QueuedResearchRecord[]
    try {
      const recovery = queue.recoveryAt(now, this.options.rejectedRetryMs ?? REJECTED_RETRY_MS)
      if (recovery !== undefined && recovery <= now) queue.retryRejected()
      pending = queue.peek(MAX_RESEARCH_BATCH_RECORDS, MAX_RESEARCH_BATCH_BYTES - bytes)
    } catch {
      this.defer(queue, 0, 0)
      this.wake()
      return Promise.resolve()
    }
    for (const record of pending) {
      const nextBytes = bytes + record.bytes + (records.length ? 1 : 0)
      if (nextBytes > MAX_RESEARCH_BATCH_BYTES) break
      records.push(record)
      bytes = nextBytes
    }
    if (records.length === 0) {
      this.wake()
      return Promise.resolve()
    }
    const body = `${this.prefix}${records.map((record) => record.json).join(",")}]}`
    const controller = new AbortController()
    this.controller = controller
    this.inFlight = this.upload(source, body, records, controller).finally(() => {
      this.inFlight = undefined
      this.controller = undefined
      this.wake()
    })
    return this.inFlight
  }

  private async upload({ queue, battle }: ResearchSource, body: string, records: QueuedResearchRecord[], controller: AbortController) {
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? UPLOAD_TIMEOUT_MS)
    timeout.unref()
    let status: number | undefined
    try {
      const send = async (pending: QueuedResearchRecord[]): Promise<void> => {
        const current = queue.pending(pending)
        if (this.closed || current.length === 0) return
        const payload = `${this.prefix}${current.map((record) => record.json).join(",")}]}`
        const signature = battle?.sign(payload)
        if (battle && !signature) throw new Error("No live battle key")
        const response = await (this.options.fetch ?? fetch)(`${this.options.url.replace(/\/$/, "")}/api/research`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json", ...signature },
          body: payload,
          signal: controller.signal,
        })
        status = response.status
        if (!response.ok) {
          const refusal = battle && status === 403 ? await response.json().catch(() => undefined) as Record<string, unknown> | undefined : undefined
          if (!refusal) await response.body?.cancel()
          if (refusal?.code === "battle_clock_skew") battle?.observeServerTime(refusal.serverTime)
          // A battle key sends only what the control plane accepts from it. A record it refuses, or
          // one the owner's queue would set aside, goes back to the owner untouched.
          if (battle && ([400, 413, 422].includes(status) || refusal?.code === "battle_scope")) {
            if (current.length > 1) {
              const middle = Math.ceil(current.length / 2)
              await send(current.slice(0, middle))
              await send(current.slice(middle))
              return
            }
            queue.release(current)
            return
          }
          if ([400, 413, 422].includes(status)) {
            if (current.length > 1) {
              const middle = Math.ceil(current.length / 2)
              await send(current.slice(0, middle))
              await send(current.slice(middle))
              return
            }
            queue.reject(current, `http_${status}`)
            this.options.warn({
              reason: "upload_rejected",
              records: 1,
              bytes: Buffer.byteLength(payload),
              status,
              retryAt: queue.recoveryAt(this.now(), this.options.rejectedRetryMs ?? REJECTED_RETRY_MS)!,
            })
            return
          }
          throw new Error("Research upload was refused")
        }
        const receipt = receiptSchema.parse(await response.json())
        if (receipt.received !== current.length || receipt.stored > receipt.received)
          throw new Error("Research upload acknowledgement is incomplete")
        if (!this.closed) queue.acknowledge(current)
      }
      await send(records)
    } catch {
      if (this.closed) return
      this.defer(queue, records.length, Buffer.byteLength(body), status)
    } finally {
      clearTimeout(timeout)
    }
  }

  private defer(queue: ResearchQueue, records: number, bytes: number, status?: number) {
    const failures = queue.retry().failures + 1
    const cap = this.options.maxRetryMs ?? MAX_RETRY_MS
    const base = this.options.retryBaseMs ?? 1000
    const exponential = Math.min(cap, base * 2 ** Math.min(failures - 1, 20))
    const random = this.options.random ?? Math.random
    const delay = Math.ceil(exponential * (0.5 + random() * 0.5))
    const retryAt = this.now() + delay
    queue.defer({ failures, nextAttempt: retryAt })
    this.options.warn({
      reason: "upload_failed",
      records,
      bytes,
      status,
      retryAt,
    })
  }

  async close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.controller?.abort()
    await this.inFlight
  }
}
