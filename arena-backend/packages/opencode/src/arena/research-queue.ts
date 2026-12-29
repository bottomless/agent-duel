import type { Database } from "bun:sqlite"
import { z } from "zod"
import { encode, decode } from "./local-value"
import { battleOwnerSql, researchPartition } from "./battle-keys"
import {
  projectResearchRecords,
  researchWireRecords,
  type ResearchMutation,
} from "@agent-duel/arena-service/research-protocol"

const mutationSchema = z.object({
  collection: z.string(),
  id: z.string(),
  revision: z.number(),
  document: z.record(z.string(), z.unknown()).nullable(),
})

export interface QueuedResearchRecord {
  sequence: number
  json: string
  bytes: number
}
export interface ResearchRetryState {
  failures: number
  nextAttempt: number
}
export interface RejectedResearchRecord {
  sequence: number
  id: string
  json: string
  reason: string
}
interface PendingMutation {
  sequence: number
  json: string
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined)

/**
 * The research queue of one partition. A queue made with `battle` sees only that battle's records:
 * it lets a battle key send them after the account signs out, and leaves the rest to the owner.
 */
export class ResearchQueue {
  constructor(
    private readonly database: Database,
    private readonly partition: string,
    private readonly battle?: string,
    private readonly active?: { accountID: string; destination: string },
  ) {
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      json TEXT NOT NULL, bytes INTEGER NOT NULL,
      UNIQUE(partition, collection, record_id, revision))`)
    database.run("CREATE INDEX IF NOT EXISTS arena_research_pending ON arena_research_queue(partition, sequence)")
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_retry (
      partition TEXT PRIMARY KEY, failures INTEGER NOT NULL, next_attempt INTEGER NOT NULL)`)
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_recovery (
      partition TEXT PRIMARY KEY, next_attempt INTEGER NOT NULL)`)
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_rejected (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      json TEXT NOT NULL, bytes INTEGER NOT NULL, reason TEXT NOT NULL)`)
    database.run(
      "CREATE INDEX IF NOT EXISTS arena_research_rejected_record ON arena_research_rejected(partition, collection, record_id, revision)",
    )
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_mutations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL,
      json TEXT NOT NULL)`)
    database.run(
      "CREATE INDEX IF NOT EXISTS arena_research_mutations_pending ON arena_research_mutations(partition, sequence)",
    )
    // The battle a record belongs to, or NULL when only the owner's session can send it.
    const columns = database.query<{ name: string }, []>("PRAGMA table_info(arena_research_queue)").all()
    if (!columns.some((column) => column.name === "turn_id")) {
      database.transaction(() => {
        database.run("ALTER TABLE arena_research_queue ADD COLUMN turn_id TEXT")
        this.labelLegacyRecords()
      })()
    }
    database.run("CREATE INDEX IF NOT EXISTS arena_research_battle ON arena_research_queue(partition, turn_id, sequence)")
  }

  /** Only tag rows from before turn_id existed. A later NULL may be a deliberate release to the owner. */
  private labelLegacyRecords() {
    const rows = this.database.query<{
      sequence: number; collection: string; id: string; turnID: string | null; runID: string | null; manifest: number
    }, []>(`SELECT sequence, collection, record_id AS id,
        json_extract(json, '$.document.turnID') AS turnID, json_extract(json, '$.document.runID') AS runID,
        json_type(json, '$.document.$researchChunks') IS NOT NULL AS manifest
      FROM arena_research_queue WHERE collection <> 'chunks'
        AND json_type(json, '$.document') = 'object' ORDER BY sequence`).all()
    // Images are keyed by content hash on the wire. Only use an unambiguous local match.
    const images = new Map<string, string>()
    if (rows.some(row => row.collection === "images")) {
      const matches = this.database.query<{ hash: string; turnID: string }, []>(`
        SELECT json_extract(document, '$.contentHash') AS hash, json_extract(document, '$.turnID') AS turnID
        FROM arena_documents WHERE collection = 'artifacts' AND json_extract(document, '$.kind') = 'image'
        GROUP BY hash HAVING COUNT(DISTINCT json_extract(document, '$.turnID')) = 1`).all()
      for (const match of matches) images.set(match.hash, match.turnID)
    }
    const label = this.database.query("UPDATE arena_research_queue SET turn_id = ? WHERE sequence = ?")
    const chunks = this.database.query(`UPDATE arena_research_queue SET turn_id = ?1
      WHERE partition = (SELECT partition FROM arena_research_queue WHERE sequence = ?2)
        AND collection = 'chunks' AND turn_id IS NULL AND record_id IN (
          SELECT ids.value FROM arena_research_queue q, json_each(q.json, '$.document.$researchChunks.ids') ids
          WHERE q.sequence = ?2)`)
    for (const { sequence, collection, id, turnID, runID, manifest } of rows) {
      const battle = collection === "images"
        ? images.get(id)
        : this.battleOf({ collection, id, document: { turnID, runID } })
          ?? (manifest ? this.storedBattleOf(collection, id) : undefined)
      if (!battle) continue
      label.run(battle, sequence)
      if (manifest) chunks.run(battle, sequence)
    }
  }

  private get retryKey() {
    return this.battle === undefined ? this.partition : `${this.partition}\u0000${this.battle}`
  }

  private get battleFilter() {
    return this.battle === undefined ? "" : " AND turn_id = ?"
  }

  private scoped(...values: (string | number)[]) {
    return this.battle === undefined ? values : [...values, this.battle]
  }

  /**
   * The battle a mutation's records belong to. A deletion and a record that names no battle stay
   * with the owner. A chat goes with its newest round, whose key also covers the chat.
   */
  private battleOf(mutation: Omit<ResearchMutation, "revision">): string | undefined {
    const document = mutation.document
    if (!document) return undefined
    const runTurn = (runID: string | undefined) =>
      runID
        ? text(
            this.database
              .query<{ turnID: unknown }, [string]>(
                "SELECT json_extract(document, '$.turnID') AS turnID FROM arena_documents WHERE collection = 'runs' AND id = ?",
              )
              .get(runID)?.turnID,
          )
        : undefined
    switch (mutation.collection) {
      case "turns":
        return mutation.id
      case "chats":
        return text(
          this.database
            .query<{ id: string }, [string]>(
              `SELECT id FROM arena_documents WHERE collection = 'turns' AND json_extract(document, '$."chatID"') = ?
              ORDER BY json_extract(document, '$.turnIndex') DESC LIMIT 1`,
            )
            .get(mutation.id)?.id,
        )
      case "runs":
      case "comparisons":
      case "battleMetrics":
      case "reviewEvents":
      case "events":
        return text(document.turnID)
      case "artifacts":
        return text(document.turnID) ?? runTurn(text(document.runID))
      case "generations":
      case "sessionArchives":
        return runTurn(text(document.runID))
      default:
        return undefined
    }
  }

  /** Deletions and chunk manifests lack routing fields. Prefer the local row, then a composite ID. */
  private storedBattleOf(collection: string, id: string): string | undefined {
    const document = this.database.query<{ turnID: string | null; runID: string | null }, [string, string]>(
      `SELECT json_extract(document, '$.turnID') AS turnID, json_extract(document, '$.runID') AS runID
      FROM arena_documents WHERE collection = ? AND id = ?`,
    ).get(collection, id)
    if (document) {
      const battle = this.battleOf({ collection, id, document })
      if (battle) return battle
    }
    const turn = (turnID: string) =>
      this.database.query("SELECT 1 FROM arena_documents WHERE collection = 'turns' AND id = ?").get(turnID) ? turnID : undefined
    const runTurn = (runID: string) =>
      text(
        this.database
          .query<{ turnID: unknown }, [string]>(
            "SELECT json_extract(document, '$.turnID') AS turnID FROM arena_documents WHERE collection = 'runs' AND id = ?",
          )
          .get(runID)?.turnID,
      )
    const separator = id.lastIndexOf("|")
    if (separator <= 0) return undefined
    const prefix = id.slice(0, separator)
    return turn(prefix) ?? runTurn(prefix)
  }

  /** Projects every waiting mutation, so their records show which battle they belong to. */
  prepareAll() {
    this.prepare(Number.MAX_SAFE_INTEGER)
  }

  /** The battles with records waiting in this partition. */
  battles(): string[] {
    return this.database
      .query<{ turnID: string }, [string]>(
        "SELECT DISTINCT turn_id AS turnID FROM arena_research_queue WHERE partition = ? AND turn_id IS NOT NULL",
      )
      .all(this.partition)
      .map((row) => row.turnID)
  }

  /** Leaves these records to the owner's session: no battle key sends them again. */
  release(records: readonly QueuedResearchRecord[]) {
    const query = this.database.query("UPDATE arena_research_queue SET turn_id = NULL WHERE partition = ? AND sequence = ?")
    this.database.transaction(() => {
      for (const record of records) query.run(this.partition, record.sequence)
    })()
  }

  enqueue(mutation: ResearchMutation) {
    // The local transaction records the mutation without invoking research validation or
    // chunk conversion. Those may fail independently of a valid canonical write.
    this.database
      .query("INSERT INTO arena_research_mutations (partition, json) VALUES (?, ?)")
      .run(this.ownerPartition(mutation) ?? this.partition, JSON.stringify(encode(mutation)))
  }

  /**
   * Uploads belong to the battle. A write to a battle another account owns goes to that account's
   * queue, where the battle's key sends it, never under the signed-in account. The owner's partition
   * comes from its key or jobs, or from the hosted destination before either exists.
   */
  private ownerPartition(mutation: ResearchMutation): string | undefined {
    try {
      const battle = mutation.document
        ? this.battleOf(mutation)
        : this.storedBattleOf(mutation.collection, mutation.id)
      if (!battle) return undefined
      const owner = text(
        this.database
          .query<{ accountID: unknown }, [string]>(
            `SELECT ${battleOwnerSql} AS accountID
            FROM arena_documents t LEFT JOIN arena_documents c
              ON c.collection = 'chats' AND c.id = json_extract(t.document, '$.chatID')
            WHERE t.collection = 'turns' AND t.id = ?`,
          )
          .get(battle)?.accountID,
      )
      if (!owner) return undefined
      const find = (table: string) => {
        try {
          return this.database
            .query<{ partition: string }, [string, string]>(
              `SELECT partition FROM ${table} WHERE turn_id = ? AND account_id = ? LIMIT 1`,
            )
            .get(battle, owner)?.partition
        } catch {
          // The table does not exist yet: nothing has a key or a job.
          return undefined
        }
      }
      const known = find("arena_battle_keys") ?? find("arena_snapshot_jobs")
      if (known) return known
      if (this.active && this.partition === researchPartition(this.active.destination, this.active.accountID))
        return researchPartition(this.active.destination, owner)
    } catch {
      return undefined
    }
  }

  private prepare(limit: number) {
    const pending = this.database
      .query<PendingMutation, [string, number]>(
        "SELECT sequence, json FROM arena_research_mutations WHERE partition = ? ORDER BY sequence LIMIT ?",
      )
      .all(this.partition, limit)
    for (const item of pending) {
      const mutation = mutationSchema.parse(decode(JSON.parse(item.json)))
      let records
      try {
        records = projectResearchRecords(mutation).flatMap(researchWireRecords)
      } catch {
        this.database.transaction(() => {
          this.database
            .query(`INSERT INTO arena_research_rejected
            (partition, collection, record_id, revision, json, bytes, reason) VALUES (?, ?, ?, ?, ?, ?, 'projection_failed')`)
            .run(
              this.partition,
              mutation.collection,
              mutation.id,
              mutation.revision,
              item.json,
              Buffer.byteLength(item.json),
            )
          this.database
            .query("DELETE FROM arena_research_mutations WHERE partition = ? AND sequence = ?")
            .run(this.partition, item.sequence)
        })()
        continue
      }
      let battle: string | undefined
      try {
        battle = this.battleOf(mutation)
      } catch {
        // Without its battle a record still goes with the owner's session.
      }
      this.database.transaction(() => {
        for (const record of records) {
          const json = JSON.stringify(record)
          this.database
            .query(`INSERT OR IGNORE INTO arena_research_queue
          (partition, collection, record_id, revision, json, bytes, turn_id)
          SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (
            SELECT 1 FROM arena_research_rejected
            WHERE partition = ?1 AND collection = ?2 AND record_id = ?3 AND revision = ?4)`)
            .run(this.partition, record.collection, record.id, record.revision, json, Buffer.byteLength(json), battle ?? null)
        }
        if (records.some((record) => record.document && "$researchChunks" in record.document))
          this.quarantineDependentManifests()
        this.database
          .query("DELETE FROM arena_research_mutations WHERE partition = ? AND sequence = ?")
          .run(this.partition, item.sequence)
      })()
    }
  }

  peek(limit: number, maxBytes = Number.MAX_SAFE_INTEGER): QueuedResearchRecord[] {
    this.prepare(limit)
    const records: QueuedResearchRecord[] = []
    let sequence = 0
    let bytes = 0
    const next = this.database.query<QueuedResearchRecord, (string | number)[]>(
      `SELECT sequence, json, bytes FROM arena_research_queue WHERE partition = ? AND sequence > ?${this.battleFilter} ORDER BY sequence LIMIT 1`,
    )
    while (records.length < limit) {
      const record = next.get(...this.scoped(this.partition, sequence))
      if (!record || bytes + record.bytes + 1 > maxBytes) break
      records.push(record)
      bytes += record.bytes + 1
      sequence = record.sequence
    }
    return records
  }

  get count() {
    if (this.battle !== undefined)
      return this.database
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM arena_research_queue WHERE partition = ? AND turn_id = ?",
        )
        .get(this.partition, this.battle)!.count
    return this.database
      .query<{ count: number }, [string]>(`SELECT
        (SELECT COUNT(*) FROM arena_research_queue WHERE partition = ?1) +
        (SELECT COUNT(*) FROM arena_research_mutations WHERE partition = ?1) AS count`)
      .get(this.partition)!.count
  }

  get bytes() {
    return this.database
      .query<{ bytes: number }, [string]>(
        `SELECT (SELECT COALESCE(SUM(bytes), 0) FROM arena_research_queue WHERE partition = ?1) +
        (SELECT COALESCE(SUM(LENGTH(CAST(json AS BLOB))), 0) FROM arena_research_mutations WHERE partition = ?1) AS bytes`,
      )
      .get(this.partition)!.bytes
  }

  retry(): ResearchRetryState {
    return (
      this.database
        .query<ResearchRetryState, [string]>(
          "SELECT failures, next_attempt AS nextAttempt FROM arena_research_retry WHERE partition = ?",
        )
        .get(this.retryKey) ?? { failures: 0, nextAttempt: 0 }
    )
  }

  defer(state: ResearchRetryState) {
    this.database
      .query("INSERT OR REPLACE INTO arena_research_retry (partition, failures, next_attempt) VALUES (?, ?, ?)")
      .run(this.retryKey, state.failures, state.nextAttempt)
  }

  pending(records: readonly QueuedResearchRecord[]) {
    const query = this.database.query("SELECT 1 FROM arena_research_queue WHERE partition = ? AND sequence = ?")
    return records.filter((record) => query.get(this.partition, record.sequence))
  }

  reject(records: readonly QueuedResearchRecord[], reason: string) {
    this.database.transaction(() => {
      for (const record of records) {
        this.database
          .query(`INSERT INTO arena_research_rejected
          (partition, collection, record_id, revision, json, bytes, reason)
          SELECT partition, collection, record_id, revision, json, bytes, ?
          FROM arena_research_queue WHERE partition = ? AND sequence = ?`)
          .run(reason, this.partition, record.sequence)
      }
      this.acknowledge(records)
      this.quarantineDependentManifests()
    })()
  }

  private quarantineDependentManifests() {
    // Check both on rejection and when preparing later mutations: new archives can
    // share chunks that are already parked. They must wait for the same recovery pass.
    this.database
      .query(`INSERT INTO arena_research_rejected
        (partition, collection, record_id, revision, json, bytes, reason)
        SELECT q.partition, q.collection, q.record_id, q.revision, q.json, q.bytes, 'rejected_chunk'
        FROM arena_research_queue q WHERE q.partition = ? AND EXISTS (
          SELECT 1 FROM json_each(q.json, '$.document.$researchChunks.ids') ids
          JOIN arena_research_rejected r ON r.record_id = ids.value
          WHERE r.partition = q.partition AND r.collection = 'chunks')`)
      .run(this.partition)
    this.database
      .query(`DELETE FROM arena_research_queue WHERE partition = ? AND EXISTS (
        SELECT 1 FROM arena_research_rejected r WHERE r.partition = arena_research_queue.partition
        AND r.collection = arena_research_queue.collection AND r.record_id = arena_research_queue.record_id
        AND r.revision = arena_research_queue.revision)`)
      .run(this.partition)
  }

  rejected(): RejectedResearchRecord[] {
    return this.database
      .query<RejectedResearchRecord, [string]>(
        "SELECT sequence, record_id AS id, json, reason FROM arena_research_rejected WHERE partition = ? ORDER BY sequence",
      )
      .all(this.partition)
  }

  recoveryAt(now: number, interval: number): number | undefined {
    // Rejected records come back through the owner's queue only.
    if (this.battle !== undefined) return undefined
    if (!this.database.query("SELECT 1 FROM arena_research_rejected WHERE partition = ? LIMIT 1").get(this.partition))
      return undefined
    // Persist the deadline so restarts and new rejected writes cannot reset the cooldown.
    this.database
      .query("INSERT OR IGNORE INTO arena_research_recovery (partition, next_attempt) VALUES (?, ?)")
      .run(this.partition, now + interval)
    return this.database
      .query<{ nextAttempt: number }, [string]>(
        "SELECT next_attempt AS nextAttempt FROM arena_research_recovery WHERE partition = ?",
      )
      .get(this.partition)!.nextAttempt
  }

  retryRejected() {
    if (this.battle !== undefined) return
    this.database.transaction(() => {
      this.database
        .query(`INSERT OR IGNORE INTO arena_research_queue
        (partition, collection, record_id, revision, json, bytes)
        SELECT partition, collection, record_id, revision, json, bytes FROM arena_research_rejected
        WHERE partition = ? AND reason != 'projection_failed'
        ORDER BY CASE collection WHEN 'chunks' THEN 0 ELSE 1 END, sequence`)
        .run(this.partition)
      this.database
        .query(`INSERT INTO arena_research_mutations (partition, json)
        SELECT partition, json FROM arena_research_rejected WHERE partition = ? AND reason = 'projection_failed'
        ORDER BY sequence`)
        .run(this.partition)
      this.database.query("DELETE FROM arena_research_rejected WHERE partition = ?").run(this.partition)
      this.database.query("DELETE FROM arena_research_recovery WHERE partition = ?").run(this.partition)
    })()
  }

  acknowledge(records: readonly QueuedResearchRecord[]) {
    this.database.transaction(() => {
      for (const record of records)
        this.database
          .query("DELETE FROM arena_research_queue WHERE partition = ? AND sequence = ?")
          .run(this.partition, record.sequence)
      this.database.query("DELETE FROM arena_research_retry WHERE partition = ?").run(this.retryKey)
    })()
  }
}
