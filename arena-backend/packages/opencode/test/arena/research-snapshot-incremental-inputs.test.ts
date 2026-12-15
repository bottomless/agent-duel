import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { exportInputsArchive, exportReadsArchive, readArchive } from "../../src/arena/research-snapshot/inputs-archive"
import { knownInputs, makeInputsDelta, rememberInputs, supplementalEncoder, uploadedContentHashes } from "../../src/arena/research-snapshot/incremental-inputs"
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
  const policyDigest = createHash("sha256").update(JSON.stringify(["projected-kondo-year-v2", ...[...exclusions].sort()])).digest("hex")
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

test("stages workspace and external reads directly from retained hashes under a smaller physical budget", async () => {
  await using home = await tmpdir()
  const cacheDirectory = path.join(home.path, "catalog")
  const shared = randomBytes(200_000)
  const fresh = Buffer.from("new content")
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
  const retained = hash(shared)
  const added = hash(fresh)
  const policyDigest = "c".repeat(64)
  const candidate = {
    id: "d".repeat(64),
    kind: "inputs" as const,
    sha256: "e".repeat(64),
    chatID: "other",
    turnID: "donor",
    policyDigest,
    depth: 0,
  }
  const limits = { maxArchiveBytes: 4_000, maxFiles: 1000, maxPatchBytes: 4_000, deniedPaths: [".env*"] }

  for (const kind of ["inputs", "reads"] as const) {
    const source = path.join(home.path, kind)
    const bodyDir = path.join(source, kind === "inputs" ? "ignored" : "blobs")
    await mkdir(bodyDir, { recursive: true })
    const names = kind === "inputs" ? ["large.bin", "changed.txt"] : [retained, added]
    await writeFile(path.join(bodyDir, names[0]!), shared)
    await writeFile(path.join(bodyDir, names[1]!), fresh)
    if (kind === "inputs") {
      const frozen = await lstat(path.join(bodyDir, names[0]!), { bigint: true })
      await writeFile(
        path.join(source, "frozen-hashes.json"),
        JSON.stringify({
          [names[0]!]: {
            sha256: retained,
            dev: String(frozen.dev),
            ino: String(frozen.ino),
            size: Number(frozen.size),
            mtimeNs: String(frozen.mtimeNs),
            ctimeNs: String(frozen.ctimeNs),
          },
        }),
      )
      await writeFile(path.join(bodyDir, ".env"), "excluded")
      await writeFile(
        path.join(source, "frozen.json"),
        JSON.stringify({
          format: "agent-duel-frozen-inputs",
          formatVersion: 1,
          frozenAt: "today",
          roots: [...names, ".env"].map((path) => ({ path, type: "file", method: "copy" })),
          omitted: [],
          notStaged: [],
          recovery: { kind: "historical", verification: "unverified", collectedAt: "today" },
        }),
      )
    } else {
      await writeFile(
        path.join(source, "log.jsonl"),
        [retained, added]
          .map((sha256) => JSON.stringify({ event: "read", at: "today", path: "input/any", sha256 }))
          .join("\n"),
      )
    }
    const destination = path.join(source, "full")
    const job = {
      partition: "p",
      accountID: "a",
      destination: "https://plane",
      turnID: kind,
      chatID: "new",
      kind,
      side: kind === "reads" ? "a" : null,
    } as SnapshotJob
    const lookup: string[][] = []
    const base = {
      job,
      output: destination + ".delta",
      cacheDirectory,
      limits,
      policyDigest,
      candidates: [],
      findContents: async (hashes: string[]) => {
        lookup.push(hashes)
        return { matches: [{ sha256: retained, candidate }] }
      },
    }
    const encoder = supplementalEncoder(base)
    const input = { source, destination, limits, engine: {}, encoder, baseTree: "a".repeat(40), side: "a" as const }
    const stage = kind === "inputs" ? exportInputsArchive : exportReadsArchive
    const staged = await stage(input)
    expect(staged.delta?.dependencies).toEqual([candidate.id])
    expect(staged.bytes).toBeLessThan(limits.maxArchiveBytes)
    expect((await readdir(source)).includes("full")).toBe(false)
    expect(lookup.flat().sort()).toEqual([retained, added].sort())
    const entries = new Map<string, Buffer>()
    for await (const entry of readArchive(staged.path)) {
      const chunks: Buffer[] = []
      for await (const chunk of entry.body) chunks.push(chunk)
      entries.set(entry.path.toString(), Buffer.concat(chunks))
    }
    expect([...entries.keys()].filter((path) => path.startsWith("objects/"))).toEqual(["objects/" + added])
    expect(entries.get("objects/" + added)).toEqual(fresh)
    expect(JSON.parse(entries.get("agent-duel-inputs-delta.json")!.toString()).logical).not.toHaveProperty("sha256")
    const meta = JSON.parse(entries.get("logical/meta")!.toString())
    expect(meta.format).toBe(kind === "inputs" ? "agent-duel-staged-inputs" : "agent-duel-external-reads")
    if (kind === "inputs") {
      expect(JSON.parse(entries.get("logical/trailer")!.toString()).contentDigest).toBe(staged.delta?.contentDigest)
      expect(meta.omitted).toContainEqual({ path: ".env", reason: "denied_path" })
      expect(entries.get("logical/meta")!.toString()).not.toContain("mtimeNs")
    }
    const accepted = {
      ...job,
      stagedPath: staged.path,
      stagedSha256: staged.sha256,
      stagedMeta: JSON.stringify({ transport: { lazy: true, ...staged.delta!.transport } }),
    }
    // Simulate cache eviction while the staged recipe waits for a connection.
    await rm(cacheDirectory, { recursive: true })
    expect(await uploadedContentHashes({ job: accepted, fullPath: destination, cacheDirectory })).toEqual(
      [retained, added].sort(),
    )

    const emptyCatalog = supplementalEncoder({
      ...base,
      hasContentCatalog: false,
      findContents: async () => {
        throw new Error("unexpected lookup")
      },
    })
    await expect(stage({ ...input, encoder: emptyCatalog })).rejects.toThrow("compressed bytes")
    expect((await readdir(source)).some((file) => file.endsWith(".partial"))).toBe(false)
    const full = await stage({ ...input, encoder: emptyCatalog, limits: { ...limits, maxArchiveBytes: 1_000_000 } })
    expect(full.delta).toBeUndefined()
    expect(full.bytes).toBeGreaterThan(limits.maxArchiveBytes)
    // For a first checkpoint the encoder indexed the same stream; no reread is needed to advertise it.
    await rm(full.path)
    expect(
      await uploadedContentHashes({
        job: { ...job, stagedPath: full.path, stagedSha256: full.sha256 },
        fullPath: full.path,
        cacheDirectory,
      }),
    ).toEqual([retained, added].sort())
  }
})

test("prefers a cheaper full checkpoint for a small file and disqualifies stale recovered hashes", async () => {
  await using home = await tmpdir()
  const source = home.path
  const held = path.join(source, "ignored", "x")
  await mkdir(path.dirname(held))
  await writeFile(held, "x")
  const stats = await lstat(held, { bigint: true })
  const old = createHash("sha256").update("x").digest("hex")
  await writeFile(
    path.join(source, "frozen-hashes.json"),
    JSON.stringify({
      x: {
        sha256: old,
        dev: String(stats.dev),
        ino: String(stats.ino),
        size: Number(stats.size),
        mtimeNs: String(stats.mtimeNs),
        ctimeNs: String(stats.ctimeNs),
      },
    }),
  )
  await writeFile(
    path.join(source, "frozen.json"),
    JSON.stringify({
      format: "agent-duel-frozen-inputs",
      formatVersion: 1,
      frozenAt: "today",
      roots: [{ path: "x", type: "file", method: "copy" }],
      omitted: [],
      notStaged: [],
      recovery: { kind: "historical", verification: "unverified", collectedAt: "today" },
    }),
  )
  // Same size, new inode: replay must use the current frozen bytes if its earlier identity no longer matches.
  await rm(held)
  await writeFile(held, "y")
  const updated = createHash("sha256").update("y").digest("hex")
  const limits = { maxArchiveBytes: 300_000, maxFiles: 100, maxPatchBytes: 300_000, deniedPaths: [] }
  const destination = path.join(source, "result")
  const params = { source, destination, limits, baseTree: "a".repeat(40), engine: {} }
  const bare = await exportInputsArchive(params)
  await rm(destination)
  const requests: string[][] = []
  const policyDigest = "4".repeat(64)
  const donor = {
    id: "2".repeat(64),
    sha256: "3".repeat(64),
    kind: "reads" as const,
    side: "b" as const,
    turnID: "another",
    chatID: "chat",
    policyDigest,
    depth: 0,
  }
  for (const cap of [limits.maxArchiveBytes, bare.bytes]) {
    const physical = { ...limits, maxArchiveBytes: cap }
    const encoder = supplementalEncoder({
      job: {
        kind: "inputs",
        side: null,
        turnID: "new",
        partition: "p",
        accountID: "a",
        destination: "https://plane",
      } as SnapshotJob,
      limits: physical,
      output: destination + ".delta",
      cacheDirectory: path.join(source, "cache"),
      candidates: [],
      policyDigest,
      findContents: async (hashes) => {
        requests.push(hashes)
        return { matches: [{ sha256: updated, candidate: donor }] }
      },
    })
    const staged = await exportInputsArchive({ ...params, limits: physical, encoder })
    expect(staged.delta).toBeUndefined()
    expect(staged.sha256).toBe(bare.sha256)
    expect((await readdir(source)).includes("result.delta")).toBe(false)
  }
  expect(requests).toEqual([[updated], [updated]])
})

test("an unrelated account catalog probes historical digests before opening multi-gigabyte files", async () => {
  await using home = await tmpdir()
  const size = 3 * 1024 ** 3
  // No bytes or files exist at these paths. Reading any of them before lookup would prevent
  // the request. The physical full writer independently streams and bounds the fallback.
  const entries = Array.from({ length: 16 }, (_, index) => ({
    kind: "file" as const,
    path: "payload-" + index,
    absolute: path.join(home.path, "absent-" + index),
    size,
    mode: "100644",
  }))
  const historicalHints = new Map(entries.map((e) => [e.path, createHash("sha256").update(e.path).digest("hex")]))
  const hashes = new Map<string, string>()
  const queries: string[][] = []
  const encoder = supplementalEncoder({
    job: {
      kind: "inputs",
      side: null,
      turnID: "test",
      partition: "p",
      accountID: "a",
      destination: "https://plane",
    } as SnapshotJob,
    cacheDirectory: home.path,
    output: path.join(home.path, "delta"),
    policyDigest: "f".repeat(64),
    candidates: [],
    hasContentCatalog: true,
    limits: { maxArchiveBytes: 16_000, maxFiles: 1000, maxPatchBytes: 16_000, deniedPaths: [] },
    findContents: async (hashes) => {
      queries.push(hashes)
      return { matches: [] }
    },
  })
  const layout = { kind: "inputs" as const, meta: { bytes: entries.length * size }, entries, historicalHints, hashes }
  // Two staging jobs in the same process may produce the same local content index.
  expect(await Promise.all([encoder.delta(layout), encoder.delta(layout)])).toEqual([undefined, undefined])
  expect(queries.map(page => page.sort())).toEqual(Array(2).fill([...historicalHints.values()].sort()))
  expect(hashes.size).toBe(0)
})

test("a matched historical hint is verified against the frozen file before selecting its donor", async () => {
  await using home = await tmpdir()
  const bytes = Buffer.from("current")
  const actual = createHash("sha256").update(bytes).digest("hex")
  const hint = createHash("sha256").update("earlier").digest("hex")
  const file = path.join(home.path, "local")
  await writeFile(file, bytes)
  const queries: string[][] = []
  const policyDigest = "f".repeat(64)
  const donor = {
    id: "a".repeat(64),
    kind: "inputs" as const,
    turnID: "donor",
    chatID: "other",
    depth: 0,
    policyDigest,
    sha256: "b".repeat(64),
  }
  const encoder = supplementalEncoder({
    job: {
      kind: "inputs",
      side: null,
      turnID: "test",
      partition: "p",
      accountID: "a",
      destination: "https://plane",
    } as SnapshotJob,
    cacheDirectory: home.path,
    output: path.join(home.path, "delta"),
    policyDigest,
    candidates: [],
    hasContentCatalog: true,
    limits: { maxArchiveBytes: 16_000, maxFiles: 1000, maxPatchBytes: 16_000, deniedPaths: [] },
    findContents: async (hashes) => {
      queries.push(hashes)
      return { matches: hashes.includes(hint) ? [{ candidate: donor, sha256: hint }] : [] }
    },
  })
  const hashes = new Map<string, string>()
  expect(
    await encoder.delta({
      kind: "inputs",
      meta: { bytes: bytes.length },
      entries: [{ path: "file", absolute: file, size: bytes.length, kind: "file", mode: "100644" }],
      historicalHints: new Map([["file", hint]]),
      hashes,
    }),
  ).toBeUndefined()
  expect(queries).toEqual([[hint], [actual]])
  expect(hashes.get("file")).toBe(actual)
})
