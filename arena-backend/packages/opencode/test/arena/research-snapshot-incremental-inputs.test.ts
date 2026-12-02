import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { exportInputsArchive, readArchive } from "../../src/arena/research-snapshot/inputs-archive"
import { knownInputs, makeInputsDelta, rememberInputs } from "../../src/arena/research-snapshot/incremental-inputs"
import { connectLocalStore } from "../../src/arena/local-store"
import { SnapshotCollector } from "../../src/arena/research-snapshot/collector"
import { SnapshotTransfer } from "../../src/arena/research-snapshot/transfer"
import { effectiveLimits } from "../../src/arena/research-snapshot/policy"
import { baseJobID, inputsJobID, type SnapshotJob } from "../../src/arena/research-snapshot/jobs"

test("reuses renamed ignored files across chats in the account, while preserving new files and deletions", async () => {
  await using home = await tmpdir()
  const retained = randomBytes(72_000)
  const fresh = randomBytes(5_000)
  const removed = randomBytes(8_000)
  const limits = { maxArchiveBytes: 500_000, maxFiles: 100, maxPatchBytes: 500_000, deniedPaths: [".env*"] }
  const cacheDirectory = path.join(home.path, "indexes")
  async function stage(turnID: string, files: Record<string, Buffer>) {
    const source = path.join(home.path, turnID)
    const folder = path.join(source, "ignored")
    await mkdir(folder, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(folder, name), bytes)
    await writeFile(path.join(source, "frozen.json"), JSON.stringify({
      format: "agent-duel-frozen-inputs", formatVersion: 1, frozenAt: "2026-01-01",
      roots: Object.keys(files).map(path => ({ path, type: "file", method: "copy" })), omitted: [], notStaged: [],
    }))
    const baseTree = "a".repeat(40)
    const fullPath = path.join(source, "full.tar.zst")
    const full = await exportInputsArchive({ source, destination: fullPath, baseTree, limits, engine: {} })
    const job = { kind: "inputs", accountID: "a", destination: "https://control.example", partition: "a", side: null,
      turnID, chatID: "chat-" + turnID, stagedPath: fullPath, stagedSha256: full.sha256 } as SnapshotJob
    return { job, fullPath, fullMeta: full.diagnostics, cacheDirectory, limits, sha256: full.sha256 }
  }
  const first = await stage("first", { old: retained, removed })
  const next = await stage("next", { renamed: retained, addition: fresh, empty: Buffer.alloc(0) })
  const id = "a".repeat(64)
  await rememberInputs({ ...first, objectID: id })
  expect(await knownInputs(next)).toEqual([id])
  expect(await knownInputs({ ...next, job: { ...next.job, accountID: "another" } })).toEqual([])
  const output = path.join(home.path, "delta")
  const candidate = { id, kind: "inputs" as const, turnID: "first", chatID: "chat-first", depth: 0, sha256: first.sha256 }
  const produced = await makeInputsDelta({ ...next, output, fullMeta: { ...next.fullMeta }, candidates: [candidate] })
  expect(produced?.dependencies).toEqual([id])
  expect((await readFile(output)).length).toBeLessThan((await readFile(next.fullPath)).length / 2)
  const inline: Buffer[] = []
  for await (const entry of readArchive(output)) {
    for await (const chunk of entry.body) if (entry.path.toString().startsWith("objects/")) inline.push(chunk)
  }
  expect(Buffer.concat(inline)).toEqual(fresh)

  const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex")
  const policyDigest = "8".repeat(64)
  const remote = { ...candidate, id: "b".repeat(64), turnID: "remote", chatID: "another-chat", policyDigest, kind: "reads" as const, side: "a" as const }
  const queries: string[][] = []
  const mixed = await makeInputsDelta({ ...next, output, fullMeta: { ...next.fullMeta, policyDigest }, candidates: [candidate],
    findContents: async hashes => {
      queries.push(hashes)
      return { matches: [{ sha256: digest(fresh), candidate: remote }] }
    },
  })
  expect(queries).toEqual([[digest(fresh)]])
  expect(mixed?.dependencies).toEqual([id, remote.id])
  const references: string[] = []
  for await (const entry of readArchive(output)) {
    for await (const chunk of entry.body) if (entry.path.toString().startsWith("sources/")) references.push(chunk.toString())
  }
  expect(references.join("")).toContain(digest(fresh) + ' 1 "@sha256"')
  expect(references.join("")).toContain(digest(retained) + ' 0 "ignored/old"')

  const remoteOnly = { ...next, candidates: [], output, fullMeta: { ...next.fullMeta, policyDigest } }
  expect((await makeInputsDelta({ ...remoteOnly, findContents: async () => ({ matches: [{ sha256: digest(retained), candidate: remote }] }) }))?.dependencies).toEqual([remote.id])
  expect(await makeInputsDelta({ ...remoteOnly, findContents: async () => ({ matches: [
    { sha256: digest(retained), candidate: { ...remote, policyDigest: "3".repeat(64) } },
    { sha256: digest(removed), candidate: remote },
  ] }) })).toBeUndefined()
})

test("accepted input catalogs resume on the next digest page after a desktop restart", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "snapshots")
  const scope = { partition: "test", accountID: "a", destination: "https://plane.example", exportDelayMs: 0 }
  const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
  const jobs = local.snapshotJobs!
  const tree = "1".repeat(40)
  const now = Date.now()
  let clock = now
  const limits = { maxArchiveBytes: 5_000_000, maxFiles: 1000, maxPatchBytes: 1_000_000, deniedPaths: [] }
  const policy = { enabled: true, incrementalVersion: 1 as const, formatVersions: { archive: 1, patch: 1, inputs: 1 }, limits }
  const exclusions = effectiveLimits(policy, [])!.deniedPaths
  const policyDigest = createHash("sha256").update(JSON.stringify(["projected-v1", ...[...exclusions].sort()])).digest("hex")
  const captureObject = "d".repeat(64)
  const pages: { page: number; hashes: string[] }[] = []
  const expectedHashes: string[] = []
  let begins = 0
  const transfer = new SnapshotTransfer({ url: scope.destination, token: "test", fetch: async (_url, init) => {
    const body = JSON.parse(String(init.body))
    if (body.action === "policy") return Response.json(policy)
    if (body.action === "begin") {
      begins++
      return Response.json({ status: "ready", captureID: "ready", objectID: captureObject, parts: [], partBytes: 1024 })
    }
    expect(body.action).toBe("indexContents")
    expect(body.objectID).toBe(captureObject)
    expect(body.sourceID).toBe(local.sourceID)
    expect(body.turnID).toBe("t")
    expect(body.kind).toBe("inputs")
    expect(body).not.toHaveProperty("paths")
    pages.push({ page: body.page, hashes: body.hashes })
    if (pages.length === 2) return Response.json({ code: "unavailable" }, { status: 503 })
    return Response.json({ indexed: true })
  } })
  const worker = () => new SnapshotCollector({ jobs, sourceID: local.sourceID, transfer, directory, now: () => clock, warn() {} })
  let collector: SnapshotCollector | undefined
  try {
    await local.chats.insertOne({ _id: "c", userId: "a", repository: { projectID: "p", root: home.path } } as never)
    await local.turns.insertOne({ _id: "t", chatID: "c", state: "creating", frozenBaseSHA: tree, baseSnapshot: { tree, permanentRef: "refs/test/base" } } as never)
    const base = jobs.get(baseJobID("t"))!
    jobs.update(base.jobID, base.epoch, { state: "done" })
    expect(jobs.admitFrozen("inputs", "t")).toBe(true)
    const job = jobs.get(inputsJobID("t"))!
    const source = path.join(home.path, "frozen")
    await mkdir(path.join(source, "ignored"), { recursive: true })
    const roots = []
    for (let i = 0; i < 257; i++) {
      const name = "input-" + i
      roots.push({ path: name, type: "file", method: "copy" })
      await writeFile(path.join(source, "ignored", name), name)
      expectedHashes.push(createHash("sha256").update(name).digest("hex"))
    }
    await writeFile(path.join(source, "frozen.json"), JSON.stringify({ format: "agent-duel-frozen-inputs", formatVersion: 1, frozenAt: "2026-01-01", roots, omitted: [], notStaged: [] }))
    const destination = path.join(directory, "staging", "inputs")
    await mkdir(path.dirname(destination), { recursive: true })
    const full = await exportInputsArchive({ source, destination, baseTree: tree, limits, engine: {} })
    jobs.update(job.jobID, job.epoch, { state: "staged", stagedPath: full.path, stagedSha256: full.sha256, stagedBytes: full.bytes,
      stagedMeta: JSON.stringify({ ...full.diagnostics, policyDigest }), nextAttempt: now })
    collector = worker()
    await collector.flush()
    await collector.close()
    expect(pages.map(p => p.page)).toEqual([0, 1])
    expect(JSON.parse(jobs.get(job.jobID)!.stagedMeta!).contentIndex).toEqual({ objectID: captureObject, page: 1, failures: 1 })
    clock += 10_000
    collector = worker()
    await collector.flush()
    expect(jobs.get(job.jobID)?.state).toBe("done")
    expect(begins).toBe(1)
    expect(pages.map(p => p.page)).toEqual([0, 1, 1])
    expect(pages[1]).toEqual(pages[2])
    expect(pages[0]!.hashes).toHaveLength(256)
    expect([...pages[0]!.hashes, ...pages[2]!.hashes]).toEqual(expectedHashes.sort())
  } finally {
    await collector?.close()
    await local.close()
  }
}, 30_000)
