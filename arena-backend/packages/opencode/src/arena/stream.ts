import { Cause, Effect, Queue, Stream } from "effect"
import type { ArenaSchema } from "./schema"
import { readRecord, type ArenaLive, type LiveChange, type LiveNotification } from "./live"

export type Frame =
  | { kind: "snapshot"; snapshot: ArenaSchema.Snapshot }
  | { kind: "changes"; changes: Array<LiveChange | { kind: "state"; snapshot: ArenaSchema.Snapshot }> }
  | { kind: "reset"; reason: string; code?: "not_battle_repository" }

interface Source {
  live: ArenaLive
  // A full read calls `found` with the turn it is building as soon as it knows it, so the build
  // stops holding live changes from other battles in the engine.
  read: (full: boolean, found?: (turnID: string | undefined) => void) => Effect.Effect<ArenaSchema.Snapshot, Error>
  discover: Effect.Effect<void, Error>
  onChange: (listener: () => void) => () => void
}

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

export function reconcileBootstrap(
  snapshot: ArenaSchema.Snapshot,
  changes: Iterable<LiveChange>,
  live: ArenaLive,
): ArenaSchema.Snapshot {
  const selected = [...changes]
  for (const run of snapshot.runs)
    for (const part of live.partsFor(run.id)) selected.push({ kind: "part", runId: run.id, part })
  const runs = snapshot.runs.map((run) => {
    let messages = [...(run.messages ?? [])]
    const parts: Record<string, readonly unknown[]> = { ...(run.parts ?? {}) }
    function put(items: readonly unknown[], item: Record<string, unknown>): unknown[] {
      const index = items.findIndex((value) => readRecord(value)?.id === item.id)
      const next = [...items]
      if (index < 0) next.push(item)
      else next[index] = item
      return next
    }
    for (const change of selected) {
      if (change.runId !== run.id) continue
      if (change.kind === "message") messages = put(messages, change.message)
      else if (change.kind === "part")
        parts[change.part.messageID] = put(parts[change.part.messageID] ?? [], change.part)
      else if (change.kind === "remove_message") {
        messages = messages.filter((item) => readRecord(item)?.id !== change.messageId)
        delete parts[change.messageId]
      } else if (change.kind === "remove_part")
        parts[change.messageId] = (parts[change.messageId] ?? []).filter(
          (item) => readRecord(item)?.id !== change.partId,
        )
    }
    return { ...run, messages, parts }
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

        function fail() {
          overflow = true
          pending = []
          bootstrap.clear()
          Queue.failCauseUnsafe(queue, Cause.fail(new Error("Arena stream buffer exceeded; resynchronize")))
        }
        function changed() {
          dirty = true
          revision += 1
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
            const bytes = Buffer.byteLength(JSON.stringify(replacement))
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
            pendingBytes += Buffer.byteLength(JSON.stringify(change))
          }
          // The build's map holds one entry per changed record, so only its bytes count. Counted
          // against 256 as well, a slow build of a busy battle failed and started over.
          if (pendingBytes > 4 * 1024 * 1024 || pending.length > 256) fail()
        }

        const off = source.live.subscribe(capture)
        const offDirty = source.live.onDirty(changed)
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
          pendingBytes = pending.reduce((bytes, change) => bytes + Buffer.byteLength(JSON.stringify(change)), 0)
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
        yield* source.discover.pipe(
          Effect.andThen(Effect.sleep("1 second")),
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
