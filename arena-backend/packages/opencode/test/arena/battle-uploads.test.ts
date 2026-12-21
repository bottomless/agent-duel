import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createPublicKey, verify } from "node:crypto"
import { decodeResearchBatch, type ResearchMutation } from "@agent-duel/arena-service/research-protocol"
import { battleMessage, BattleKeys } from "../../src/arena/battle-keys"
import { BattleUploads } from "../../src/arena/battle-uploads"
import { ResearchQueue } from "../../src/arena/research-queue"
import { SnapshotJobs } from "../../src/arena/research-snapshot/jobs"
import { SnapshotTransfer, SnapshotTransferError } from "../../src/arena/research-snapshot/transfer"

const sourceID = "b3b7f7ea-16c3-4ad6-9fb0-1ac1f3fb7c25"
const daemon = "http://127.0.0.1:6767/api/arena-runtime"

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
  test("a battle's records go on with its key after another account signs in, and the rest wait for the owner", async () => {
    const database = documents()
    new SnapshotJobs(database, { partition: "partition-a", accountID: "account-a", destination: "cloud" })
    const queue = new ResearchQueue(database, "partition-a")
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
      active: { partition: "partition-a", accountID: "account-a" },
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-a", fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        expect(body).toMatchObject({ action: "registerBattleKey", sourceID, turnID: "turn-1", chatID: "chat-1" })
        registered.set(body.turnID, body.key)
        return Response.json({ registered: true, expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString() })
      } }),
      snapshotDirectory: "/nonexistent", warnResearch: () => {}, warnSnapshot: () => {},
    })
    await signIn.register()
    await signIn.close()
    expect([...registered.keys()]).toEqual(["turn-1"])

    // Account B signs in. A's battle sends its records with the battle key; the cloud refuses the
    // generation in this run, which then stays for A's own session.
    const sent: { collection: string; id: string }[] = []
    const switched = new BattleUploads({
      database, sourceID, url: daemon, token: "runtime-b",
      active: { partition: "partition-b", accountID: "account-b" },
      transfer: new SnapshotTransfer({ url: daemon, token: "runtime-b", fetch: async () => Response.json({}, { status: 500 }) }),
      snapshotDirectory: "/nonexistent", warnResearch: () => {}, warnSnapshot: () => {}, intervalMs: 1,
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
