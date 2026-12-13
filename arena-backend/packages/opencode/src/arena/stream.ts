import { Cause, Duration, Effect, Queue, Stream } from "effect"
import type { ArenaSchema } from "./schema"
import { readRecord, type ArenaLive, type LiveChange, type LiveNotification } from "./live"

export type Frame =
  | { kind: "snapshot"; snapshot: ArenaSchema.Snapshot }
  | { kind: "changes"; changes: Array<LiveChange | { kind: "state"; snapshot: ArenaSchema.Snapshot }> }
  | { kind: "reset"; reason: string; code?: "not_battle_repository" }

interface Source {
  /** The watched chat: another chat's run events do not wake this stream. */
  chatID?: string
  live: ArenaLive
  // A full read calls `found` with the turn it is building as soon as it knows it, so the build
  // stops holding live changes from other battles in the engine.
  read: (full: boolean, found?: (turnID: string | undefined) => void) => Effect.Effect<ArenaSchema.Snapshot, Error>
  /** Whether the services it found differ from the ones recorded. */
  discover: Effect.Effect<boolean, Error>
  onChange: (listener: () => void) => () => void
}

/**
 * How long discovery waits before its next pass, in milliseconds. It polls once a second while the
 * chat changes or its services do, and backs off while neither does: a battle waiting for its vote
 * changes nothing for minutes. Each period divides the next, so streams on different steps still
 * wake together and share one read of the process table (`sharedProcessTable`).
 */
export const DISCOVERY_PERIODS_MS = [1_000, 2_000, 4_000] as const

function key(change: LiveChange): string {
  switch (change.kind) {
    case "message":
      return change.runId + "/m/" + change.message.id
    case "part":
      return change.runId + "/p/" + change.part.id
    case "text":
      return change.runId + "/p/" + change.partId
    case "remove_message":
      return change.runId + "/m/" + change.messageId
    case "remove_part":
      return change.runId + "/p/" + change.partId
  }
}

const REMOVED = Symbol("removed")

// The wire size of a change, for the buffer limit only. It reads lengths, never builds the
// string a full serialize would: token deltas arrive per token, and a streamed part's text
// grows with every one, so measuring by stringifying rebuilt a string that grows with the
// turn for each delta. A string counts at three bytes per code unit plus two per character
// JSON would escape, found by scanning only the first 4,096 code units \u2014 a long string's
// text is the part that arrives measured, and scanning all of it per token is the cost this
// path exists to avoid. The count over-reads plain text (three bytes where the wire spends
// one or two) and under-reads only a string made of escapes past the cap; nothing depends
// on the exact count, only on the 4 MiB the buffer may hold.
function byteSize(value: unknown): number {
  if (typeof value === "string") return value.length * 3 + 2 + escaping(value)
  if (typeof value === "number") return JSON.stringify(value)?.length ?? 0
  if (typeof value === "boolean") return value ? 4 : 5
  if (value === null || value === undefined) return 4
  if (Array.isArray(value)) {
    if (value.length === 0) return 2
    let bytes = 1
    for (const item of value) bytes += byteSize(item) + 1
    return bytes
  }
  if (typeof value !== "object") return 4
  let bytes = 1
  let keys = 0
  for (const [name, item] of Object.entries(value)) {
    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue
    bytes += name.length * 3 + 3 + escaping(name) + byteSize(item) + 1
    keys++
  }
  return keys === 0 ? 2 : bytes
}

// How many characters of `value` JSON would escape, charged at two bytes each so the size
// never under-reads within the scanned head. Scanning more than the head is the cost the
// flat charge exists to avoid; escapes past it are left to that charge.
function escaping(value: string): number {
  let count = 0
  const limit = Math.min(value.length, 4096)
  for (let index = 0; index < limit; index++) {
    const code = value.charCodeAt(index)
    if (code === 0x22 || code === 0x5c || code < 0x20) count += 2
    else if (code >= 0xd800 && code <= 0xdfff) count += 4
  }
  return count * 2
}
// A copy of a read's message or part list, indexed by id once, so each change is a lookup rather
// than a scan and a copy of a list that runs to thousands in a long turn.
class Records {
  private readonly items: unknown[]
  private readonly index = new Map<string, number>()
  private repeated = false
  private removed = false

  constructor(items: readonly unknown[]) {
    this.items = [...items]
    this.items.forEach((item, position) => {
      const id = readRecord(item)?.id
      if (typeof id !== "string") return
      if (this.index.has(id)) this.repeated = true
      else this.index.set(id, position)
    })
  }
  put(item: { id: string }) {
    const position = this.index.get(item.id)
    if (position !== undefined) {
      this.items[position] = item
      return
    }
    this.index.set(item.id, this.items.length)
    this.items.push(item)
  }
  remove(id: string) {
    const position = this.index.get(id)
    if (position === undefined) return
    this.index.delete(id)
    this.removed = true
    this.items[position] = REMOVED
    // A read holds each id once; should one repeat, drop its later copies too.
    if (this.repeated)
      for (let next = position + 1; next < this.items.length; next++)
        if (readRecord(this.items[next])?.id === id) this.items[next] = REMOVED
  }
  list(): unknown[] {
    return this.removed ? this.items.filter((item) => item !== REMOVED) : this.items
  }
}

export function reconcileBootstrap(
  snapshot: ArenaSchema.Snapshot,
  changes: Iterable<LiveChange>,
  live: ArenaLive,
): ArenaSchema.Snapshot {
  const byRun = new Map<string, LiveChange[]>()
  function add(change: LiveChange) {
    const list = byRun.get(change.runId)
    if (list) list.push(change)
    else byRun.set(change.runId, [change])
  }
  for (const change of changes) add(change)
  for (const run of snapshot.runs) for (const part of live.partsFor(run.id)) add({ kind: "part", runId: run.id, part })
  const runs = snapshot.runs.map((run) => {
    const selected = byRun.get(run.id)
    if (!selected) return { ...run, messages: run.messages ?? [], parts: run.parts ?? {} }
    const messages = new Records(run.messages ?? [])
    const parts: Record<string, readonly unknown[]> = { ...(run.parts ?? {}) }
    // By message: its part list, copied and indexed the first time a change touches it.
    const touched = new Map<string, Records>()
    function partsOf(messageID: string) {
      let records = touched.get(messageID)
      if (!records) {
        records = new Records(parts[messageID] ?? [])
        touched.set(messageID, records)
      }
      return records
    }
    for (const change of selected) {
      if (change.kind === "message") messages.put(change.message)
      else if (change.kind === "part") partsOf(change.part.messageID).put(change.part)
      else if (change.kind === "remove_message") {
        messages.remove(change.messageId)
        touched.delete(change.messageId)
        delete parts[change.messageId]
      } else if (change.kind === "remove_part") partsOf(change.messageId).remove(change.partId)
    }
    for (const [messageID, records] of touched) parts[messageID] = records.list()
    return { ...run, messages: messages.list(), parts }
  })
  return { ...snapshot, runs, events: [] }
}

function lifecycle(snapshot: ArenaSchema.Snapshot) {
  return JSON.stringify([snapshot.turn?.id, snapshot.runs.map((run) => [run.id, run.sessionID, run.promptMessageID])])
}

function control(snapshot: ArenaSchema.Snapshot): ArenaSchema.Snapshot {
  return { ...snapshot, events: [], runs: snapshot.runs.map(({ messages, parts, ...run }) => run) }
}

export function createArenaStream(source: Source): Stream.Stream<Frame, Error> {
  return Stream.callback<Frame, Error>(
    (queue) =>
      Effect.gen(function* () {
        // Changes that arrive while a snapshot builds, by the record they replace.
        const bootstrap = new Map<string, { turnID: string; change: LiveNotification["replacement"]; bytes: number }>()
        let pending: LiveChange[] = []
        let pendingBytes = 0
        let building = true
        // The turn the build reads, once the read has found it. Boxed: a chat without a battle has none.
        let target: { readonly turnID: string | undefined } | undefined
        let dirty = true
        let revision = 0
        let currentTurn: string | undefined
        let currentLifecycle = ""
        let currentSessions = new Map<string, string | undefined>()
        const pendingRoots = new Map<string, string>()
        let lastControl = ""
        let overflow = false
        // Anything the chat did since the last discovery, and how far discovery has backed off.
        let active = false
        let quiet = 0

        function fail() {
          overflow = true
          pending = []
          bootstrap.clear()
          Queue.failCauseUnsafe(queue, Cause.fail(new Error("Arena stream buffer exceeded; resynchronize")))
        }
        function changed() {
          dirty = true
          revision += 1
          active = true
        }
        function drop(id: string) {
          const held = bootstrap.get(id)
          if (!held) return
          pendingBytes -= held.bytes
          bootstrap.delete(id)
        }
        // The engine has one live feed for every battle. Until the build knows its turn it holds them
        // all; after, only its own, so another chat's battle cannot overflow this one's build.
        function aim(turnID: string | undefined) {
          if (!building) return
          target = { turnID }
          for (const [id, held] of bootstrap) if (held.turnID !== turnID) drop(id)
        }
        function capture(event: LiveNotification) {
          // The feed carries every battle in the engine; only this chat's own keep discovery quick.
          if (event.turnID === currentTurn) active = true
          if (overflow) return
          if (!building && event.turnID !== currentTurn) return
          if (building) {
            // In-progress text already lives in the separate baseline overlay.
            if (event.change.kind === "text") return
            if (target && event.turnID !== target.turnID) return
            const replacement = event.replacement
            if (replacement.kind === "remove_message") {
              for (const [id, { change }] of bootstrap) {
                if (
                  change.runId === replacement.runId &&
                  change.kind === "part" &&
                  change.part.messageID === replacement.messageId
                )
                  drop(id)
              }
            }
            const id = key(replacement)
            const bytes = byteSize(replacement)
            // Replaced in place: new messages and parts must keep the order they arrived in.
            pendingBytes += bytes - (bootstrap.get(id)?.bytes ?? 0)
            bootstrap.set(id, { turnID: event.turnID, change: replacement, bytes })
          } else {
            const change = event.change
            pendingRoots.set(change.runId, event.rootSessionID)
            const previous = pending.at(-1)
            if (
              previous?.kind === "text" &&
              change.kind === "text" &&
              key(previous) === key(change) &&
              previous.offset + previous.text.length === change.offset
            ) {
              previous.text += change.text
            } else pending.push({ ...change })
            pendingBytes += byteSize(change)
          }
          // The build's map holds one entry per changed record, so only its bytes count. Counted
          // against 256 as well, a slow build of a busy battle failed and started over. The size
          // limit is in the estimate's units (three bytes a code unit, see `byteSize`), so it
          // takes the same 4 MiB of wire form the exact count allowed.
          if (pendingBytes > 12 * 1024 * 1024 || pending.length > 256) fail()
        }

        const off = source.live.subscribe(capture)
        const offDirty = source.live.onDirty(changed, source.chatID)
        const offChange = source.onChange(changed)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            off()
            offDirty()
            offChange()
            pending = []
            bootstrap.clear()
          }),
        )

        const hydrate = Effect.gen(function* () {
          building = true
          target = undefined
          pending = []
          pendingBytes = 0
          bootstrap.clear()
          const read = yield* source.read(true, aim)
          if (overflow) return yield* Effect.fail(new Error("Arena bootstrap buffer exceeded"))
          const snapshot = reconcileBootstrap(
            read,
            Array.from(bootstrap.values(), (held) => held.change),
            source.live,
          )
          currentTurn = snapshot.turn?.id
          currentLifecycle = lifecycle(snapshot)
          currentSessions = new Map(snapshot.runs.map((run) => [run.id, run.sessionID]))
          lastControl = JSON.stringify(control(snapshot))
          bootstrap.clear()
          pendingBytes = 0
          building = false
          yield* Queue.offer(queue, { kind: "snapshot", snapshot })
        })
        yield* hydrate

        const flush = Effect.gen(function* () {
          if (building || overflow || !pending.length) return
          // A newly prepared session can emit before its control read finishes.
          // Hold that run's events until hydration publishes its session identity.
          const blocked = new Set(
            pending
              .filter((change) => {
                if (!currentSessions.get(change.runId)) return true
                // A child belongs to the same run; only a replacement root requires hydration.
                return currentSessions.get(change.runId) !== pendingRoots.get(change.runId)
              })
              .map((change) => change.runId),
          )
          if (blocked.size) dirty = true
          const changes = pending.filter((change) => !blocked.has(change.runId))
          pending = pending.filter((change) => blocked.has(change.runId))
          pendingBytes -= changes.reduce((bytes, change) => bytes + byteSize(change), 0)
          if (!changes.length) return
          yield* Queue.offer(queue, { kind: "changes", changes })
        })
        const tick = Effect.gen(function* () {
          if (overflow) return
          if (dirty) {
            dirty = false
            const started = revision
            const snapshot = yield* source.read(false)
            if (started !== revision) {
              dirty = true
              return
            }
            if (lifecycle(snapshot) !== currentLifecycle) {
              yield* hydrate
              return
            }
            const serialized = JSON.stringify(snapshot)
            if (serialized !== lastControl) {
              yield* flush
              lastControl = serialized
              yield* Queue.offer(queue, { kind: "changes", changes: [{ kind: "state", snapshot }] })
            }
          }
        })
        yield* flush.pipe(
          Effect.andThen(Effect.sleep("100 millis")),
          Effect.forever,
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              Queue.failCauseUnsafe(queue, cause)
            }),
          ),
          Effect.forkScoped,
        )
        yield* tick.pipe(
          Effect.andThen(Effect.sleep("100 millis")),
          Effect.forever,
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              Queue.failCauseUnsafe(queue, cause)
            }),
          ),
          Effect.forkScoped,
        )
        // Service liveness has no event source; changed discoveries notify through the Store.
        // On a whole multiple of its period, so every open stream discovers at the same moment.
        const discover = Effect.gen(function* () {
          const found = yield* source.discover
          quiet = found || active ? 0 : Math.min(quiet + 1, DISCOVERY_PERIODS_MS.length - 1)
          active = false
          const period = DISCOVERY_PERIODS_MS[quiet]!
          yield* Effect.sleep(Duration.millis(period - (Date.now() % period)))
        })
        yield* discover.pipe(
          Effect.forever,
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              Queue.failCauseUnsafe(queue, cause)
            }),
          ),
          Effect.forkScoped,
        )
      }),
    { bufferSize: 1 },
  )
}
