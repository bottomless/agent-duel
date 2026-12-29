import type { MachineSleep } from "./records"

/** How often the watch reads the clock, so also how closely it times a sleep. */
const READ_MS = 1_000

/** A shorter gap between two reads is a busy engine, not a sleep. */
const SLEEP_MIN_MS = 10_000

/** Processor time this process has used, in milliseconds. */
function processorMs() {
  const { user, system } = process.cpuUsage()
  return (user + system) / 1_000
}

/**
 * Notices each sleep of the machine by the gap it leaves between two reads of the wall clock. The
 * monotonic clock cannot tell: Bun's stops while macOS and Linux sleep, but on Windows it keeps
 * counting. A long step that blocks the engine leaves the same gap, but uses the processor through
 * it, which a sleeping machine does not.
 */
export class SleepWatch {
  private readAt: number
  private processorAt: number
  private recorded: Promise<unknown> = Promise.resolve()
  private readonly timer: ReturnType<typeof setInterval>

  constructor(
    private readonly record: (sleep: MachineSleep) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly processor: () => number = processorMs,
  ) {
    this.readAt = now()
    this.processorAt = processor()
    this.timer = setInterval(() => void this.check(), READ_MS)
    this.timer.unref()
  }

  /**
   * Reads the clock now, and resolves once every sleep seen so far is saved. A run that ends right
   * after the machine wakes must not be measured before the next read.
   */
  async check(): Promise<void> {
    const from = this.readAt
    const to = this.now()
    this.readAt = to
    const used = this.processor() - this.processorAt
    this.processorAt += used
    if (to - from >= SLEEP_MIN_MS && used < (to - from) / 2) {
      const sleep = { startedAt: new Date(from), endedAt: new Date(to) }
      this.recorded = this.recorded.then(() => this.record(sleep))
    }
    await this.recorded
  }

  close() {
    clearInterval(this.timer)
  }
}

export * as ArenaSleepWatch from "./sleep-watch"
