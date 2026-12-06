import { expect, test } from "bun:test"
import { Schema } from "effect"
import { ArenaLive, readRecord, type LiveChange } from "../../src/arena/live"
import { Snapshot, type Snapshot as SnapshotType } from "../../src/arena/schema"
import { reconcileBootstrap } from "../../src/arena/stream"

function snapshot(messages: unknown[], parts: Record<string, unknown[]>) {
  const decoded = Schema.decodeUnknownSync(Snapshot)({
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "canonical",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    history: [],
    events: [],
    runs: ["a", "b"].map((id) => ({
      id,
      side: id,
      sessionID: id,
      descendantSessionIDs: [],
      worktree: "/tmp/" + id,
      worktreeName: id,
      worktreeActive: true,
      runState: "pending",
      durationMs: null,
      selectable: false,
      applicable: false,
      canRetry: false,
      canAcceptFailed: false,
    })),
  })
  // Set after decoding, which would copy the records and lose their counting getters.
  return { ...decoded, runs: decoded.runs.map((run) => ({ ...run, messages, parts })) }
}

// The scan-and-copy version this replaced, kept as the reference for what a reconcile must produce.
function reference(snapshot: SnapshotType, changes: Iterable<LiveChange>, live: ArenaLive): SnapshotType {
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

test("reconciling 300 changes into a 4,000-message run reads each record once", () => {
  let reads = 0
  function counted(fields: Record<string, unknown> & { id: string }) {
    const { id, ...rest } = fields
    return Object.defineProperty(rest, "id", {
      enumerable: true,
      get: () => {
        reads++
        return id
      },
    })
  }
  const messages = Array.from({ length: 4000 }, (_, index) => counted({ id: "m" + index, sessionID: "a" }))
  const parts = {
    m0: Array.from({ length: 2000 }, (_, index) => counted({ id: "p" + index, messageID: "m0", sessionID: "a" })),
  }
  const changes: LiveChange[] = []
  for (let index = 0; index < 150; index++) {
    // Half update a message or part near the end, half add one.
    const message = index % 2 ? "m" + (3999 - index) : "new-m" + index
    const part = index % 2 ? "p" + (1999 - index) : "new-p" + index
    changes.push({ kind: "message", runId: "a", message: { id: message, sessionID: "a" } })
    changes.push({ kind: "part", runId: "a", part: { id: part, messageID: "m0", sessionID: "a" } })
  }
  const run = snapshot(messages, parts)
  reads = 0
  const result = reconcileBootstrap(run, changes, new ArenaLive())
  expect(result.runs[0]!.messages).toHaveLength(4075)
  expect(result.runs[0]!.parts?.m0).toHaveLength(2075)
  // Run b has no changes and is not indexed. Run a: one read per existing message and part.
  expect(reads).toBeLessThanOrEqual(4000 + 2000)
})

test("reconciling matches the scanning version, removals and re-adds included", () => {
  let seed = 7
  const random = (limit: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % limit
  }
  const messages = Array.from({ length: 400 }, (_, index) => ({ id: "m" + index, sessionID: "a", n: 0 }))
  const parts: Record<string, unknown[]> = {}
  for (let index = 0; index < 400; index += 3)
    parts["m" + index] = Array.from({ length: 5 }, (_, part) => ({
      id: "p" + index + "-" + part,
      messageID: "m" + index,
      sessionID: "a",
      n: 0,
    }))
  // A repeated id, which a removal drops in full.
  messages.push({ id: "m7", sessionID: "a", n: -1 })
  parts.m3!.push({ id: "p3-1", messageID: "m3", sessionID: "a", n: -1 })
  const changes: LiveChange[] = [
    { kind: "message", runId: "a", message: { id: "m7", sessionID: "a", n: -2 } },
    { kind: "remove_message", runId: "a", messageId: "m7" },
    { kind: "remove_part", runId: "a", messageId: "m3", partId: "p3-1" },
  ]
  for (let step = 0; step < 3000; step++) {
    const runId = random(4) ? "a" : "b"
    const message = "m" + random(460)
    const part = "p" + message.slice(1) + "-" + random(8)
    const kind = random(20)
    if (kind < 8) changes.push({ kind: "message", runId, message: { id: message, sessionID: runId, n: step } })
    else if (kind < 16)
      changes.push({ kind: "part", runId, part: { id: part, messageID: message, sessionID: runId, n: step } })
    else if (kind < 18) changes.push({ kind: "remove_part", runId, messageId: message, partId: part })
    else changes.push({ kind: "remove_message", runId, messageId: message })
  }
  const live = new ArenaLive()
  live.capture(
    { runID: "a", turnID: "turn", rootSessionID: "a" },
    {
      type: "message.part.updated",
      properties: { part: { id: "streaming", messageID: "m3", sessionID: "a", type: "text", text: "so far" } },
    },
  )
  const before = JSON.stringify([messages, parts])
  const expected = reference(snapshot(messages, parts), changes, live)
  const actual = reconcileBootstrap(snapshot(messages, parts), changes, live)
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
  // The read's own lists are left as they were.
  expect(JSON.stringify([messages, parts])).toBe(before)
})
