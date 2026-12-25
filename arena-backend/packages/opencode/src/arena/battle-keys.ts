import type { Database } from "bun:sqlite"
import { createHash, createHmac, createPrivateKey, generateKeyPairSync, sign } from "node:crypto"

/**
 * A per-battle Ed25519 key lets this desktop finish one battle's research uploads after its account
 * signs out or another account signs in. The owner registers the public key while signed in; a
 * request signed with it acts for that account on that battle only. Twin of
 * `packages/control-plane/src/research-snapshots/battle-key.ts` in the cloud repository.
 */
export const battleClaimHeader = "x-research-battle"
export const battleSignatureHeader = "x-research-battle-signature"
/** The cloud keeps a key this long; this side stops a little earlier. */
const KEY_LIFETIME_MS = 13 * 86_400_000

export function ensureBattleKeyTable(database: Database) {
  database.run(`CREATE TABLE IF NOT EXISTS arena_battle_keys (
    partition TEXT NOT NULL, turn_id TEXT NOT NULL, account_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    public_key TEXT NOT NULL, private_key TEXT NOT NULL, created_at INTEGER NOT NULL,
    registered_until INTEGER, refused INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (partition, turn_id))`)
}

/** SQL that is true for a snapshot job whose battle key the cloud holds at `now`. */
export function keyedJobSql(now: number) {
  return `AND turn_id IN (SELECT k.turn_id FROM arena_battle_keys k
    WHERE k.partition = arena_snapshot_jobs.partition AND k.registered_until > ${Math.floor(now)})`
}

export function battleMessage(path: string, claim: string, body: string) {
  return `agent-duel.battle-request.v1\n${path}\n${claim}\n${createHash("sha256").update(body).digest("hex")}`
}

interface KeyRow {
  readonly createdAt: number
  readonly turnID: string
  readonly accountID: string
  readonly chatID: string
  readonly publicKey: string
  readonly privateKey: string
}

export interface BattleToRegister {
  readonly turnID: string
  readonly chatID: string
  readonly publicKey: string
  readonly createdAt: number
}

// Match packages/server/src/server/accounts/service.ts, including for jobs that saved a loopback URL.
export function researchPartition(destination: string, accountID: string) {
  return createHash("sha256").update(JSON.stringify([destination, accountID])).digest("hex")
}

function belongsToBackend(partition: string, accountID: string, destination: string) {
  return partition === researchPartition(destination, accountID)
}

/** Queue routing and registration must agree, including across the two older turn formats. */
export const battleOwnerSql = `COALESCE(json_extract(t.document, '$.accountId'),
  json_extract(t.document, '$.userId'), json_extract(c.document, '$.userId'))`

export class BattleKeys {
  /** The control plane's clock minus this one, learned from a clock-skew refusal. */
  private skew = 0
  private readonly now: () => number

  constructor(
    private readonly database: Database,
    private readonly options: { readonly sourceID: string; readonly now?: () => number },
  ) {
    this.now = options.now ?? Date.now
    ensureBattleKeyTable(database)
  }

  /**
   * The turns of this account with upload work still queued and no key the cloud holds yet. Each
   * gets a key here. The cloud refuses a turn without a hosted assignment; such a turn is not asked
   * again after `refused` is set.
   */
  toRegister(partition: string, accountID: string): BattleToRegister[] {
    const now = this.now()
    const turns = this.database
      .query<{ turnID: string; chatID: string }, [string, string]>(
        `SELECT DISTINCT t.id AS turnID, json_extract(t.document, '$."chatID"') AS chatID FROM arena_documents t
        LEFT JOIN arena_documents c ON c.collection = 'chats' AND c.id = json_extract(t.document, '$.chatID')
        WHERE t.collection = 'turns'
          AND ${battleOwnerSql} = ?2 AND (
          t.id IN (SELECT turn_id FROM arena_snapshot_jobs WHERE partition = ?1
            AND state NOT IN ('done', 'skipped', 'failed', 'expired', 'cancelled'))
          OR t.id IN (SELECT turn_id FROM arena_research_queue WHERE partition = ?1 AND turn_id IS NOT NULL))`,
      )
      .all(partition, accountID)
    const result: BattleToRegister[] = []
    for (const turn of turns) {
      if (typeof turn.chatID !== "string") continue
      const row = this.keyRow(partition, turn.turnID)
      if (row?.refused || (row?.registeredUntil ?? 0) > now) continue
      const key = row ?? this.create(partition, accountID, turn.turnID, turn.chatID)
      result.push({ turnID: turn.turnID, chatID: turn.chatID, publicKey: key.publicKey, createdAt: key.createdAt })
    }
    return result
  }

  registered(partition: string, turnID: string, expiresAt: number) {
    this.database
      .query("UPDATE arena_battle_keys SET registered_until = ? WHERE partition = ? AND turn_id = ?")
      .run(Math.min(expiresAt, this.now() + KEY_LIFETIME_MS), partition, turnID)
  }

  /** A completed snapshot can authorize pending records even before the first key exists. */
  legacyRecordPartitions(active: { partition: string; destination: string }) {
    return this.database
      .query<{ partition: string; accountID: string }, [string]>(`
        SELECT DISTINCT partition, account_id AS accountID FROM arena_snapshot_jobs
        WHERE capture_id IS NOT NULL AND partition IN (
          SELECT DISTINCT partition FROM arena_research_mutations WHERE partition <> ?
        )`)
      .all(active.partition)
      .filter(({ partition, accountID }) => belongsToBackend(partition, accountID, active.destination))
  }

  /** Older turns have no accountId. Prove possession of an upload the owner already began. */
  *legacyUploads(active: { partition: string; destination: string }) {
    const rows = this.database.query<{
      partition: string; accountID: string; turnID: string; chatID: string; attempt: string
    }, [string]>(`SELECT DISTINCT j.partition, j.account_id AS accountID, j.turn_id AS turnID,
        j.chat_id AS chatID, j.capture_id AS attempt
      FROM arena_snapshot_jobs j
      JOIN arena_documents t ON t.collection = 'turns' AND t.id = j.turn_id
      JOIN arena_documents c ON c.collection = 'chats' AND c.id = j.chat_id
      LEFT JOIN arena_battle_keys k ON k.partition = j.partition AND k.turn_id = j.turn_id
      WHERE j.partition <> ? AND j.capture_id IS NOT NULL AND k.registered_until IS NULL
        AND json_extract(t.document, '$.accountId') IS NULL
        AND json_extract(t.document, '$.chatID') = j.chat_id AND ${battleOwnerSql} = j.account_id
        AND (j.partition, j.turn_id) IN (
          SELECT partition, turn_id FROM arena_snapshot_jobs
          WHERE state NOT IN ('done','skipped','failed','expired','cancelled')
          UNION SELECT partition, turn_id FROM arena_research_queue WHERE turn_id IS NOT NULL
        )`).all(active.partition)
    for (const { partition, accountID, turnID, chatID, attempt } of rows) {
      if (!belongsToBackend(partition, accountID, active.destination) || !/^[0-9a-f]{64}$/.test(attempt)) continue
      const row = this.keyRow(partition, turnID)
      if (row?.registeredUntil || row?.refused) continue
      const { publicKey: key } = row ?? this.create(partition, accountID, turnID, chatID)
      const sourceID = this.options.sourceID
      const proof = createHmac("sha256", attempt).update(JSON.stringify([
        "agent-duel.legacy-upload.v1", accountID, sourceID, turnID, chatID, key,
      ])).digest("hex")
      yield { partition, request: { accountID, sourceID, turnID, chatID, key, proof } }
    }
  }

  refused(partition: string, turnID: string) {
    this.database.query("UPDATE arena_battle_keys SET refused = 1 WHERE partition = ? AND turn_id = ?").run(partition, turnID)
  }

  /** Whether the cloud holds a key for this battle. */
  has(partition: string, turnID: string) {
    return (this.keyRow(partition, turnID)?.registeredUntil ?? 0) > this.now()
  }

  /** The battles of `partition` that the cloud holds keys for. */
  keyed(partition: string) {
    return this.database
      .query<{ turnID: string }, [string, number]>(
        "SELECT turn_id AS turnID FROM arena_battle_keys WHERE partition = ? AND registered_until > ? ORDER BY created_at",
      )
      .all(partition, this.now())
      .map((row) => row.turnID)
  }

  /** Other accounts with live battle keys on this control plane. */
  otherPartitions(active: { partition: string; destination: string }) {
    return this.database
      .query<{ partition: string; accountID: string }, [number]>(
        "SELECT DISTINCT partition, account_id AS accountID FROM arena_battle_keys WHERE registered_until > ?",
      )
      .all(this.now())
      .filter(({ partition, accountID }) => partition !== active.partition && belongsToBackend(partition, accountID, active.destination))
  }

  /** The headers that sign `body` for `path` with the battle's key, or undefined without a live key. */
  sign(partition: string, turnID: string, path: string, body: string): Record<string, string> | undefined {
    const row = this.keyRow(partition, turnID)
    if (!row || (row.registeredUntil ?? 0) <= this.now()) return undefined
    const claim = Buffer.from(JSON.stringify({
      v: 1, accountID: row.accountID, sourceID: this.options.sourceID, turnID, time: Math.round(this.now() + this.skew),
    })).toString("base64url")
    const privateKey = createPrivateKey({ key: Buffer.from(row.privateKey, "base64"), format: "der", type: "pkcs8" })
    const signature = sign(null, Buffer.from(battleMessage(path, claim, body)), privateKey).toString("base64")
    return { [battleClaimHeader]: claim, [battleSignatureHeader]: signature }
  }

  /** A clock-skew refusal names the control plane's time; later claims use it. */
  observeServerTime(serverTime: unknown) {
    const at = typeof serverTime === "string" ? Date.parse(serverTime) : NaN
    if (Number.isFinite(at)) this.skew = at - this.now()
  }

  private keyRow(partition: string, turnID: string) {
    return this.database
      .query<KeyRow & { registeredUntil: number | null; refused: number }, [string, string]>(
        `SELECT created_at AS createdAt, turn_id AS turnID, account_id AS accountID, chat_id AS chatID, public_key AS publicKey,
        private_key AS privateKey, registered_until AS registeredUntil, refused
        FROM arena_battle_keys WHERE partition = ? AND turn_id = ?`,
      )
      .get(partition, turnID) ?? undefined
  }

  private create(partition: string, accountID: string, turnID: string, chatID: string) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const row = {
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
      createdAt: this.now(),
    }
    this.database
      .query(`INSERT OR IGNORE INTO arena_battle_keys (partition, turn_id, account_id, chat_id, public_key, private_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(partition, turnID, accountID, chatID, row.publicKey, row.privateKey, row.createdAt)
    return row
  }
}
