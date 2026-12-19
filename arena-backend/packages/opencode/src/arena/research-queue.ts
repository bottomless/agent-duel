import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { z } from "zod"
import { encode, decode } from "./local-value"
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

export class WaitForSnapshot {
  constructor(readonly turnID: string) {}
}

type Projection = ResearchMutation | WaitForSnapshot | undefined

export class ResearchQueue {
  constructor(
    private readonly database: Database,
    private readonly partition: string,
    private readonly projectMutation: (mutation: ResearchMutation) => Projection | Promise<Projection> = mutation => mutation,
    /** Artifacts of a linked round admitted before this time stop waiting for its base. */
    private readonly linkWaitCutoff: () => number = () => 0,
  ) {
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL,
      collection TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      json TEXT NOT NULL, bytes INTEGER NOT NULL,
      UNIQUE(partition, collection, record_id, revision))`)
    database.run(`CREATE TABLE IF NOT EXISTS arena_research_donor_receipts (
      partition TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      marker TEXT NOT NULL, confirmed INTEGER NOT NULL, PRIMARY KEY (partition, collection, id))`)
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
    if (!database.query<{ name: string }, []>("PRAGMA table_info(arena_research_mutations)").all().some(column => column.name === "waiting_turn"))
      database.run("ALTER TABLE arena_research_mutations ADD COLUMN waiting_turn TEXT")
    database.run(
      "CREATE INDEX IF NOT EXISTS arena_research_mutations_pending ON arena_research_mutations(partition, sequence)",
    )
  }

  enqueue(mutation: ResearchMutation) {
    // The local transaction records the mutation without invoking research validation or
    // chunk conversion. Those may fail independently of a valid canonical write.
    this.database
      .query("INSERT INTO arena_research_mutations (partition, json) VALUES (?, ?)")
      .run(this.partition, JSON.stringify(encode(mutation)))
  }

  private async prepare(limit: number) {
    const hasJobs = this.database.query("SELECT 1 FROM sqlite_master WHERE name = 'arena_snapshot_jobs'").get()
    const ready = hasJobs ? `AND (waiting_turn IS NULL OR NOT EXISTS (SELECT 1 FROM arena_snapshot_jobs j
      WHERE j.partition = arena_research_mutations.partition AND j.job_id = 'base:' || waiting_turn
      AND j.linked_round = 1 AND j.admitted_at > ?3 AND j.state NOT IN ('done','skipped','expired','failed','cancelled')))` : ""
    const pending = this.database
      .query<PendingMutation, [string, number] | [string, number, number]>(
        `SELECT sequence, json FROM arena_research_mutations WHERE partition = ?1 ${ready} ORDER BY sequence LIMIT ?2`,
      )
      .all(...(hasJobs ? [this.partition, limit, this.linkWaitCutoff()] as const : [this.partition, limit] as const))
    for (const item of pending) {
      const mutation = mutationSchema.parse(decode(JSON.parse(item.json)))
      let records
      let inherited = false
      try {
        const projected = await this.projectMutation(mutation)
        if (projected instanceof WaitForSnapshot) {
          this.database.query("UPDATE arena_research_mutations SET waiting_turn = ? WHERE partition = ? AND sequence = ?")
            .run(projected.turnID, this.partition, item.sequence)
          continue
        }
        inherited = projected === undefined
        records = projected ? projectResearchRecords(projected).flatMap(researchWireRecords) : []
      } catch {
        this.database.transaction(() => {
          if (!this.claim(item)) return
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
        })()
        continue
      }
      this.database.transaction(() => {
        if (!this.claim(item)) return
        this.prepareDonorReceipt(mutation, inherited)
        for (const record of records) {
          const json = JSON.stringify(record)
          this.database
            .query(`INSERT OR IGNORE INTO arena_research_queue
          (partition, collection, record_id, revision, json, bytes)
          SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (
            SELECT 1 FROM arena_research_rejected
            WHERE partition = ?1 AND collection = ?2 AND record_id = ?3 AND revision = ?4)`)
            .run(this.partition, record.collection, record.id, record.revision, json, Buffer.byteLength(json))
        }
        if (records.some((record) => record.document && "$researchChunks" in record.document))
          this.quarantineDependentManifests()
      })()
    }
  }

  /** Only a successful wire acknowledgement makes the matching local winner or artifact a donor. */
  confirmed(partition: string, collection: string, id: string, marker: string) {
    return !!this.database.query(`SELECT 1 FROM arena_research_donor_receipts
      WHERE partition = ? AND collection = ? AND id = ? AND marker = ? AND confirmed = 1`)
      .get(partition, collection, id, marker)
  }

  private prepareDonorReceipt(mutation: ResearchMutation, inherited: boolean) {
    const { collection, id, revision, document } = mutation
    let marker: string | undefined
    if (collection === "turns") {
      const side = document?.appliedSide
      const runs = document?.runIDs as Record<string, unknown> | undefined
      const winner = (side === "a" || side === "b") && runs?.[side]
      marker = typeof winner === "string" ? winner : ""
    } else if (collection === "artifacts" && id.endsWith("|transcript")) {
      marker = document?.data instanceof Uint8Array ? createHash("sha256").update(document.data).digest("hex") : ""
    } else if (inherited && document?.kind === "image" && typeof document.turnID === "string" && typeof document.contentHash === "string") {
      // Its base is ready and the previous winner already resolves this exact image.
      this.saveReceipt("inheritedImages", JSON.stringify([document.turnID, document.contentHash]), revision, document.contentHash, 1)
    }
    if (marker !== undefined) this.saveReceipt(collection, id, revision, marker, 0)
  }

  private saveReceipt(collection: string, id: string, revision: number, marker: string, confirmed: number) {
    this.database.query(`INSERT INTO arena_research_donor_receipts VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(partition, collection, id) DO UPDATE SET revision = excluded.revision, marker = excluded.marker,
        confirmed = excluded.confirmed WHERE excluded.revision > revision`)
      .run(this.partition, collection, id, revision, marker, confirmed)
  }

  private claim(item: PendingMutation) {
    return this.database.query("DELETE FROM arena_research_mutations WHERE partition = ? AND sequence = ?")
      .run(this.partition, item.sequence).changes > 0
  }

  async peek(limit: number, maxBytes = Number.MAX_SAFE_INTEGER): Promise<QueuedResearchRecord[]> {
    await this.prepare(limit)
    const records: QueuedResearchRecord[] = []
    let sequence = 0
    let bytes = 0
    const next = this.database.query<QueuedResearchRecord, [string, number]>(
      "SELECT sequence, json, bytes FROM arena_research_queue WHERE partition = ? AND sequence > ? ORDER BY sequence LIMIT 1",
    )
    while (records.length < limit) {
      const record = next.get(this.partition, sequence)
      if (!record || bytes + record.bytes + 1 > maxBytes) break
      records.push(record)
      bytes += record.bytes + 1
      sequence = record.sequence
    }
    return records
  }

  get count() {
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
        .get(this.partition) ?? { failures: 0, nextAttempt: 0 }
    )
  }

  defer(state: ResearchRetryState) {
    this.database
      .query("INSERT OR REPLACE INTO arena_research_retry (partition, failures, next_attempt) VALUES (?, ?, ?)")
      .run(this.partition, state.failures, state.nextAttempt)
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
      this.removeQueued(records, false)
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
    this.removeQueued(records, true)
  }

  private removeQueued(records: readonly QueuedResearchRecord[], accepted: boolean) {
    this.database.transaction(() => {
      for (const record of records) {
        const row = this.database.query<{ collection: string; id: string; revision: number }, [string, number]>(
          "DELETE FROM arena_research_queue WHERE partition = ? AND sequence = ? RETURNING collection, record_id AS id, revision")
          .get(this.partition, record.sequence)
        if (!accepted || !row) continue
        if (row.collection === "images") this.saveReceipt(row.collection, row.id, row.revision, row.id, 1)
        else if (row.collection === "turns" || row.collection === "artifacts")
          this.database.query(`UPDATE arena_research_donor_receipts SET confirmed = 1
            WHERE partition = ? AND collection = ? AND id = ? AND revision = ?`).run(this.partition, row.collection, row.id, row.revision)
      }
      this.database.query("DELETE FROM arena_research_retry WHERE partition = ?").run(this.partition)
    })()
  }
}
