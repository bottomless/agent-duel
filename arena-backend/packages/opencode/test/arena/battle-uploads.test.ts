import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { tmpdir } from "../fixture/fixture"
import { MigrationWorkers } from "../../src/arena/research-snapshot/migration-workers"
import { effectiveLimits } from "../../src/arena/research-snapshot/policy"
import { createHash, createHmac, createPublicKey, verify } from "node:crypto"
import { decodeResearchBatch, type ResearchMutation } from "@agent-duel/arena-service/research-protocol"
import { battleMessage, BattleKeys } from "../../src/arena/battle-keys"
import { BattleUploads } from "../../src/arena/battle-uploads"
import { connectLocalStore } from "../../src/arena/local-store"
import { ResearchQueue } from "../../src/arena/research-queue"
import { SnapshotJobs } from "../../src/arena/research-snapshot/jobs"
import { SnapshotTransfer, SnapshotTransferError } from "../../src/arena/research-snapshot/transfer"

const sourceID = "b3b7f7ea-16c3-4ad6-9fb0-1ac1f3fb7c25"
const daemon = "http://127.0.0.1:6767/api/arena-runtime"
const cloud = "https://cloud.example.test"

function partitionFor(accountID: string, destination = cloud) {
  return createHash("sha256").update(JSON.stringify([destination, accountID])).digest("hex")
}

function documents() {
  const database = new Database(":memory:")
  database.run("CREATE TABLE arena_documents (collection TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, PRIMARY KEY(collection, id))")
  const put = (collection: string, id: string, document: Record<string, unknown>) =>
    database.query("INSERT INTO arena_documents (collection, id, document) VALUES (?, ?, ?)").run(collection, id, JSON.stringify(document))
  put("turns", "turn-1", { chatID: "chat-1", turnIndex: 0, accountId: "account-a", runIDs: { a: "run-a", b: "run-b" } })
  put("runs", "run-a", { turnID: "turn-1" })
  return database
}

/** Checks a battle-signed request the way the control plane does, with the registered key. */
function signedBy(keys: Map<string, string>, path: string, init: RequestInit) {
  const headers = new Headers(init.headers)
  const claim = headers.get("x-research-battle")!
  const { turnID, accountID, sourceID: source } = JSON.parse(Buffer.from(claim, "base64url").toString())
  const key = createPublicKey({ key: Buffer.from(keys.get(turnID)!, "base64"), format: "der", type: "spki" })
  const valid = verify(null, Buffer.from(battleMessage(path, claim, String(init.body))), key,
    Buffer.from(headers.get("x-research-battle-signature")!, "base64"))
  return valid ? { turnID, accountID, sourceID: source } : undefined
}

describe("battle uploads", () => {
  test("Alice owns edits and deletions before there is a snapshot or key to identify her queue", async () => {
    await using home = await tmpdir()
    const a = partitionFor("account-a")
    const b = partitionFor("account-b")
    const local = await connectLocalStore({
      directory: home.path, researchPartition: b,
      researchSnapshots: { partition: b, accountID: "account-b", destination: cloud },
    })
    try {
      const put = local.database.query("INSERT INTO arena_documents VALUES (?, ?, ?)")
      put.run("chats", "chat-1", JSON.stringify({ _id: "chat-1", userId: "account-a" }))
      put.run("turns", "turn-1", JSON.stringify({ _id: "turn-1", chatID: "chat-1" }))
      const runs = local.db.collection("runs")
      await runs.insertOne({ _id: "run-a", turnID: "turn-1" })
      await runs.deleteOne({ _id: "run-a" })
      await local.db.collection("turns").deleteOne({ _id: "turn-1" })
      expect(local.researchQueue!.count).toBe(0)
      const alice = new ResearchQueue(local.database, a)
      expect(alice.peek(10).map(row => JSON.parse(row.json).document)).toEqual([
        { _id: "run-a", turnID: "turn-1" }, null, null,
      ])
      expect(new ResearchQueue(local.database, a, "turn-1").count).toBe(1)
    } finally {
      await local.close()
    }
  })

  test("migration tags a manifest and its own chunks once, leaving deletions and released records alone", () => {
    const database = documents()
    database.run(`CREATE TABLE arena_research_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL, collection TEXT NOT NULL,
      record_id TEXT NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL, bytes INTEGER NOT NULL,
      UNIQUE(partition, collection, record_id, revision))`)
    const insert = (partition: string, collection: string, id: string, document: unknown) => {
      const json = JSON.stringify({ collection, id, revision: 1, document })
      database.query("INSERT INTO arena_research_queue VALUES (NULL, ?, ?, ?, 1, ?, ?)").run(partition, collection, id, json, json.length)
    }
    insert("a", "chunks", "part", {})
    insert("b", "chunks", "part", {})
    insert("a", "sessionArchives", "run-a|archive", { $researchChunks: { ids: ["part"] } })
    database.query("INSERT INTO arena_documents VALUES ('artifacts', 'run-a|image|hash', ?)").run(
      JSON.stringify({ kind: "image", turnID: "turn-1", contentHash: "hash" }),
    )
    insert("a", "images", "hash", {})
    insert("a", "images", "unmatched", {})
    insert("a", "turns", "turn-1", null)
    const alice = new ResearchQueue(database, "a", "turn-1")
    const tagged = alice.peek(10)
    expect(tagged.map(row => JSON.parse(row.json).id)).toEqual(["part", "run-a|archive", "hash"])
    expect(new ResearchQueue(database, "b", "turn-1").count).toBe(0)
    alice.release(tagged)
    expect(new ResearchQueue(database, "a", "turn-1").count).toBe(0)
    expect(new ResearchQueue(database, "a").count).toBe(5)
    database.close()
  })

  test.each(["prepared", "unprepared", "changed after switch"])(
    "Bob finishes Alice's %s legacy records when all snapshots are done",
    async scenario => {
      const database = documents()
      await using home = await tmpdir()
      const a = partitionFor("account-a")
      const b = partitionFor("account-b")
      database.query("INSERT INTO arena_documents VALUES ('chats', 'chat-1', ?)").run(JSON.stringify({ userId: "account-a" }))
      database.query("UPDATE arena_documents SET document = ? WHERE id = 'turn-1'").run(JSON.stringify({ chatID: "chat-1" }))
      const jobs = new SnapshotJobs(database, { partition: b, accountID: "account-b", destination: cloud })
      database.query(`INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, base_tree, anchor_ref, anchor_commit, format_version, engine, state, next_attempt,
        capture_id, admitted_at, updated_at) VALUES ('legacy', 'base', ?, 'account-a', ?, 'turn-1', 'chat-1',
        'project-1', '/repo', 'tree', 'ref', 'commit', 1, '{}', 'done', 1, ?, 1, 1)`).run(a, daemon, "a".repeat(64))
      const record = { collection: "runs", id: "run-a", revision: 2, document: { turnID: "turn-1" } }
      if (scenario === "prepared") {
        database.run(`CREATE TABLE arena_research_queue (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, partition TEXT NOT NULL, collection TEXT NOT NULL,
          record_id TEXT NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL, bytes INTEGER NOT NULL,
          UNIQUE(partition, collection, record_id, revision))`)
        const json = JSON.stringify(record)
        database.query("INSERT INTO arena_research_queue VALUES (1, ?, 'runs', 'run-a', 2, ?, ?)").run(a, json, json.length)
      }
      const bob = new ResearchQueue(database, b)
      const alice = new ResearchQueue(database, a)
      if (scenario === "unprepared") alice.enqueue(record)
      if (scenario === "changed after switch") bob.enqueue(record)
      expect(bob.count).toBe(0)
      expect(alice.count).toBe(1)
      const registered = new Map<string, string>()
      const sent: unknown[] = []
      const uploads = new BattleUploads({
        database, sourceID, jobs, queue: bob, url: daemon, token: "runtime-b", snapshotDirectory: home.path,
        transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: async (_url, init) => {
          const body = JSON.parse(String(init.body))
          expect(body).toMatchObject({ action: "recoverBattleKey", accountID: "account-a", turnID: "turn-1" })
          registered.set(body.turnID, body.key)
          return Response.json({ registered: true, expiresAt: new Date(Date.now() + 60_000).toISOString() })
        } }),
        fetch: async (_url, init) => {
          const scope = signedBy(registered, "/api/research", init)
          const { records } = decodeResearchBatch(String(init.body))
          sent.push({ scope, records })
          return Response.json({ received: records.length, stored: records.length })
        },
        warnResearch: () => {}, warnSnapshot: () => {}, intervalMs: 1,
      })
      try {
        await uploads.register()
        expect(uploads.keys.has(a, "turn-1")).toBe(true)
        for (let i = 0; i < 100 && alice.count; i++) await Bun.sleep(20)
        expect(sent).toEqual([{ scope: { accountID: "account-a", sourceID, turnID: "turn-1" }, records: [record] }])
        expect(alice.count).toBe(0)
      } finally {
        await uploads.close()
        database.close()
      }
    },
  )

  test("a new account recovers an interrupted legacy upload only on its original backend", async () => {
    const database = documents()
    await using home = await tmpdir()
    const a = partitionFor("account-a")
    database.query("INSERT INTO arena_documents VALUES ('chats', 'chat-1', ?)").run(JSON.stringify({ userId: "account-a" }))
    database.query("UPDATE arena_documents SET document = ? WHERE id = 'turn-1'").run(JSON.stringify({ chatID: "chat-1" }))
    const jobs = new SnapshotJobs(database, { partition: a, accountID: "account-a", destination: daemon })
    const attempt = "a".repeat(64)
    const now = Date.now()
    database.query(`INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
      project_id, project_root, base_tree, anchor_ref, anchor_commit, format_version, engine, state, next_attempt,
      capture_id, admitted_at, updated_at) VALUES ('job-1', 'base', ?, 'account-a', ?, 'turn-1', 'chat-1',
      'project-1', '/repo', 'tree', 'ref', 'commit', 1, '{}', 'uploading', ?, ?, ?, ?)`).run(a, daemon, now + 60_000, attempt, now, now)
    const calls: string[] = []
    const execute = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      calls.push(body.action)
      const proof = createHmac("sha256", attempt).update(JSON.stringify([
        "agent-duel.legacy-upload.v1", "account-a", sourceID, "turn-1", "chat-1", body.key,
      ])).digest("hex")
      if (body.proof !== proof || String(init.body).includes(attempt)) return Response.json({}, { status: 403 })
      return Response.json({ registered: true, expiresAt: new Date(now + 60_000).toISOString() })
    }
    for (const destination of ["https://dev.example.test", cloud, cloud]) {
      const partition = partitionFor("account-b", destination)
      const uploads = new BattleUploads({
        database, sourceID, url: daemon, token: "runtime-b", snapshotDirectory: home.path, fetch: execute,
        jobs: new SnapshotJobs(database, { partition, accountID: "account-b", destination }),
        queue: new ResearchQueue(database, partition), now: () => now,
        transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: execute }),
        warnResearch: () => {}, warnSnapshot: () => {},
      })
      try {
        await uploads.register()
        expect(uploads.keys.has(a, "turn-1")).toBe(destination === cloud)
        expect(jobs.get("job-1")?.destination).toBe(destination === cloud ? cloud : daemon)
      } finally {
        await uploads.close()
      }
    }
    expect(calls).toEqual(["recoverBattleKey"])
    database.close()
  })

  test("old turns inherit the chat owner for registration, but an explicit turn owner always wins", () => {
    const database = documents()
    const a = partitionFor("account-a")
    const b = partitionFor("account-b")
    database.query("INSERT INTO arena_documents VALUES ('chats', 'chat-1', ?)").run(JSON.stringify({ userId: "account-a" }))
    database.query("UPDATE arena_documents SET document = ? WHERE id = 'turn-1'").run(JSON.stringify({ chatID: "chat-1" }))
    new SnapshotJobs(database, { partition: a, accountID: "account-a", destination: cloud })
    const queue = new ResearchQueue(database, a)
    queue.enqueue({ collection: "turns", id: "turn-1", document: { chatID: "chat-1" }, revision: 1 })
    queue.prepareAll()
    const keys = new BattleKeys(database, { sourceID })
    expect(keys.toRegister(b, "account-b")).toEqual([])
    expect(keys.toRegister(a, "account-a").map(row => row.turnID)).toEqual(["turn-1"])
    database.query("UPDATE arena_documents SET document = ? WHERE id = 'turn-1'").run(JSON.stringify({ chatID: "chat-1", accountId: "account-b" }))
    expect(keys.toRegister(a, "account-a")).toEqual([])
    database.close()
  })

  test("a battle's records go on with its key after another account signs in, and the rest wait for the owner", async () => {
    const database = documents()
    await using home = await tmpdir()
    const jobs = new SnapshotJobs(database, { partition: partitionFor("account-a"), accountID: "account-a", destination: cloud })
    const queue = new ResearchQueue(database, jobs.partition)
    const mutations: ResearchMutation[] = [
      { collection: "turns", id: "turn-1", revision: 1, document: { chatID: "chat-1", runIDs: { a: "run-a", b: "run-b" } } },
      { collection: "runs", id: "run-a", revision: 1, document: { turnID: "turn-1" } },
      { collection: "generations", id: "generation-1", revision: 1, document: { runID: "run-a" } },
      { collection: "chats", id: "chat-1", revision: 1, document: { title: "chat" } },
      { collection: "events", id: "event-1", revision: 1, document: { turnID: "turn-elsewhere" } },
      { collection: "runs", id: "run-b", revision: 2, document: null },
    ]
    for (const mutation of mutations) queue.enqueue(mutation)
    queue.prepareAll()

    // While account A is signed in, its battle gets a key the cloud holds.
    const registered = new Map<string, string>()
    const signIn = new BattleUploads({
      database, sourceID, url: daemon, token: "runtime-a",
      jobs, queue,
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-a", fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        expect(body).toMatchObject({ action: "registerBattleKey", sourceID, turnID: "turn-1", chatID: "chat-1" })
        registered.set(body.turnID, body.key)
        return Response.json({ registered: true, expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString() })
      } }),
      snapshotDirectory: home.path, warnResearch: () => {}, warnSnapshot: () => {},
    })
    await signIn.register()
    await signIn.close()
    expect([...registered.keys()]).toEqual(["turn-1"])

    // Account B signs in. A's battle sends its records with the battle key; the cloud refuses the
    // generation in this run, which then stays for A's own session.
    const sent: { collection: string; id: string }[] = []
    const switched = new BattleUploads({
      database, sourceID, url: daemon, token: "runtime-b",
      jobs: new SnapshotJobs(database, { partition: partitionFor("account-b"), accountID: "account-b", destination: cloud }),
      queue: new ResearchQueue(database, partitionFor("account-b")),
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: async () => Response.json({}, { status: 500 }) }),
      snapshotDirectory: home.path, warnResearch: () => {}, warnSnapshot: () => {}, intervalMs: 1,
      fetch: async (url, init) => {
        expect(url).toBe(`${daemon}/api/research`)
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer runtime-b")
        expect(signedBy(registered, "/api/research", init)).toEqual({ turnID: "turn-1", accountID: "account-a", sourceID })
        const batch = decodeResearchBatch(String(init.body))
        if (batch.records.some((record) => record.collection === "generations"))
          return Response.json({ error: "out of scope", code: "battle_scope" }, { status: 403 })
        sent.push(...batch.records.map(({ collection, id }) => ({ collection, id })))
        return Response.json({ received: batch.records.length, stored: batch.records.length })
      },
    })
    for (let attempt = 0; attempt < 100 && sent.length < 3; attempt++) await Bun.sleep(20)
    await switched.close()
    expect(sent).toEqual([{ collection: "turns", id: "turn-1" }, { collection: "runs", id: "run-a" }, { collection: "chats", id: "chat-1" }])
    const left = database
      .query<{ record: string; turn: string | null }, []>("SELECT record_id AS record, turn_id AS turn FROM arena_research_queue ORDER BY sequence")
      .all()
    expect(left).toEqual([
      { record: "generation-1", turn: null },
      { record: "event-1", turn: "turn-elsewhere" },
      { record: "run-b", turn: null },
    ])
  })

  test("another backend using the same daemon leaves the previous account's legacy uploads untouched", async () => {
    await using home = await tmpdir()
    const database = documents()
    let clock = Date.now()
    const destination = "https://dev.example.test"
    const a = partitionFor("account-a")
    const b = partitionFor("account-b", destination)
    const jobs = new SnapshotJobs(database, { partition: b, accountID: "account-b", destination })
    database.query(`INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
      project_id, project_root, base_tree, anchor_ref, anchor_commit, format_version, engine, state, next_attempt,
      admitted_at, updated_at) VALUES ('job-1', 'environment', ?, 'account-a', ?, 'turn-1', 'chat-1',
      'project-1', '/repo', 'tree', 'ref', 'commit', 1, '{}', 'pending', 0, ?, ?)`).run(a, daemon, clock, clock)
    const prior = new ResearchQueue(database, a)
    prior.enqueue({ collection: "turns", id: "turn-1", document: { chatID: "chat-1" }, revision: 1 })
    prior.prepareAll()
    const keys = new BattleKeys(database, { sourceID })
    keys.toRegister(a, "account-a")
    keys.registered(a, "turn-1", clock + 60_000)
    expect(keys.has(a, "turn-1")).toBe(true)
    const calls: string[] = []
    const execute = async (url: string) => {
      calls.push(url)
      return Response.json({}, { status: 500 })
    }
    const uploads = new BattleUploads({
      database, jobs, queue: new ResearchQueue(database, b), sourceID, snapshotDirectory: home.path,
      url: daemon, token: "runtime-b", fetch: execute, now: () => clock, intervalMs: 1,
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: execute }),
      warnResearch: () => {}, warnSnapshot: () => {},
    })
    try {
      clock++
      await uploads.collector.flush()
      expect(calls).toEqual([])
      expect(database.query("SELECT destination, state FROM arena_snapshot_jobs WHERE job_id = 'job-1'").get())
        .toEqual({ destination: daemon, state: "pending" })
      expect(prior.count).toBe(1)
    } finally {
      await uploads.close()
      database.close()
    }
  })

  test.each([cloud, daemon])("one worker finishes signed uploads across accounts with saved destination %s", async (saved) => {
    await using home = await tmpdir()
    const database = documents()
    const now = Date.now()
    let clock = now
    const migrationWorkers = new MigrationWorkers(home.path)
    const a = partitionFor("account-a")
    const b = partitionFor("account-b")
    const jobs = new SnapshotJobs(database, { partition: b, accountID: "account-b", destination: cloud })
    const queue = new ResearchQueue(database, b)
    const prior = new ResearchQueue(database, a)
    const policy = { enabled: true, limits: { maxArchiveBytes: 512, maxPatchBytes: 512, maxFiles: 20 } }
    const digest = createHash("sha256").update(JSON.stringify(["projected-kondo-year-v2", ...effectiveLimits(policy, [])!.deniedPaths.slice().sort()])).digest("hex")
    const data = Buffer.from("file")
    for (const [owner, turn, kind] of [["account-a", "turn-1", "base"], ["account-b", "turn-2", "environment"], ["account-a", "unkeyed", "base"]] as const) {
      const file = home.path + "/staging/" + turn
      await Bun.write(file, data)
      database.query(`INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
        project_id, project_root, base_tree, anchor_ref, anchor_commit, format_version, engine, state, next_attempt,
        admitted_at, updated_at, staged_path, staged_meta, staged_bytes, staged_sha256)
        VALUES (?, ?, ?, ?, ?, ?, 'chat-1', 'project', '/repo', 'tree', 'ref', 'commit', 1, '{}', 'staged', 0, ?, ?, ?, ?, 4, ?)`)
        .run(turn, kind, partitionFor(owner), owner, turn === "turn-1" ? saved : cloud, turn, now, now, file, JSON.stringify({ policyDigest: digest }), createHash("sha256").update(data).digest("hex"))
    }
    prior.enqueue({ collection: "turns", id: "turn-1", document: { chatID: "chat-1" }, revision: 1 })
    queue.enqueue({ collection: "turns", id: "turn-2", document: { chatID: "chat-1" }, revision: 2 })
    const keys = new BattleKeys(database, { sourceID })
    const [key] = keys.toRegister(a, "account-a")
    keys.registered(a, "turn-1", now + 60_000)
    const registered = new Map([["turn-1", key!.publicKey]])
    const calls: string[] = []
    const auth: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const execute = async (url: string, init: RequestInit) => {
      if (init.method === "PUT") {
        calls.push(new URL(url).pathname)
        if (calls.at(-1) === "/turn-1/1") {
          entered.resolve()
          await release.promise
        }
        return new Response(null, { headers: { etag: "stored" } })
      }
      const route = url.slice(daemon.length)
      const signed = new Headers(init.headers).has("x-research-battle")
      const account = signed ? signedBy(registered, route, init)?.accountID : "account-b"
      const body = JSON.parse(String(init.body))
      if (body.records) {
        calls.push("row:" + body.records[0].id)
        auth.push(String(account))
        return Response.json({ received: 1, stored: 1 })
      }
      if (body.action === "policy") return Response.json(policy)
      if (body.action === "begin") {
        calls.push("begin:" + body.turnID)
        auth.push(String(account))
        return Response.json({ status: "uploading", captureID: body.turnID, partBytes: 2, parts: [] })
      }
      if (body.action === "sign") return Response.json({ urls: [1, 2].map(partNumber => ({
        partNumber, bytes: 2, url: "https://fixture.s3.us-east-1.amazonaws.com/" + body.captureID + "/" + partNumber + "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=fixture",
      })) })
      return Response.json({ status: "ready" })
    }
    const uploads = new BattleUploads({
      database, jobs, queue, sourceID, migrationWorkers, snapshotDirectory: home.path,
      url: daemon, token: "runtime-b", fetch: execute, now: () => clock, intervalMs: 1,
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: execute }),
      warnResearch: () => {}, warnSnapshot: () => {},
    })
    try {
      expect(database.query("SELECT destination, account_id FROM arena_snapshot_jobs WHERE job_id = 'turn-1'").get())
        .toEqual({ destination: cloud, account_id: "account-a" })
      clock++
      const run = uploads.collector.flush()
      await Promise.race([entered.promise, run.then(() => { throw new Error("Expected the first signed part") })])
      expect(uploads.collector.flush()).toBe(run)
      expect(await migrationWorkers.exclusive(async () => true, "upload")).toBeUndefined()
      expect(await migrationWorkers.exclusive(async () => true, "storage")).toBeUndefined()
      expect(calls).toEqual(["row:turn-2", "begin:turn-1", "/turn-1/1"])
      release.resolve()
      await run
      clock++
      await uploads.collector.flush()
      expect(calls).toEqual(["row:turn-2", "begin:turn-1", "/turn-1/1", "/turn-1/2", "begin:turn-2", "/turn-2/1", "/turn-2/2", "row:turn-1"])
      expect(auth).toEqual(["account-b", "account-a", "account-b", "account-a"])
      expect(database.query("SELECT job_id FROM arena_snapshot_jobs WHERE state <> 'done'").all()).toEqual([{ job_id: "unkeyed" }])
      expect(queue.count + prior.count).toBe(0)
    } finally {
      release.resolve()
      await uploads.close()
      database.close()
    }
  })

  test("a write to another account's battle goes to that account's queue, not the signed-in one", () => {
    const database = documents()
    database.query("INSERT INTO arena_documents (collection, id, document) VALUES ('turns', 'turn-2', ?)")
      .run(JSON.stringify({ chatID: "chat-2", turnIndex: 0, accountId: "account-b", runIDs: { a: "run-c", b: "run-d" } }))
    new SnapshotJobs(database, { partition: "partition-a", accountID: "account-a", destination: "cloud" })
    new ResearchQueue(database, "partition-a")
    const keys = new BattleKeys(database, { sourceID })
    database.query("INSERT INTO arena_research_queue (partition, collection, record_id, revision, json, bytes, turn_id) VALUES ('partition-a', 'turns', 'turn-1', 1, '{}', 2, 'turn-1')").run()
    keys.toRegister("partition-a", "account-a")
    keys.registered("partition-a", "turn-1", Date.now() + 86_400_000)

    // Account B is signed in now.
    const signedIn = new ResearchQueue(database, "partition-b")
    signedIn.enqueue({ collection: "turns", id: "turn-1", revision: 5, document: { chatID: "chat-1" } })
    signedIn.enqueue({ collection: "runs", id: "run-a", revision: 6, document: { turnID: "turn-1" } })
    signedIn.enqueue({ collection: "chats", id: "chat-1", revision: 7, document: { title: "renamed" } })
    signedIn.enqueue({ collection: "turns", id: "turn-2", revision: 8, document: { chatID: "chat-2" } })
    signedIn.enqueue({ collection: "turns", id: "turn-1", revision: 9, document: null })
    signedIn.enqueue({ collection: "artifacts", id: "turn-1|warm-1-copy-manifest", revision: 10, document: null })
    signedIn.enqueue({ collection: "sessionArchives", id: "run-a|archive", revision: 11, document: null })
    signedIn.enqueue({ collection: "artifacts", id: "turn-2|warm-1-copy-manifest", revision: 12, document: null })
    const placed = database
      .query<{ partition: string; json: string }, []>("SELECT partition, json FROM arena_research_mutations ORDER BY sequence")
      .all()
      .map((row) => [row.partition, JSON.parse(row.json).revision])
    // Deletions go to the owner too, untagged: only the owner's session sends them.
    expect(placed).toEqual([
      ["partition-a", 5], ["partition-a", 6], ["partition-a", 7], ["partition-b", 8],
      ["partition-a", 9], ["partition-a", 10], ["partition-a", 11], ["partition-b", 12],
    ])
    new ResearchQueue(database, "partition-a").prepareAll()
    const deletions = database
      .query<{ record: string; turn: string | null }, []>(
        "SELECT record_id AS record, turn_id AS turn FROM arena_research_queue WHERE partition = 'partition-a' AND json LIKE '%\"document\":null%' ORDER BY sequence",
      )
      .all()
    expect(deletions).toEqual([
      { record: "turn-1", turn: null },
      { record: "turn-1|warm-1-copy-manifest", turn: null },
    ])
  })

  test("a signed-out account's jobs run only for battles with a live key, and a refused key fails nothing", async () => {
    const database = documents()
    new ResearchQueue(database, "partition-a")
    const jobs = new SnapshotJobs(database, { partition: "partition-a", accountID: "account-a", destination: "cloud" })
    database.query(`INSERT INTO arena_snapshot_jobs (job_id, kind, partition, account_id, destination, turn_id, chat_id,
      project_id, project_root, base_tree, anchor_ref, anchor_commit, format_version, engine, state, next_attempt,
      capture_id, admitted_at, updated_at) VALUES ('job-1', 'base', 'partition-a', 'account-a', 'cloud', 'turn-1', 'chat-1',
      'project-1', '/repo', 'tree', 'ref', 'commit', 1, 'engine', 'staged', 0, 'capture-1', 0, 0)`).run()
    const keyedOnly = new SnapshotJobs(database, { partition: "partition-a", accountID: "account-a", destination: "cloud", keyedOnly: true })
    expect(jobs.next(Date.now())?.jobID).toBe("job-1")
    expect(keyedOnly.next(Date.now())).toBeUndefined()

    const keys = new BattleKeys(database, { sourceID })
    const [battle] = keys.toRegister("partition-a", "account-a")
    expect(battle).toMatchObject({ turnID: "turn-1", chatID: "chat-1" })
    keys.registered("partition-a", "turn-1", Date.now() + 86_400_000)
    expect(keyedOnly.next(Date.now())?.jobID).toBe("job-1")

    const requests: { body: Record<string, unknown>; headers: Headers }[] = []
    let answer: () => Response = () => Response.json({ enabled: true, finishWhenStored: true, partBytes: 8 })
    const transfer = new SnapshotTransfer({
      url: daemon, token: "runtime-b",
      fetch: async (_url, init) => {
        requests.push({ body: JSON.parse(String(init.body)), headers: new Headers(init.headers) })
        return answer()
      },
      battle: {
        sign: (body, turnID, captureID) => keys.sign("partition-a", turnID ?? (captureID ? "turn-1" : undefined) ?? "turn-1", "/api/research/snapshots", body),
        observeServerTime: (time) => keys.observeServerTime(time),
      },
    })
    // A battle-signed transfer sends its parts itself: the daemon's detached upload needs a session.
    expect((await transfer.policy()).finishWhenStored).toBeUndefined()
    expect(requests[0]!.headers.get("x-research-battle")).toBeTruthy()

    answer = () => Response.json({ error: "Battle key refused", code: "battle_key_refused" }, { status: 403 })
    const refused = await transfer.abort("capture-1").catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(SnapshotTransferError)
    expect(refused).toMatchObject({ status: 0, code: "battle_key_refused" })

    const serverTime = new Date(Date.now() + 10 * 60_000).toISOString()
    answer = () => Response.json({ error: "skew", code: "battle_clock_skew", serverTime }, { status: 403 })
    await transfer.policy().catch(() => undefined)
    answer = () => Response.json({ enabled: false })
    await transfer.policy()
    const claim = JSON.parse(Buffer.from(requests.at(-1)!.headers.get("x-research-battle")!, "base64url").toString())
    expect(Math.abs(claim.time - Date.parse(serverTime))).toBeLessThan(5_000)
  })
})
