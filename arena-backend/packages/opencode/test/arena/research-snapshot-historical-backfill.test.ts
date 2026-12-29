import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { connectLocalStore } from "../../src/arena/local-store"
import { MigrationWorkers } from "../../src/arena/research-snapshot/migration-workers"
import { HistoricalBackfill } from "../../src/arena/research-snapshot/historical-backfill"
import { SnapshotCollector } from "../../src/arena/research-snapshot/collector"
import { SnapshotTransfer, type BackfillStatus } from "../../src/arena/research-snapshot/transfer"
import { readRepoRecord } from "../../src/arena/research-snapshot/repo-bundle"
import { repoSource } from "../../src/arena/research-snapshot/inputs-archive"

function git(root: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trimEnd()
}
const scope = { partition: "partition", accountID: "alice", destination: "http://localhost:8765", exportDelayMs: 0 }
const signal = new AbortController().signal
const reopen = (directory: string) =>
  connectLocalStore({ directory, researchPartition: scope.partition, researchSnapshots: scope })

test("queues earlier turns before follow-ups even when their IDs sort the other way", async () => {
  await using home = await tmpdir()
  const local = await reopen(home.path)
  try {
    await local.chats.insertOne({ _id: "chat", userId: scope.accountID } as never)
    for (const [id, turnIndex] of [["a-follow-up", 1], ["z-first", 0]] as const) {
      await local.turns.insertOne({ _id: id, chatID: "chat", state: "complete", turnIndex } as never)
    }
    const work = local.historicalWorklist!
    work.seed()
    expect(work.next(Date.now())?.turnID).toBe("z-first")
    work.settle("z-first", { state: "admitted" })
    expect(work.next(Date.now())?.turnID).toBe("a-follow-up")
  } finally {
    await local.close()
  }
})

async function fixture(root: string) {
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  await writeFile(path.join(root, "answer"), "original\n")
  await writeFile(path.join(root, ".env.example"), "PRIVATE-CANARY\n")
  git(root, "add", ".")
  git(root, "commit", "-qm", "initial")
  const commit = git(root, "rev-parse", "HEAD")
  const tree = git(root, "rev-parse", "HEAD^{tree}")
  await writeFile(path.join(root, "answer"), "edited\n")
  git(root, "rm", "-q", ".env.example")
  git(root, "add", "answer")
  const end = git(root, "write-tree")
  const patch = git(root, "diff", "--binary", tree, end) + "\n"
  // Leave a complete comparison artifact but remove the ending tree from the canonical object store.
  await rm(path.join(root, ".git", "objects", end.slice(0, 2), end.slice(2)))
  return { tree, commit, end, patch }
}

test("resumes an old size skip, verifies the stored side patch against its lost ending tree, and reuses the ready side", async () => {
  await using project = await tmpdir()
  await using data = await tmpdir()
  const root = project.path
  const f = await fixture(root)
  const db = path.join(data.path, "db")
  const directory = path.join(data.path, "snapshots")
  const local = await reopen(db)
  const jobs = local.snapshotJobs!
  await local.chats.insertOne({ _id: "chat", userId: "alice", repository: { projectID: "project", root } } as never)
  await local.turns.insertOne({
    _id: "turn",
    chatID: "chat",
    state: "creating",
    turnIndex: 0,
    frozenBaseSHA: f.commit,
    baseSnapshot: { canonicalHead: f.commit, tree: f.tree, permanentRef: "refs/battles/base" },
    runIDs: { a: "a", b: "b" },
  } as never)
  await local.updateTurn("turn", { state: "complete", comparisonID: "comparison" })
  await local.comparisons.insertOne({
    _id: "comparison",
    turnID: "turn",
    baseCommit: f.commit,
    baseTree: f.tree,
    aCommit: "e".repeat(40),
    aTree: f.end,
  } as never)
  expect(jobs.get("base:turn")).toMatchObject({ state: "pending", recovery: null })
  for (const side of ["a", "b"] as const)
    await local.runs.insertOne({
      _id: side,
      turnID: "turn",
      side,
      ...(side === "b" ? { finalTree: f.end } : {}),
      finalCommit: "e".repeat(40),
      permanentRef: "refs/battles/" + side,
    } as never)
  await local.storeArtifact({
    _id: "turn|comparison-base-to-a",
    turnID: "turn",
    kind: "patch",
    mimeType: "text/x-diff",
    encoding: "utf8",
    compression: "none",
    data: Buffer.from(f.patch),
    createdAt: new Date(),
  })
  for (const job of jobs.forTurn("turn"))
    jobs.update(job.jobID, job.epoch, {
      state: "skipped",
      reason: job.kind === "base" ? "file_too_large" : "base_skipped",
    })
  expect(jobs.get("base:turn")).toMatchObject({ state: "skipped", reason: "file_too_large" })
  await local.close()

  const recovered = await reopen(db)
  const worklist = recovered.historicalWorklist!
  const captures: BackfillStatus["captures"] = [
    { kind: "base", status: "skipped", skipReason: "file_too_large", epoch: 4 },
    { kind: "side", side: "b", status: "ready", baseTree: f.tree, epoch: 1 },
    { kind: "inputs", status: "skipped", skipReason: "base_skipped", epoch: 1 },
  ]
  let requests = 0
  try {
    const backfill = new HistoricalBackfill({
      directory,
      worklist,
      jobs: recovered.snapshotJobs!,
      deniedPathsFor: async () => [".env*"],
      transfer: {
        async backfillStatus(identity) {
          expect(identity).toEqual({
            sourceID: recovered.sourceID,
            chatID: "chat",
            turnID: "turn",
            projectID: "project",
          })
          requests++
          return { status: "eligible", captures }
        },
      },
    })
    expect(await backfill.run(signal)).toBe("done")
    expect(await backfill.run(signal)).toBe("done")
    expect(requests).toBe(1)
    expect(recovered.snapshotJobs!.get("base:turn")).toMatchObject({ state: "pending", epoch: 5 })
    expect(JSON.parse(recovered.snapshotJobs!.get("side:turn:a")!.recovery!)).toMatchObject({
      source: "backfill",
      recoveredFrom: "stored_patch",
    })
    expect(JSON.parse(recovered.snapshotJobs!.get("repo:turn")!.recovery!)).toMatchObject({ history: "commit_only" })
    expect(JSON.parse(recovered.snapshotJobs!.get("inputs:turn")!.recovery!)).toMatchObject({ preTurn: false })
    expect(JSON.parse(worklist.get("turn")!.artifacts!)["side:b"]).toEqual({ state: "remote", reason: "ready" })
    const declarations: Record<string, unknown>[] = []
    const transfer = new SnapshotTransfer({
      url: scope.destination,
      token: "test",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        if (body.action === "policy")
          return Response.json({
            enabled: true,
            inventoryVersion: 1,
            formatVersions: { archive: 1, patch: 1, repo: 1, inputs: 1, reads: 1 },
            limits: { maxFiles: 100, maxArchiveBytes: 2 ** 22, maxPatchBytes: 2 ** 22 },
            deniedPaths: [".env*"],
            partBytes: 5 * 2 ** 20,
          })
        if (body.action === "skip") return Response.json({ status: "skipped" })
        if (body.action === "begin") {
          if (body.kind === "inventory" || body.kind.endsWith("Inventory"))
            return Response.json({ status: "ready", captureID: "inventory", partBytes: 5 * 2 ** 20, parts: [] })
          expect(body.inventorySha256).toMatch(/^[0-9a-f]{64}$/)
          const job = recovered.snapshotJobs!.get(body.side ? body.kind + ":turn:" + body.side : body.kind + ":turn")!
          const bytes = await readFile(job.stagedPath!)
          if (body.kind === "side") {
            expect(bytes.toString()).toContain("edited")
            expect(bytes.toString()).not.toMatch(/PRIVATE-CANARY|\.env/)
          }
          declarations.push(body)
          return Response.json({ status: "ready", captureID: "fixture-id", partBytes: 5 * 2 ** 20, parts: [] })
        }
        throw new Error("Unexpected action " + body.action)
      },
    })
    const workers = new MigrationWorkers(directory, async () => ({ memoryBytes: 8 * 1024 ** 3, stagingBytes: 100 * 1024 ** 3, temporaryBytes: 100 * 1024 ** 3 }))
    const collector = new SnapshotCollector({
      migrationWorkers: workers,
      directory,
      jobs: recovered.snapshotJobs!,
      sourceID: recovered.sourceID,
      transfer,
      warn: () => {},
    })
    try {
      await collector.flush()
      expect(recovered.snapshotJobs!.get("side:turn:a")?.state).toBe("pending")
      const migration = new HistoricalBackfill({
        directory, worklist, jobs: recovered.snapshotJobs!, transfer, deniedPathsFor: async () => [".env*"],
        migration: { workers, packageTurn: collector.packageHistoricalTurn.bind(collector) },
      })
      for (let pass = 0; pass < 8; pass++) {
        if (await migration.run(signal) === "done") break
        await collector.flush()
      }
      expect(await migration.run(signal)).toBe("done")
      expect(recovered.snapshotJobs!.get("side:turn:a")).toMatchObject({ state: "done" })
      expect(declarations.filter((entry) => entry.side === "b")).toHaveLength(0)
      const side = declarations.find((entry) => entry.kind === "side")!
      expect(side.diagnostics).toMatchObject({
        retainedEndTree: f.end,
        appliedTree: f.end,
        recovery: { recoveredFrom: "stored_patch" },
      })
    } finally {
      await collector.close()
    }
  } finally {
    await recovered.close()
  }
})

test("honors ownership and deletion before local reads and never uses the checkout's present-day refs", async () => {
  await using project = await tmpdir()
  await using data = await tmpdir()
  const root = project.path
  const f = await fixture(root)
  const db = path.join(data.path, "db"),
    directory = path.join(data.path, "snapshots")
  const first = await connectLocalStore({ directory: db })
  expect(first.historicalWorklist).toBeUndefined()
  for (const [chat, owner] of [
    ["ours", "alice"],
    ["other", "bob"],
  ])
    await first.chats.insertOne({ _id: chat, userId: owner, repository: { projectID: "project", root } } as never)
  let index = 0
  for (const [turn, chat] of [
    ["keep", "ours"],
    ["deleted", "ours"],
    ["foreign", "other"],
  ])
    await first.turns.insertOne({
      _id: turn,
      chatID: chat,
      turnIndex: index++,
      state: "complete",
      frozenBaseSHA: f.commit,
      baseSnapshot: { canonicalHead: f.commit, tree: f.tree },
      runIDs: { a: "keep-a" },
    } as never)
  const tree = path.join(root, ".agent-duel", "worktrees", "contestant")
  const host = tree + ".git"
  await mkdir(path.dirname(tree), { recursive: true })
  git(root, "clone", "--bare", "-q", root, host)
  git(root, "--git-dir=" + host, "worktree", "add", "--detach", "-q", tree, f.commit)
  git(root, "--git-dir=" + host, "update-ref", "refs/agent-duel/start/heads/main", f.commit)
  git(root, "--git-dir=" + host, "update-ref", "refs/agent-duel/start/tags/original", f.commit)
  git(root, "tag", "added-after-battle")
  await first.runs.insertOne({ _id: "keep-a", turnID: "keep", side: "a", worktree: tree, branchAtRun: "main" } as never)
  await first.close()
  const local = await reopen(db)
  const checked: string[] = []
  let reads = 0
  try {
    const worker = new HistoricalBackfill({
      worklist: local.historicalWorklist!,
      jobs: local.snapshotJobs!,
      directory,
      deniedPathsFor: async () => {
        reads++
        return []
      },
      transfer: {
        async backfillStatus({ turnID }) {
          checked.push(turnID)
          return { status: turnID === "deleted" ? "deleted" : "eligible", captures: [] }
        },
      },
    })
    expect(await worker.run(signal)).toBe("done")
    expect(checked.sort()).toEqual(["deleted", "keep"])
    expect(reads).toBe(1)
    expect(local.snapshotJobs!.forTurn("deleted")).toHaveLength(0)
    expect(local.historicalWorklist!.get("foreign")).toBeUndefined()
    const saved = await readRepoRecord(repoSource(directory, "keep"))
    expect(saved?.refs.map((ref) => ref.name)).toEqual(["refs/heads/main", "refs/tags/original"])
    expect(JSON.parse(local.snapshotJobs!.get("repo:keep")!.recovery!)).toMatchObject({ recoveredFrom: "start_refs" })
  } finally {
    await local.close()
  }
})

test("retries a cloud outage, reuses a ready base, and cancels reconstructed jobs after offline deletion", async () => {
  await using project = await tmpdir()
  await using data = await tmpdir()
  const f = await fixture(project.path)
  const directory = path.join(data.path, "snapshots")
  const db = path.join(data.path, "db")
  const first = await connectLocalStore({ directory: db })
  await first.chats.insertOne({
    _id: "ours",
    userId: "alice",
    repository: { root: project.path, projectID: "p" },
  } as never)
  await first.turns.insertOne({
    _id: "old",
    chatID: "ours",
    turnIndex: 0,
    state: "complete",
    frozenBaseSHA: f.commit,
    baseSnapshot: { canonicalHead: f.commit, tree: f.tree },
  } as never)
  await first.close()
  let now = Date.now()
  const local = await connectLocalStore({
    directory: db,
    researchPartition: scope.partition,
    researchSnapshots: { ...scope, now: () => now },
  })
  const jobs = local.snapshotJobs!
  let allowed = false
  const worker = new HistoricalBackfill({
    directory,
    worklist: local.historicalWorklist!,
    jobs,
    deniedPathsFor: async () => [],
    transfer: {
      async backfillStatus() {
        if (!allowed) throw new Error("temporary outage")
        return { status: "eligible", captures: [{ kind: "base", status: "ready", baseTree: f.tree, epoch: 3 }] }
      },
    },
  })
  try {
    expect(await worker.run(signal)).toBe("pending")
    expect(local.historicalWorklist!.get("old")).toMatchObject({ attempts: 1, state: "pending" })
    expect(jobs.forTurn("old")).toHaveLength(0)
    now += 60_001
    allowed = true
    expect(await worker.run(signal)).toBe("done")
    expect(jobs.get("base:old")).toMatchObject({ state: "done", epoch: 3 })
  } finally {
    await local.close()
  }
  const offline = await connectLocalStore({ directory: db })
  await offline.turns.deleteOne({ _id: "old" })
  await offline.close()
  const resumed = await reopen(db)
  let calls = 0
  const collector = new SnapshotCollector({
    directory,
    jobs: resumed.snapshotJobs!,
    sourceID: resumed.sourceID,
    now: () => now,
    warn: () => {},
    transfer: new SnapshotTransfer({
      url: scope.destination,
      token: "test",
      fetch: async () => {
        calls++
        throw new Error("unexpected call")
      },
    }),
  })
  try {
    await collector.flush()
    expect(calls).toBe(0)
    expect(resumed.snapshotJobs!.get("repo:old")).toMatchObject({ state: "cancelled", reason: "turn_removed" })
    expect(resumed.snapshotJobs!.get("inputs:old")).toMatchObject({ state: "cancelled" })
  } finally {
    await collector.close()
    await resumed.close()
  }
})

test("leaves a returning owner's battle to its linked round while that round waits", async () => {
  await using project = await tmpdir()
  await using data = await tmpdir()
  const root = project.path
  const f = await fixture(root)
  const db = path.join(data.path, "db")
  const local = await reopen(db)
  const checked: string[] = []
  try {
    await local.chats.insertOne({ _id: "chat", userId: scope.accountID, repository: { projectID: "project", root } } as never)
    // Another account ran the previous round, so this owner's next battle links to it.
    await local.turns.insertOne({ _id: "bob-round", chatID: "chat", turnIndex: 0, accountId: "bob", state: "complete" } as never)
    await local.turns.insertOne({ _id: "back", chatID: "chat", turnIndex: 1, accountId: scope.accountID, state: "creating",
      frozenBaseSHA: f.commit, baseSnapshot: { tree: f.tree, permanentRef: "refs/battles/back/base" } } as never)
    await local.turns.updateOne({ _id: "back" }, { $set: { state: "complete" } })
    expect(local.snapshotJobs!.get("base:back")).toMatchObject({ state: "preparing_round_diff", linkedRound: 1 })
    local.historicalWorklist!.seed()
    const worker = new HistoricalBackfill({
      worklist: local.historicalWorklist!, jobs: local.snapshotJobs!, directory: path.join(data.path, "snapshots"),
      deniedPathsFor: async () => [],
      transfer: { async backfillStatus({ turnID }) { checked.push(turnID); return { status: "eligible", captures: [] } } },
    })
    await worker.run(signal)
    expect(checked).not.toContain("back")
    expect(local.historicalWorklist!.get("back")).toMatchObject({ state: "waiting", reason: "collection_in_progress" })
    expect(local.snapshotJobs!.forTurn("back").map((job) => job.kind)).toEqual(["base"])
  } finally {
    await local.close()
  }
})
