import { createHash } from "node:crypto"
import { access, chmod, mkdir, mkdtemp, readdir, rm, unlink, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { connectLocalStore } from "@/arena/local-store"
import { MAX_ARTIFACT_BYTES, MAX_RUN_ARTIFACT_BYTES } from "@/arena/artifact"
import { compileFilter } from "@/arena/sqlite-query"
import { ArenaTranscriptArtifact } from "@/arena/transcript-artifact"
import type { ArenaRecord } from "@agent-duel/arena-service/collection"
import type { ChatDocument, ComparisonDocument, GenerationDocument, RunDocument, TurnDocument } from "@/arena/records"

const now = new Date("2026-01-01T00:00:00.000Z")

function chat(_id: string): ChatDocument {
  return {
    _id,
    repository: { projectID: "project", root: "/repo", branch: "main" },
    initialCanonicalSHA: "base",
    currentCanonicalSHA: "base",
    canonicalSessionID: "canonical",
    canonicalTranscriptVersion: 1,
    canonicalTranscriptHash: "hash",
    turnCount: 0,
    status: "ready",
    agentDuelCommit: "commit",
    agentDuelBuildNumber: 0,
    opencodeVersion: "version",
    agentDuelVersion: "0.4.0-beta.3",
    configuration: {
      modelPool: "model-pool",
      agent: "agent",
      plugins: "plugins",
      mcp: "mcp",
      skills: "skills",
      tools: "tools",
      system: "system",
    },
    utilityPromptVersion: "utility",
    createdAt: now,
    updatedAt: now,
  }
}

function generation(_id: string, callIndex: number, providerGenerationID?: string): GenerationDocument {
  return {
    _id,
    runID: "run",
    rootSessionID: "root-session",
    sessionID: "session",
    callIndex,
    requestID: `request-${callIndex}`,
    ...(providerGenerationID ? { providerGenerationID } : {}),
    requestedAlias: "arena-01",
    requestedTransportSlug: "hidden/model",
    canonicalSlug: "hidden/model",
    resolvedProvider: "provider",
    requestedReasoning: { effort: "high" },
    enforcedReasoning: { effort: "high" },
    classification: "root",
    startedAt: now,
  }
}

async function temporaryDirectory() {
  return mkdtemp(path.join(os.tmpdir(), "arena-local-store-"))
}

const generalFields = [
  ["chat", "chatID"],
  ["turn", "turnID"],
  ["run", "runID"],
  ["session", "sessionID"],
  ["canonical_session", "canonicalSessionID"],
  ["source_session", "sourceCanonicalSessionID"],
  ["state", "state"],
  ["status", "status"],
  ["user", "userId"],
] as const
const fullIndex = (name: string, field: string) =>
  `CREATE INDEX arena_documents_${name} ON arena_documents(collection, json_extract(document, '$."${field}"'))`
const newIndexes: Record<string, string> = Object.fromEntries(
  generalFields.map(([name, field]) => [
    name,
    fullIndex(name, field) + (name === "user" ? "" : ` WHERE json_extract(document, '$."${field}"') IS NOT NULL`),
  ]),
)
/** Every record in each, and one on the collection alone. */
const olderIndexes: Record<string, string> = {
  collection: "CREATE INDEX arena_documents_collection ON arena_documents(collection)",
  ...Object.fromEntries(generalFields.map(([name, field]) => [name, fullIndex(name, field)])),
}

function generalIndexes(database: Database) {
  const rows = database
    .query<
      { name: string; sql: string },
      []
    >("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'arena_documents_%'")
    .all()
  return Object.fromEntries(rows.map((row) => [row.name.replace("arena_documents_", ""), row.sql]))
}

/** A store with one run and these indexes, as an older version made it or was cut off while making it. */
function storeWithIndexes(directory: string, indexes: Record<string, string>) {
  const database = new Database(path.join(directory, "arena.sqlite"))
  database.run(
    "CREATE TABLE arena_documents (collection TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, PRIMARY KEY(collection, id))",
  )
  for (const sql of Object.values(indexes)) database.run(sql)
  database.run("INSERT INTO arena_documents VALUES ('runs', 'run', ?)", [
    JSON.stringify({ _id: "run", turnID: "turn", side: "a" }),
  ])
  database.close()
}

describe("local Arena store", () => {
  test("competing independent handles allow one compare-and-swap update", async () => {
    const directory = await temporaryDirectory()
    try {
      const [left, right] = await Promise.all([connectLocalStore({ directory }), connectLocalStore({ directory })])
      await left.chats.insertOne(chat("chat"))
      const [first, second] = await Promise.all([
        left.chats.findOneAndUpdate(
          { _id: "chat", status: "ready" },
          { $set: { status: "battle_active" } },
          { returnDocument: "after" },
        ),
        right.chats.findOneAndUpdate(
          { _id: "chat", status: "ready" },
          { $set: { status: "battle_active" } },
          { returnDocument: "after" },
        ),
      ])
      expect([first, second].filter((value) => value !== null)).toHaveLength(1)
      expect([first, second].filter((value) => value === null)).toHaveLength(1)
      expect((await left.chats.findOne({ _id: "chat" }))?.status).toBe("battle_active")
      await Promise.all([left.close(), right.close()])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("keeps source identity and mutation revisions across handles and reopen", async () => {
    const directory = await temporaryDirectory()
    const revisions: number[] = []
    try {
      const first = await connectLocalStore({ directory, onMutation: (mutation) => revisions.push(mutation.revision) })
      const second = await connectLocalStore({ directory, onMutation: (mutation) => revisions.push(mutation.revision) })
      expect(second.sourceID).toBe(first.sourceID)
      await first.chats.insertOne(chat("chat"))
      expect(await first.chats.findOne({ _id: "chat" }, { projection: { _id: 1, activeTurnID: 1 } })).toEqual({
        _id: "chat",
      })
      await second.chats.updateOne({ _id: "chat" }, { $set: { status: "battle_active" } })
      await Promise.all([first.close(), second.close()])
      expect(revisions.toSorted()).toEqual([1, 2])

      const reopened = await connectLocalStore({
        directory,
        onMutation: (mutation) => revisions.push(mutation.revision),
      })
      expect(reopened.sourceID).toBe(first.sourceID)
      await reopened.chats.updateOne({ _id: "chat" }, { $set: { status: "ready" } })
      expect(revisions.at(-1)).toBe(3)
      await reopened.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // After a restart the next contestant must not get a number an earlier turn's history shows.
  test("keeps the contestant port cursor across reopen", async () => {
    const directory = await temporaryDirectory()
    try {
      const first = await connectLocalStore({ directory })
      expect(await first.portCursor().read()).toBeUndefined()
      await first.portCursor().write(21_000)
      await first.portCursor().write(21_003)
      await first.close()

      const reopened = await connectLocalStore({ directory })
      expect(await reopened.portCursor().read()).toBe(21_003)
      await reopened.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("delivers only committed mutations and keeps rolled-back multiupdates invisible", async () => {
    const directory = await temporaryDirectory()
    const mutations: number[] = []
    const observations: Promise<void>[] = []
    try {
      const observer = await connectLocalStore({ directory })
      const writer = await connectLocalStore({
        directory,
        onMutation: (mutation) => {
          mutations.push(mutation.revision)
          observations.push(
            observer.db
              .collection<ArenaRecord>(mutation.collection)
              .findOne({ _id: mutation.id })
              .then((document) => expect(document).toEqual(mutation.document)),
          )
        },
      })
      await writer.chats.insertOne(chat("chat"))
      await writer.generations.insertOne(generation("generation-a", 0))
      await writer.generations.insertOne(generation("generation-b", 1))
      await Promise.all(observations)
      expect(mutations).toEqual([1, 2, 3])

      await expect(
        writer.generations.updateMany({ runID: "run" }, { $set: { providerGenerationID: "same-provider" } }),
      ).rejects.toThrow()
      expect(mutations).toEqual([1, 2, 3])
      expect(await writer.generations.find({ runID: "run" }).toArray()).toEqual([
        generation("generation-a", 0),
        generation("generation-b", 1),
      ])
      await Promise.all([writer.close(), observer.close()])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // Every insert writes to each index that holds the record.
  test("a new store indexes a record only by the fields it has", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      expect(generalIndexes(store.database)).toEqual(newIndexes)
      const records = store.db.collection<ArenaRecord>("records")
      for (const [name, field] of generalFields) {
        await records.insertOne({ _id: `${field}-set`, [field]: "value" })
        await records.insertOne({ _id: `${field}-null`, [field]: null })
        const where = compileFilter({ [field]: "value" }).sql
        // Finalized as in the store's `rows`, so the directory can be removed on Windows.
        const plan = store.database.prepare<{ detail: string }, [string, string]>(
          `EXPLAIN QUERY PLAN SELECT document FROM arena_documents WHERE collection = ? AND ${where}`,
        )
        const steps = plan.all("records", "value")
        plan.finalize()
        expect(steps.map((step) => step.detail).join()).toContain(`arena_documents_${name} `)
        expect(await records.find({ [field]: "value" }).toArray()).toEqual([{ _id: `${field}-set`, [field]: "value" }])
      }
      // 18 records, one with a run. The others are in no index for it and are still found, updated and deleted.
      expect(await records.find({ runID: null }).toArray()).toHaveLength(17)
      expect(await records.find({ runID: { $exists: false } }).toArray()).toHaveLength(16)
      expect((await records.updateMany({ runID: null }, { $set: { runID: "later" } })).modifiedCount).toBe(17)
      expect(await records.find({ runID: "later" }).toArray()).toHaveLength(17)
      expect((await records.deleteMany({ status: null })).deletedCount).toBe(17)
      expect(await records.find({}).toArray()).toEqual([{ _id: "status-set", status: "value", runID: "later" }])
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // Newer chats have lower ids, and startup recovery takes the last chat of a repository, its newest
  // within one account. These records have no `userId`, so they are one group.
  test("a whole collection is read oldest first within one account, on a new and an existing store", async () => {
    for (const indexes of [undefined, olderIndexes]) {
      const directory = await temporaryDirectory()
      try {
        if (indexes) storeWithIndexes(directory, indexes)
        const store = await connectLocalStore({ directory })
        const records = store.db.collection<ArenaRecord>("records")
        for (const id of ["c", "b", "a"]) await records.insertOne({ _id: id })
        await records.updateOne({ _id: "c" }, { $set: { status: "saved again" } })
        expect((await records.find({}).toArray()).map((record) => record._id)).toEqual(["c", "b", "a"])
        await store.close()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })

  test("a store keeps the indexes it has and gets the missing ones, opened twice at once and again", async () => {
    const some = (indexes: Record<string, string>, names: string[]) =>
      Object.fromEntries(names.map((name) => [name, indexes[name]!]))
    for (const [before, after] of [
      [undefined, newIndexes],
      [olderIndexes, olderIndexes],
      // Quit while the store was made, by this version and by an older one.
      [some(newIndexes, ["chat", "turn"]), newIndexes],
      [{}, newIndexes],
      [
        some(olderIndexes, ["collection", "chat", "turn"]),
        { ...newIndexes, ...some(olderIndexes, ["collection", "chat", "turn"]) },
      ],
    ] as const) {
      const directory = await temporaryDirectory()
      try {
        if (before) storeWithIndexes(directory, before)
        const [left, right] = await Promise.all([connectLocalStore({ directory }), connectLocalStore({ directory })])
        expect(generalIndexes(left.database)).toEqual(after)
        const version = () =>
          left.database.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version
        const opened = version()
        const third = await connectLocalStore({ directory })
        expect(version()).toBe(opened)
        expect(await third.runs.find({ turnID: "turn" }, { projection: { _id: 1 } }).toArray()).toEqual(
          before ? [{ _id: "run" }] : [],
        )
        await Promise.all([left.close(), right.close(), third.close()])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })

  test("enforces initialized partial uniqueness for provider generation IDs", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      await store.generations.insertOne(generation("generation-a", 0, "provider-generation"))
      await expect(store.generations.insertOne(generation("generation-b", 1, "provider-generation"))).rejects.toThrow()
      await store.generations.insertOne(generation("generation-c", 2))
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("persists pushed run outcomes with dates", async () => {
    const directory = await temporaryDirectory()
    try {
      type OutcomeRecord = { readonly _id: string; readonly outcomes: ReadonlyArray<Readonly<Record<string, unknown>>> }
      const store = await connectLocalStore({ directory })
      const runs = store.db.collection<OutcomeRecord>("runs")
      await runs.insertOne({ _id: "run", outcomes: [] })
      await runs.updateOne({ _id: "run" }, { $push: { outcomes: { kind: "permission", at: now } } })
      expect(await runs.findOne({ _id: "run" })).toEqual({
        _id: "run",
        outcomes: [{ kind: "permission", at: now }],
      })
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("saves a skipped comparison only while its turn is still skipped", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      const turns = store.db.collection<ArenaRecord>("turns")
      await turns.insertOne({ _id: "turn-skipped", chatID: "chat", comparisonState: "skipped" })
      // A retry claimed this one while its title request was out, which resets its comparison.
      await turns.insertOne({ _id: "turn-claimed", chatID: "chat", comparisonState: "pending" })
      const record = (turnID: string) =>
        ({
          _id: `comparison|${turnID}`,
          turnID,
          state: "complete",
          skipReason: "failed_side",
          title: "Login form fix",
          createdAt: now,
          updatedAt: now,
        }) as unknown as ComparisonDocument

      expect(await store.saveSkippedComparison(record("turn-skipped"))).toMatchObject({ title: "Login form fix" })
      expect(await store.turn("turn-skipped")).toMatchObject({
        comparisonState: "skipped",
        comparisonID: "comparison|turn-skipped",
      })

      expect(await store.saveSkippedComparison(record("turn-claimed"))).toBeUndefined()
      expect(await store.comparisons.findOne({ turnID: "turn-claimed" })).toBeNull()
      expect((await store.turn("turn-claimed"))?.comparisonID).toBeUndefined()
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("lets one of two summary retries claim a failed comparison, with its record running too", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      await store.db.collection<ArenaRecord>("turns").insertOne({
        _id: "turn-retry",
        chatID: "chat",
        comparisonState: "failed",
        comparisonID: "comparison|turn-retry",
      })
      await store.db.collection<ArenaRecord>("comparisons").insertOne({
        _id: "comparison|turn-retry",
        turnID: "turn-retry",
        state: "failed",
        error: "Utility request failed with status 429",
        createdAt: now,
        updatedAt: now,
      })

      const [first, second] = await Promise.all([
        store.claimComparisonRetry("turn-retry"),
        store.claimComparisonRetry("turn-retry"),
      ])
      expect([first.claimed, second.claimed].filter(Boolean)).toHaveLength(1)
      expect((await store.turn("turn-retry"))?.comparisonState).toBe("running")
      expect(await store.comparisons.findOne({ _id: "comparison|turn-retry" })).toMatchObject({
        state: "running",
        error: "Utility request failed with status 429",
      })

      await store.releaseComparisonRetry("turn-retry", "comparison|turn-retry")
      expect((await store.turn("turn-retry"))?.comparisonState).toBe("failed")
      expect((await store.comparisons.findOne({ _id: "comparison|turn-retry" }))?.state).toBe("failed")
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("keeps the time of each request a reply or retry starts over", async () => {
    const directory = await temporaryDirectory()
    try {
      type TimedRun = Pick<RunDocument, "_id" | "turnID" | "runState" | "durationMs" | "startedAt" | "completedAt">
      const store = await connectLocalStore({ directory })
      const runs = store.db.collection<TimedRun>("runs")
      const at = (ms: number) => new Date(now.getTime() + ms)
      await runs.insertOne({
        _id: "run",
        turnID: "turn",
        runState: "complete",
        durationMs: 3_000,
        startedAt: now,
        completedAt: at(3_000),
      })
      // A follow-up sent a minute after the run finished. The wait is not time worked.
      const followUp = await store.resetRunForReply("run", at(60_000))
      expect(followUp.priorDurationMs).toBe(3_000)
      expect(followUp.completedAt).toBeUndefined()
      // The follow-up fails after two seconds, and the retry keeps that time too.
      await runs.updateOne({ _id: "run" }, { $set: { runState: "error", completedAt: at(62_000) } })
      const retry = await store.resetRunForReply("run", at(70_000))
      expect(retry.priorDurationMs).toBe(5_000)
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a retry clears both errors of a run whose save failed too", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      const runs =
        store.db.collection<Pick<RunDocument, "_id" | "turnID" | "runState" | "error" | "errorBeforeSave">>("runs")
      await runs.insertOne({ _id: "run", turnID: "turn", runState: "error", error: "save", errorBeforeSave: "model" })
      const reset = await store.resetRunForReply("run", now)
      expect(reset.error).toBeUndefined()
      expect(reset.errorBeforeSave).toBeUndefined()
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a reply clears the run a follow-up allowance cut off", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      const runs = store.db.collection<Pick<RunDocument, "_id" | "turnID" | "runState" | "spendingEnded">>("runs")
      await runs.insertOne({ _id: "run", turnID: "turn", runState: "complete", spendingEnded: true })
      const reset = await store.resetRunForReply("run", now)
      expect(reset.spendingEnded).toBeUndefined()
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("keeps both follow-up refusals when they are recorded at once", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      type LimitedTurn = Pick<TurnDocument, "_id" | "chatID" | "spendingLimit" | "followUpTargetLimit">
      const turns = store.db.collection<LimitedTurn>("turns")
      await turns.insertOne({ _id: "turn", chatID: "chat" })
      await Promise.all([
        store.recordBattleLimit("turn", "battle_follow_up_limit", "one"),
        store.recordBattleLimit("turn", "battle_follow_up_both_limit", "both"),
      ])
      expect((await turns.findOne({ _id: "turn" }))?.spendingLimit).toBe("battle_follow_up_limit")
      await turns.insertOne({ _id: "partial", chatID: "chat" })
      await store.recordBattleLimit("partial", "battle_follow_up_both_limit", "both")
      const partial = await turns.findOne({ _id: "partial" })
      expect(partial?.spendingLimit).toBeUndefined()
      expect(partial?.followUpTargetLimit).toBe("both")
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("keeps the first result's time when the other side and a stopped loser finalize later", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      await store.db.collection<ArenaRecord>("turns").insertOne({ _id: "turn", chatID: "chat", state: "running" })
      const first = new Date(now.getTime() + 60_000)
      await store.markRunFinalized({ turnID: "turn", side: "a", selectable: true, at: first })
      await store.markRunFinalized({
        turnID: "turn",
        side: "b",
        selectable: false,
        at: new Date(first.getTime() + 5000),
      })
      expect(await store.turn("turn")).toMatchObject({ finalizedSides: ["a", "b"], firstResultAt: first })
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("renames persisted fields during store initialization", async () => {
    const directory = await temporaryDirectory()
    try {
      type LegacyRun = { readonly _id: string; readonly terminal?: string; readonly runState?: string }
      const store = await connectLocalStore({ directory })
      const runs = store.db.collection<LegacyRun>("runs")
      await runs.insertOne({ _id: "run", terminal: "complete" })
      await runs.updateMany({ terminal: { $exists: true } }, { $rename: { terminal: "runState" } })
      expect(await runs.findOne({ _id: "run" })).toEqual({ _id: "run", runState: "complete" })
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("scrubs legacy telemetry for unresolved battles on startup", async () => {
    const directory = await temporaryDirectory()
    try {
      let store = await connectLocalStore({ directory })
      const turns = store.db.collection<ArenaRecord>("turns")
      const runs = store.db.collection<ArenaRecord>("runs")
      const generations = store.db.collection<ArenaRecord>("generations")
      const metrics = store.db.collection<ArenaRecord>("battleMetrics")
      await turns.insertOne({ _id: "turn-unresolved", state: "awaiting_vote" })
      await runs.insertOne({
        _id: "run-unresolved",
        turnID: "turn-unresolved",
        usage: { promptTokens: 100, completionTokens: 20, reasoningTokens: 10 },
      })
      await generations.insertOne({
        _id: "generation-unresolved",
        runID: "run-unresolved",
        usage: { promptTokens: 100, completionTokens: 20, reasoningTokens: 10 },
        finishReason: "end_turn",
        providerGenerationID: "provider-generation",
        requestArtifactID: "generation-unresolved|request",
        responseArtifactID: "generation-unresolved|response",
        payloadHashes: { request: "request", response: "response" },
        routing: { headers: { "x-openrouter-provider": "hidden", "content-type": "application/json" } },
      })
      await metrics.insertOne({ _id: "turn-unresolved", promptTokens: 100 })
      const response = Buffer.from(
        '{"native_finish_reason":"end_turn","usage":{"prompt_tokens":100},"format":"anthropic-claude-v1"}',
      )
      const request = Buffer.from('{"reasoning_details":[{"format":"xai-responses-v1"}]}')
      await store.storeArtifact({
        _id: "generation-unresolved|request",
        runID: "run-unresolved",
        kind: "generation_request",
        mimeType: "application/json",
        encoding: "utf8",
        compression: "none",
        data: request,
        createdAt: now,
      })
      await store.storeArtifact({
        _id: "generation-unresolved|response",
        runID: "run-unresolved",
        kind: "generation_response",
        mimeType: "application/json",
        encoding: "utf8",
        compression: "none",
        data: response,
        createdAt: now,
      })
      const artifactPath = path.join(
        directory,
        "artifacts",
        "sha256",
        createHash("sha256").update(response).digest("hex"),
      )
      const requestArtifactPath = path.join(
        directory,
        "artifacts",
        "sha256",
        createHash("sha256").update(request).digest("hex"),
      )
      await store.close()

      const database = new Database(path.join(directory, "arena.sqlite"))
      database.query("DELETE FROM arena_metadata WHERE key = 'privacy.blinded-generation-telemetry'").run()
      database.close()

      store = await connectLocalStore({ directory })
      const scrubbedRun = await store.db.collection<ArenaRecord>("runs").findOne({ _id: "run-unresolved" })
      const scrubbedGeneration = await store.db
        .collection<ArenaRecord>("generations")
        .findOne({ _id: "generation-unresolved" })
      expect(scrubbedRun).not.toHaveProperty("usage")
      expect(scrubbedGeneration).not.toHaveProperty("usage")
      expect(scrubbedGeneration).not.toHaveProperty("finishReason")
      expect(scrubbedGeneration).not.toHaveProperty("providerGenerationID")
      expect(scrubbedGeneration).not.toHaveProperty("requestArtifactID")
      expect(scrubbedGeneration).not.toHaveProperty("responseArtifactID")
      expect(scrubbedGeneration).not.toHaveProperty("payloadHashes")
      expect(scrubbedGeneration?.routing).toEqual({ headers: { "content-type": "application/json" } })
      expect(await store.artifacts.findOne({ _id: "generation-unresolved|request" })).toBeNull()
      expect(await store.artifacts.findOne({ _id: "generation-unresolved|response" })).toBeNull()
      expect(await store.db.collection<ArenaRecord>("battleMetrics").findOne({ _id: "turn-unresolved" })).toBeNull()
      await expect(access(artifactPath)).rejects.toThrow()
      await expect(access(requestArtifactPath)).rejects.toThrow()
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // chmod cannot make a Windows directory refuse deletes.
  test.skipIf(process.platform === "win32")(
    "opens while a scrubbed telemetry file cannot be deleted, and deletes it at a later start",
    async () => {
      const directory = await temporaryDirectory()
      const root = path.join(directory, "artifacts", "sha256")
      try {
        const store = await connectLocalStore({ directory })
        await store.db.collection<ArenaRecord>("turns").insertOne({ _id: "turn", state: "awaiting_vote" })
        await store.db.collection<ArenaRecord>("runs").insertOne({ _id: "run", turnID: "turn" })
        await store.db
          .collection<ArenaRecord>("generations")
          .insertOne({ _id: "generation", runID: "run", responseArtifactID: "generation|response" })
        const response = Buffer.from('{"format":"anthropic-claude-v1"}')
        await store.storeArtifact({
          _id: "generation|response",
          runID: "run",
          kind: "generation_response",
          mimeType: "application/json",
          encoding: "utf8",
          compression: "none",
          data: response,
          createdAt: now,
        })
        await store.close()
        const database = new Database(path.join(directory, "arena.sqlite"))
        database.query("DELETE FROM arena_metadata WHERE key = 'privacy.blinded-generation-telemetry'").run()
        database.close()
        const file = createHash("sha256").update(response).digest("hex")
        // A directory nobody may write to refuses the delete, as a locked file does.
        await chmod(root, 0o555)

        const reopened = await connectLocalStore({ directory })
        expect(await reopened.artifacts.findOne({ _id: "generation|response" })).toBeNull()
        await reopened.close()
        expect(await readdir(root)).toEqual([file])

        await chmod(root, 0o755)
        await (await connectLocalStore({ directory })).close()
        expect(await readdir(root)).toEqual([])
      } finally {
        await chmod(root, 0o755).catch(() => undefined)
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  test("does not hydrate artifact bytes for metadata projections", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      const data = Buffer.from("arena artifact")
      await store.storeArtifact({
        _id: "artifact",
        runID: "run",
        kind: "other",
        mimeType: "text/plain",
        encoding: "binary",
        compression: "none",
        data,
        createdAt: now,
      })
      const hash = createHash("sha256").update(data).digest("hex")
      await unlink(path.join(directory, "artifacts", "sha256", hash))
      expect(await store.artifacts.findOne({ _id: "artifact" }, { projection: { _id: 1, storedSize: 1 } })).toEqual({
        _id: "artifact",
        storedSize: data.byteLength,
      })
      const database = new Database(path.join(directory, "arena.sqlite"), { readonly: true })
      const row = database
        .query<
          { document: string },
          [string, string]
        >("SELECT document FROM arena_documents WHERE collection = ? AND id = ?")
        .get("artifacts", "artifact")
      expect(row?.document.includes('"data"')).toBe(false)
      database.close()
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  test.skipIf(process.platform !== "win32")(
    "stores bytes it already holds while another process has that file open",
    async () => {
      const directory = await temporaryDirectory()
      try {
        const store = await connectLocalStore({ directory })
        const artifact = (_id: string) =>
          store.storeArtifact({
            _id,
            runID: "run",
            kind: "other",
            mimeType: "text/plain",
            encoding: "binary",
            compression: "none",
            data: Buffer.from("identical diff"),
            createdAt: now,
          })
        await artifact("a")
        const file = path.join(
          directory,
          "artifacts",
          "sha256",
          createHash("sha256").update("identical diff").digest("hex"),
        )
        // Opened without delete sharing, as a virus scan of a new file does; Windows then refuses to
        // rename another file over it. Both sides of a battle that made one change write these bytes.
        const holder = Bun.spawn(
          [
            "powershell",
            "-NoProfile",
            "-Command",
            `$h = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'open'; Start-Sleep -Seconds 30`,
          ],
          { stdout: "pipe" },
        )
        try {
          const reader = holder.stdout.getReader()
          while (!new TextDecoder().decode((await reader.read()).value).includes("open")) {}
          await artifact("b")
          expect((await store.artifacts.findOne({ _id: "b" }))?.data.toString()).toBe("identical diff")
          expect(await readdir(path.dirname(file))).toEqual([path.basename(file)])
        } finally {
          holder.kill()
          await holder.exited
          await store.close()
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )
  test("reclaims artifact files no record names on the next start", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      const artifact = (_id: string, text: string) =>
        store.storeArtifact({
          _id,
          runID: "run",
          kind: "other",
          mimeType: "text/plain",
          encoding: "binary",
          compression: "none",
          data: Buffer.from(text),
          createdAt: now,
        })
      await artifact("kept", "shared bytes")
      await artifact("deleted-shared", "shared bytes")
      await artifact("deleted", "only this record")
      await store.artifacts.deleteMany({ _id: { $in: ["deleted-shared", "deleted"] } })
      await store.close()

      const root = path.join(directory, "artifacts", "sha256")
      const hash = (text: string) => createHash("sha256").update(text).digest("hex")
      const fresh = path.join(root, "fresh-orphan")
      await writeFile(fresh, "written by another handle a moment ago")
      const hourAgo = new Date(Date.now() - 60 * 60_000)
      for (const name of [hash("shared bytes"), hash("only this record")]) {
        await utimes(path.join(root, name), hourAgo, hourAgo)
      }

      const reopened = await connectLocalStore({ directory })
      expect((await readdir(root)).sort()).toEqual([hash("shared bytes"), "fresh-orphan"].sort())
      expect((await reopened.artifacts.findOne({ _id: "kept" }))?.data.toString()).toBe("shared bytes")
      await reopened.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("keeps a long run's transcript whole after its other artifacts used the run budget", async () => {
    const directory = await temporaryDirectory()
    try {
      const store = await connectLocalStore({ directory })
      await store.storeArtifact({
        _id: "requests",
        runID: "run",
        kind: "generation_request",
        mimeType: "application/json",
        encoding: "binary",
        compression: "none",
        data: Buffer.alloc(MAX_RUN_ARTIFACT_BYTES - 10),
        createdAt: now,
      })
      const transcript = [{ sessionID: "root", messages: [{ text: "x".repeat(10_000) }] }]
      const encoded = ArenaTranscriptArtifact.encode(transcript)
      const stored = await store.storeArtifact({
        _id: "run|transcript",
        runID: "run",
        kind: "transcript",
        mimeType: "application/json",
        encoding: "json",
        compression: encoded.compression,
        data: encoded.data,
        createdAt: now,
      })
      expect(stored.truncated).toBe(false)
      expect(ArenaTranscriptArtifact.decode((await store.artifacts.findOne({ _id: "run|transcript" }))!)).toEqual(
        transcript,
      )
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("reads a run's stored bytes once, counts each write, and reads again after a deletion", async () => {
    const directory = await temporaryDirectory()
    const store = await connectLocalStore({ directory })
    try {
      const artifact = (_id: string, bytes: number) =>
        store.storeArtifact({
          _id,
          runID: "run",
          kind: "other",
          mimeType: "application/json",
          encoding: "binary",
          compression: "none",
          data: Buffer.alloc(bytes, _id),
          createdAt: now,
        })
      const find = store.artifacts.find.bind(store.artifacts)
      let reads = 0
      store.artifacts.find = (filter, options) => {
        if (filter?.runID === "run") reads++
        return find(filter, options)
      }
      // Ten artifacts at the per-artifact limit fill the run budget, less ten bytes.
      for (const index of Array.from({ length: 9 }, (_, index) => index))
        await artifact(`part-${index}`, MAX_ARTIFACT_BYTES)
      await artifact("last", MAX_ARTIFACT_BYTES - 10)
      expect((await artifact("over", 20)).storedSize).toBe(10)
      expect((await artifact("full", 20)).storedSize).toBe(0)
      expect(reads).toBe(1)
      await store.artifacts.deleteOne({ _id: "part-0" })
      expect((await artifact("freed", 20)).storedSize).toBe(20)
      expect(reads).toBe(2)
    } finally {
      await store.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("looks for unshared artifact files only after records were deleted", async () => {
    const directory = await temporaryDirectory()
    try {
      const root = path.join(directory, "artifacts", "sha256")
      const store = await connectLocalStore({ directory })
      await store.close()
      // A file no record names, but no record was deleted since the last pass: it stays.
      const stray = path.join(root, "stray")
      await mkdir(root, { recursive: true })
      await writeFile(stray, "left by something else")
      const hourAgo = new Date(Date.now() - 60 * 60_000)
      await utimes(stray, hourAgo, hourAgo)
      await (await connectLocalStore({ directory })).close()
      expect(await readdir(root)).toEqual(["stray"])

      // Deleting a record asks the next start to look again.
      const writer = await connectLocalStore({ directory })
      await writer.storeArtifact({
        _id: "gone",
        runID: "run",
        kind: "other",
        mimeType: "text/plain",
        encoding: "binary",
        compression: "none",
        data: Buffer.from("gone"),
        createdAt: now,
      })
      await writer.artifacts.deleteOne({ _id: "gone" })
      await writer.close()
      const gone = path.join(root, createHash("sha256").update("gone").digest("hex"))
      await utimes(gone, hourAgo, hourAgo)
      await (await connectLocalStore({ directory })).close()
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // chmod cannot make a Windows directory refuse deletes.
  test.skipIf(process.platform === "win32")(
    "opens with an artifact file it cannot delete, and deletes it at a later start",
    async () => {
      const directory = await temporaryDirectory()
      const root = path.join(directory, "artifacts", "sha256")
      try {
        const writer = await connectLocalStore({ directory })
        await writer.storeArtifact({
          _id: "gone",
          runID: "run",
          kind: "other",
          mimeType: "text/plain",
          encoding: "binary",
          compression: "none",
          data: Buffer.from("locked"),
          createdAt: now,
        })
        await writer.artifacts.deleteOne({ _id: "gone" })
        await writer.close()
        const locked = createHash("sha256").update("locked").digest("hex")
        const hourAgo = new Date(Date.now() - 60 * 60_000)
        await utimes(path.join(root, locked), hourAgo, hourAgo)
        // A directory nobody may write to refuses the delete, as a locked file does.
        await chmod(root, 0o555)

        await (await connectLocalStore({ directory })).close()
        expect(await readdir(root)).toEqual([locked])

        await chmod(root, 0o755)
        await (await connectLocalStore({ directory })).close()
        expect(await readdir(root)).toEqual([])
      } finally {
        await chmod(root, 0o755).catch(() => undefined)
        await rm(directory, { recursive: true, force: true })
      }
    },
  )
})
