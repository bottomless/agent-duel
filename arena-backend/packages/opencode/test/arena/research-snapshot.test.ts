import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { connectLocalStore } from "../../src/arena/local-store"
import { exportTreeArchive } from "../../src/arena/research-snapshot/archive"
import { applyInIsolation, exportSidePatch } from "../../src/arena/research-snapshot/patch"
import { CLASSIFIER_MODEL, inventoryDigest, type Inventory } from "../../src/arena/research-snapshot/classification"
import { inputsSource, FROZEN_RECORD_NAME, FROZEN_TREE_DIRNAME } from "../../src/arena/research-snapshot/inputs-archive"
import { SnapshotCollector } from "../../src/arena/research-snapshot/collector"
import { SnapshotTransfer, allowedUploadURL } from "../../src/arena/research-snapshot/transfer"
import { baseJobID, sideJobID } from "../../src/arena/research-snapshot/jobs"
import { deniedPathMatcher, effectiveLimits, readSnapshotSettings, type EffectiveLimits } from "../../src/arena/research-snapshot/policy"
import { tmpdir } from "../../../core/test/fixture/tmpdir"

const limits: EffectiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 10_000,
  maxPatchBytes: 16 * 1024 * 1024,
  deniedPaths: [".env", "*.pem"],
}

// An isolated Git: no system or global configuration can change what these fixtures contain.
function git(cwd: string, args: string[], stdin?: Uint8Array) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: stdin ?? "ignore",
    env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function blob(cwd: string, bytes: Buffer | string) {
  return git(cwd, ["hash-object", "-w", "--stdin"], Buffer.from(bytes))
}

type Entry = { mode: string; type: "blob" | "tree" | "commit"; oid: string; name: Buffer | string }

function mktree(cwd: string, entries: Entry[]) {
  const input = Buffer.concat(
    entries.map((entry) =>
      Buffer.concat([Buffer.from(`${entry.mode} ${entry.type} ${entry.oid}\t`), Buffer.from(entry.name), Buffer.from([0])]),
    ),
  )
  return git(cwd, ["mktree", "-z", "--missing"], input)
}

function sha1(type: string, bytes: Buffer) {
  return createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest("hex")
}

interface TarEntry {
  path: Buffer
  type: string
  link?: Buffer
  mode?: string
  oid?: string
  data: Buffer
}

/** A minimal pax reader written for this test, independent of the exporter. */
function readTar(archive: Buffer) {
  const entries: TarEntry[] = []
  let offset = 0
  let pax = new Map<string, Buffer>()
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const size = Number.parseInt(block.subarray(124, 136).toString("latin1").replace(/\0.*$/, ""), 8)
    const type = String.fromCharCode(block[156]!)
    const data = archive.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === "x") {
      pax = new Map()
      let cursor = 0
      while (cursor < data.length) {
        const space = data.indexOf(0x20, cursor)
        const length = Number(data.subarray(cursor, space).toString("latin1"))
        const record = data.subarray(space + 1, cursor + length - 1)
        const equals = record.indexOf(0x3d)
        pax.set(record.subarray(0, equals).toString("latin1"), Buffer.from(record.subarray(equals + 1)))
        cursor += length
      }
      continue
    }
    const name = block.subarray(0, 100)
    entries.push({
      path: pax.get("path") ?? Buffer.from(name.subarray(0, name.indexOf(0) < 0 ? 100 : name.indexOf(0))),
      type,
      link: pax.get("linkpath"),
      mode: pax.get("AGENTDUEL.mode")?.toString("latin1"),
      oid: pax.get("AGENTDUEL.oid")?.toString("latin1"),
      data: Buffer.from(data),
    })
    pax = new Map()
  }
  return entries
}

/** Rebuilds the root tree ID from archive entries alone. */
function rebuildTree(entries: TarEntry[]) {
  const children = new Map<string, { name: Buffer; mode: string; entry: TarEntry }[]>()
  for (const entry of entries) {
    if (!entry.path.subarray(0, 5).equals(Buffer.from("tree/"))) continue
    const relative = entry.path.subarray(5)
    const slash = relative.lastIndexOf(0x2f)
    const parent = slash < 0 ? "" : relative.subarray(0, slash).toString("latin1")
    const name = slash < 0 ? relative : relative.subarray(slash + 1)
    children.set(parent, [...(children.get(parent) ?? []), { name: Buffer.from(name), mode: entry.mode!, entry }])
  }
  const tree = (directory: string): string => {
    const body = Buffer.concat(
      (children.get(directory) ?? []).map((child) => {
        const kind = Number.parseInt(child.mode, 8) & 0o170000
        const own = directory ? `${directory}/${child.name.toString("latin1")}` : child.name.toString("latin1")
        const oid =
          kind === 0o040000
            ? tree(own)
            : kind === 0o160000
              ? child.entry.oid!
              : sha1("blob", kind === 0o120000 ? child.entry.link! : child.entry.data)
        return Buffer.concat([Buffer.from(`${child.mode} `), child.name, Buffer.from([0]), Buffer.from(oid, "hex")])
      }),
    )
    return sha1("tree", body)
  }
  return tree("")
}

async function fixtureRepository() {
  const dir = await tmpdir()
  const root = dir.path
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "Fixture"])
  git(root, ["config", "user.email", "fixture@localhost"])
  const binary = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13])
  const files = {
    readme: blob(root, "hello\n"),
    script: blob(root, "#!/bin/sh\necho hi\n"),
    binary: blob(root, binary),
    target: blob(root, "README.md"),
    ignored: blob(root, "tracked but ignored\n"),
    gitignore: blob(root, "build/\ntracked.log\n"),
    attributes: blob(root, "*.txt filter=lfs\nsecret export-ignore\nversion export-subst\n"),
    upper: blob(root, "upper\n"),
  }
  const nested = mktree(root, [
    { mode: "100644", type: "blob", oid: files.binary, name: "data.bin" },
    { mode: "100755", type: "blob", oid: files.script, name: "run.sh" },
  ])
  const submodule = "1".repeat(40)
  const tree = mktree(root, [
    { mode: "100644", type: "blob", oid: files.attributes, name: ".gitattributes" },
    { mode: "100644", type: "blob", oid: files.gitignore, name: ".gitignore" },
    { mode: "100644", type: "blob", oid: files.readme, name: "README.md" },
    { mode: "100644", type: "blob", oid: files.upper, name: "readme.md" },
    { mode: "120000", type: "blob", oid: files.target, name: "link" },
    { mode: "040000", type: "tree", oid: nested, name: "nested" },
    { mode: "160000", type: "commit", oid: submodule, name: "sub" },
    { mode: "100644", type: "blob", oid: files.ignored, name: "tracked.log" },
    { mode: "100644", type: "blob", oid: files.readme, name: Buffer.from([0x6e, 0xe9, 0x2e, 0x74, 0x78, 0x74]) },
  ])
  return { dir, root, tree, files, binary, nested, submodule }
}

describe("research snapshot archive", () => {
  test("stores the frozen tree verbatim and rebuilds its ID from the archive alone", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const destination = path.join(fixture.root, "..", `archive-${Date.now()}.tar.zst`)
    const staged = await exportTreeArchive({
      repository: { root: fixture.root },
      tree: fixture.tree,
      limits,
      destination,
      engine: { agentDuelVersion: "test" },
    })
    const archive = await readFile(destination)
    expect(staged.bytes).toBe(archive.length)
    expect(staged.sha256).toBe(createHash("sha256").update(archive).digest("hex"))
    const entries = readTar(zstdDecompressSync(archive))
    expect(entries[0]!.path.toString()).toBe("agent-duel-snapshot.json")
    expect(JSON.parse(entries[0]!.data.toString()).tree).toBe(fixture.tree)
    const byPath = new Map(entries.map((entry) => [entry.path.toString("latin1"), entry]))
    // The expected contents are written out here, not read back from Git.
    expect(byPath.get("tree/README.md")!.data.toString()).toBe("hello\n")
    expect(byPath.get("tree/readme.md")!.data.toString()).toBe("upper\n")
    expect(byPath.get("tree/tracked.log")!.data.toString()).toBe("tracked but ignored\n")
    expect(byPath.get("tree/nested/data.bin")!.data.equals(fixture.binary)).toBe(true)
    expect(byPath.get("tree/nested/run.sh")!.mode).toBe("100755")
    expect(byPath.get("tree/link")!.type).toBe("2")
    expect(byPath.get("tree/link")!.link!.toString()).toBe("README.md")
    expect(byPath.get("tree/sub")!.mode).toBe("160000")
    expect(byPath.get("tree/sub")!.oid).toBe(fixture.submodule)
    expect(byPath.get("tree/.gitattributes")!.data.toString()).toContain("export-ignore")
    expect(byPath.has(Buffer.from([...Buffer.from("tree/"), 0x6e, 0xe9, 0x2e, 0x74, 0x78, 0x74]).toString("latin1"))).toBe(
      true,
    )
    expect(rebuildTree(entries)).toBe(fixture.tree)
    expect(staged.diagnostics).toMatchObject({
      gitlinks: 1,
      symlinks: 1,
      executables: 1,
      checkoutFilters: true,
      exportAttributes: true,
      caseCollisions: 1,
      nonUtf8Paths: 1,
    })
  })

  test("a compressible tree above one GiB and files above 25 MiB fit the stored archive budget", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const size = 26 * 1024 * 1024
    const oid = blob(fixture.root, Buffer.alloc(size, 1))
    const tree = mktree(fixture.root, Array.from({ length: 40 }, (_, i) => ({
      name: `file-${i}`, mode: "100644", type: "blob" as const, oid,
    })))
    const archive = await exportTreeArchive({ repository: { root: fixture.root }, tree, limits,
      destination: path.join(fixture.root, "large.tar.zst"), engine: {} })
    expect(archive.diagnostics.totalBytes).toBe(40 * size)
    expect(archive.diagnostics.retainedBaseTree).toBe(tree)
    expect(archive.bytes).toBeLessThan(limits.maxArchiveBytes)
  }, 60_000)

  test("an excluded environment file leaves the rest of the archive verifiable", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const allowed = { mode: "100644", type: "blob" as const, oid: fixture.files.readme, name: "ok.txt" }
    const tree = mktree(fixture.root, [
      { mode: "100644", type: "blob", oid: blob(fixture.root, "sensitive fixture value"), name: ".env" }, allowed,
    ])
    const archive = await exportTreeArchive({ repository: { root: fixture.root }, tree, limits,
      destination: path.join(fixture.root, "filtered.tar.zst"), engine: {} })
    expect(archive.diagnostics.retainedBaseTree).toBe(mktree(fixture.root, [allowed]))
    const plain = zstdDecompressSync(await readFile(archive.path))
    expect(plain.includes(Buffer.from("sensitive fixture value"))).toBe(false)
    expect(readTar(plain).map(entry => entry.path.toString())).toEqual(["agent-duel-snapshot.json", "tree/ok.txt"])
  })

  test("denied path patterns match like gitignore and ignore case", () => {
    const denied = deniedPathMatcher([".env", ".env.*", "*.pem", "config/secrets/**"])
    expect(denied(".env")).toBeTruthy()
    expect(denied("app/.ENV")).toBeTruthy()
    expect(denied("app/.env.local")).toBeTruthy()
    expect(denied("keys/server.pem")).toBeTruthy()
    expect(denied("config/secrets/a/b")).toBeTruthy()
    expect(denied("src/environment.ts")).toBeUndefined()
    expect(denied("other/config/secrets/a")).toBeUndefined()
  })
})

describe("research snapshot patches", () => {
  test("round-trips a binary change, deletion, mode change, symlink and gitlink to the ending tree", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const changedBinary = blob(fixture.root, Buffer.from([9, 0, 8, 0, 7, 255]))
    const nested = mktree(fixture.root, [
      { mode: "100644", type: "blob", oid: changedBinary, name: "data.bin" },
      { mode: "100644", type: "blob", oid: fixture.files.script, name: "run.sh" },
    ])
    const end = mktree(fixture.root, [
      { mode: "100644", type: "blob", oid: fixture.files.attributes, name: ".gitattributes" },
      { mode: "100644", type: "blob", oid: fixture.files.gitignore, name: ".gitignore" },
      { mode: "100755", type: "blob", oid: fixture.files.readme, name: "README.md" },
      { mode: "120000", type: "blob", oid: blob(fixture.root, "nested/run.sh"), name: "link" },
      { mode: "040000", type: "tree", oid: nested, name: "nested" },
      { mode: "160000", type: "commit", oid: "2".repeat(40), name: "sub" },
      { mode: "100644", type: "blob", oid: blob(fixture.root, "new\n"), name: "added.txt" },
    ])
    const destination = path.join(fixture.root, "..", `side-${Date.now()}.patch`)
    const staged = await exportSidePatch({
      repository: { root: fixture.root },
      baseTree: fixture.tree,
      endTree: end,
      limits,
      destination,
    })
    expect(staged.appliedTree).toBe(end)
    expect(staged.summary.binaryFiles).toBeGreaterThanOrEqual(1)
    expect(staged.summary.deletedFiles).toBeGreaterThanOrEqual(2)
    expect(staged.summary.modeChanges).toBeGreaterThanOrEqual(2)
    expect(staged.summary.gitlinks).toBe(1)
    const bytes = await readFile(destination)
    expect(staged.sha256).toBe(createHash("sha256").update(bytes).digest("hex"))

    // A truncated patch must never reproduce the ending tree.
    const truncated = path.join(fixture.root, "..", `truncated-${Date.now()}.patch`)
    await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length * 0.6)))
    const applied = await applyInIsolation({
      repository: { root: fixture.root },
      baseTree: fixture.tree,
      patchFile: truncated,
      empty: false,
    }).catch(() => undefined)
    expect(applied).not.toBe(end)
  })

  test("an unchanged side is an empty patch that still verifies", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const staged = await exportSidePatch({
      repository: { root: fixture.root },
      baseTree: fixture.tree,
      endTree: fixture.tree,
      limits,
      destination: path.join(fixture.root, "..", `empty-${Date.now()}.patch`),
    })
    expect(staged.bytes).toBe(0)
    expect(staged.appliedTree).toBe(fixture.tree)
  })

  test("a patch for a deleted environment file contains only permitted changes", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const old = blob(fixture.root, "SECRET-CANARY")
    const baseTree = mktree(fixture.root, [{ mode: "100644", type: "blob", oid: old, name: ".env" }])
    const endTree = mktree(fixture.root, [{ mode: "100644", type: "blob", oid: blob(fixture.root, "public"), name: "notes" }])
    const patch = await exportSidePatch({
      repository: { root: fixture.root }, baseTree, endTree, limits,
      destination: path.join(fixture.root, "visible.patch"),
    })
    expect(patch.summary.retainedBaseTree).toBe(mktree(fixture.root, []))
    expect(patch.appliedTree).toBe(endTree)
    expect(await readFile(patch.path, "utf8")).not.toMatch(/SECRET-CANARY|\.env/)
  })
})

describe("research snapshot jobs", () => {
  async function store(input: { hosted: boolean }) {
    const home = await tmpdir()
    const local = await connectLocalStore({
      directory: path.join(home.path, "arena"),
      ...(input.hosted
        ? {
            researchPartition: "partition-a",
            researchSnapshots: {
              partition: "partition-a",
              accountID: "account-a",
              destination: "http://127.0.0.1:8790",
              exportDelayMs: 0,
            },
          }
        : {}),
    })
    return { home, local }
  }

  async function admit(local: Awaited<ReturnType<typeof store>>["local"], root: string, userId = "account-a") {
    await local.chats.insertOne({
      _id: "chat-1",
      userId,
      repository: { projectID: "project-1", root },
      canonicalCheckout: { root, commonGitDir: path.join(root, ".git") },
    } as never)
    await local.turns.insertOne({
      _id: "turn-1",
      chatID: "chat-1",
      turnIndex: 0,
      state: "creating",
      frozenBaseSHA: "a".repeat(40),
      baseSnapshot: { canonicalHead: "a".repeat(40), tree: "b".repeat(40), indexTree: "c".repeat(40), permanentRef: "refs/battles/x/turn-0/base" },
      build: { agentDuelVersion: "test" },
    } as never)
  }

  test("legacy project entries only add path exclusions and a local retention override", async () => {
    await using home = await tmpdir()
    const file = path.join(home.path, "pilot.json")
    const settings = { projects: [{ root: home.path, deniedPaths: ["private/**"] }], localExpiryDays: 2 }
    await writeFile(file, JSON.stringify(settings))
    const local = readSnapshotSettings(file)!
    expect(local.deniedPathsFor(home.path)).toEqual(["private/**"])
    expect(local.deniedPathsFor(path.join(home.path, "unlisted"))).toEqual([])
    expect(local.localExpiryMs).toBe(2 * 24 * 60 * 60_000)
  })

  test("admits a hosted turn without project configuration in its write transaction and follows finalized sides", async () => {
    const project = await tmpdir()
    await using _project = project
    const { home, local } = await store({ hosted: true })
    await using _home = home
    try {
      await admit(local, project.path)
      const base = local.snapshotJobs!.get(baseJobID("turn-1"))!
      expect(base).toMatchObject({ state: "pending", baseTree: "b".repeat(40), anchorRef: "refs/battles/x/turn-0/base" })
      const run = {
        _id: "run-a",
        turnID: "turn-1",
        side: "a",
        runState: "stopped",
        finalTree: "d".repeat(40),
        finalCommit: "e".repeat(40),
        permanentRef: "refs/battles/x/turn-0/a",
        refVerifiedAt: new Date(),
      }
      await local.runs.insertOne(run as never)
      expect(local.snapshotJobs!.get(sideJobID("turn-1", "a"))).toMatchObject({ endTree: "d".repeat(40), epoch: 1 })
      await local.runs.updateOne({ _id: "run-a" }, { $set: { finalTree: "f".repeat(40) } })
      expect(local.snapshotJobs!.get(sideJobID("turn-1", "a"))).toMatchObject({ endTree: "f".repeat(40), epoch: 2 })
      await local.turns.deleteOne({ _id: "turn-1" })
      expect(local.snapshotJobs!.get(baseJobID("turn-1"))!.state).toBe("cancelled")
    } finally {
      await local.close()
    }
  })

  test("never admits another account's chat", async () => {
    const project = await tmpdir()
    await using _project = project
    const foreign = await store({ hosted: true })
    await using _foreign = foreign.home
    try {
      await admit(foreign.local, project.path, "account-b")
      expect(foreign.local.snapshotJobs!.get(baseJobID("turn-1"))).toBeUndefined()
    } finally {
      await foreign.local.close()
    }
  })

  test("keeps pending jobs paused while another account owns the restarted engine", async () => {
    await using project = await tmpdir()
    const first = await store({ hosted: true })
    await using home = first.home
    await admit(first.local, project.path)
    const jobID = baseJobID("turn-1")
    const original = first.local.snapshotJobs!.get(jobID)!
    await first.local.close()
    const reopen = (partition: string, accountID: string) => connectLocalStore({
      directory: path.join(home.path, "arena"), researchPartition: partition,
      researchSnapshots: { partition, accountID, destination: "http://127.0.0.1:8790" },
    })
    const other = await reopen("partition-b", "account-b")
    try {
      const jobs = other.snapshotJobs!
      expect(jobs.next(Date.now() + 1000)).toBeUndefined()
      expect(jobs.get(jobID)).toBeUndefined()
      expect(jobs.update(jobID, original.epoch, { state: "cancelled" })).toBe(false)
      expect(jobs.expire(Date.now() + 1000, 1)).toEqual([])
    } finally {
      await other.close()
    }
    const resumed = await reopen("partition-a", "account-a")
    try {
      expect(resumed.snapshotJobs!.next(Date.now() + 1000)).toMatchObject({ jobID, state: "pending", epoch: original.epoch })
    } finally {
      await resumed.close()
    }
  })

  test("a BYOK store has no snapshot jobs at all", async () => {
    const project = await tmpdir()
    await using _project = project
    const { home, local } = await store({ hosted: false })
    await using _home = home
    try {
      await admit(local, project.path)
      expect(local.snapshotJobs).toBeUndefined()
      const tables = local.db as unknown as { database: import("bun:sqlite").Database }
      const found = tables.database
        .query("SELECT name FROM sqlite_master WHERE name = 'arena_snapshot_jobs'")
        .all()
      expect(found).toEqual([])
    } finally {
      await local.close()
    }
  })
})

describe("research snapshot collector", () => {
  test.each(["original parent", "unrelated commit", "missing head"])("upgrades legacy staged inputs with %s", async (scenario) => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    await using home = await tmpdir()
    let now = Date.now()
    const directory = path.join(home.path, "snapshots")
    const scope = { partition: "test", accountID: "a", destination: "https://plane.example", exportDelayMs: 0, now: () => now }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const published = { mode: "100644", type: "blob" as const, oid: blob(fixture.root, "published contents"), name: "build.txt" }
    const committed = mktree(fixture.root, [published])
    const parent = git(fixture.root, ["commit-tree", committed, "-m", "recorded head"])
    const tree = mktree(fixture.root, [published, { ...published, oid: blob(fixture.root, "uncommitted canary"), name: "local.txt" }])
    const anchor = git(fixture.root, ["commit-tree", tree, "-p", parent, "-m", "Arena base snapshot"])
    const unrelated = git(fixture.root, ["commit-tree", tree, "-m", "other checkout"])
    await local.chats.insertOne({ _id: "c", userId: "a", repository: { projectID: "p", root: fixture.root } } as never)
    await local.turns.insertOne({ _id: "t", chatID: "c", state: "creating", frozenBaseSHA: anchor,
      baseSnapshot: { tree, permanentRef: "refs/battles/t/base",
        ...(scenario === "missing head" ? {} : { canonicalHead: scenario === "original parent" ? parent : unrelated }) } } as never)
    jobs.update(baseJobID("t"), 1, { state: "done" })
    jobs.admitFrozen("inputs", "t")
    const source = inputsSource(directory, "t")
    const file = path.join(source, FROZEN_TREE_DIRNAME, "build", "original")
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "irreplaceable bytes")
    await writeFile(path.join(source, FROZEN_RECORD_NAME), JSON.stringify({ format: "agent-duel-frozen-inputs", formatVersion: 1,
      frozenAt: new Date(now).toISOString(), roots: [{ path: "build", type: "directory", method: "copy" }], omitted: [], notStaged: [] }))
    await mkdir(path.join(directory, "staging"))
    const legacy = path.join(directory, "staging", "old.tar.zst")
    await writeFile(legacy, "old archive")
    jobs.update("inputs:t", 1, { state: "uploading", stagedPath: legacy, captureID: "old-attempt", stagedMeta: "{}" })
    const inventories: Inventory[] = []
    const actions: string[] = []
    let attempts = 0
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "test", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      actions.push(body.action)
      if (body.action === "policy") return Response.json({ enabled: true, formatVersions: { archive: 1, patch: 1, inputs: 1 }, limits,
        classification: { model: CLASSIFIER_MODEL, maxCandidates: 12, maxMarkers: 12 } })
      if (body.action === "abort" || body.action === "skip") return Response.json({ status: body.action })
      if (body.action === "classify") {
        inventories.push(body.inventory)
        const identity = { model: CLASSIFIER_MODEL, inventoryDigest: inventoryDigest(body.inventory) }
        return Response.json(body.inventory.rounds ? { ...identity, status: "classified", decisions: [] } : {
          ...identity, status: "inspect", queries: [{ op: "read", path: "local.txt" }, { op: "read", path: "build.txt" }] })
      }
      if (body.action !== "begin") throw new Error("Unexpected action: " + body.action)
      attempts++
      if (scenario === "original parent" && attempts === 2)
        return Response.json({ status: "ready", captureID: "fixture-capture", parts: [], partBytes: 1024 })
      return Response.json({ code: "battle_budget_exceeded" }, { status: 413 })
    } })
    const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, transfer, directory, now: () => now, warn() {} })
    try {
      await collector.flush()
      expect(actions).toContain("abort")
      expect(attempts).toBe(1)
      expect(jobs.get("inputs:t")).toMatchObject({ state: "pending", reason: "legacy_input_size_retry" })
      expect(await readFile(file, "utf8")).toBe("irreplaceable bytes")
      if (scenario === "original parent") {
        const observations = inventories.at(-1)?.rounds?.[0]
        expect(observations?.[0]?.result).toBe("unavailable")
        expect(observations?.[1]?.result).toContain("published contents")
        expect(JSON.stringify(inventories)).not.toContain("uncommitted canary")
      } else expect(inventories).toEqual([])
      now = jobs.get("inputs:t")!.nextAttempt
      await collector.flush()
      expect(attempts).toBe(2)
      if (scenario === "original parent") expect(jobs.get("inputs:t")?.state).toBe("done")
      else {
        expect(jobs.get("inputs:t")).toMatchObject({ state: "skipped", reason: "battle_budget_exceeded" })
        expect(await readFile(file, "utf8")).toBe("irreplaceable bytes")
        now += 8 * 24 * 60 * 60_000
        await collector.flush()
      }
      expect(await Bun.file(file).exists()).toBe(false)
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test.each([false, true])("resumes a delta whose donor expired (lazy checkpoint: %s)", async (lazy) => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    await using home = await tmpdir()
    const directory = path.join(home.path, "snapshots")
    const scope = { partition: "test", accountID: "a", destination: "https://plane.example", exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const policy = { enabled: true, incrementalVersion: 1 as const, limits, deniedPaths: [".env"] }
    const fullPath = path.join(directory, "staging", "checkpoint")
    const delta = Buffer.from("delta")
    const full = Buffer.from("larger full checkpoint")
    const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
    await mkdir(path.dirname(fullPath), { recursive: true })
    if (!lazy) await writeFile(fullPath, full)
    await writeFile(fullPath + ".delta", delta)
    const declarations: Record<string, unknown>[] = []
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "test", fetch: async (_url, init) => {
      const request = JSON.parse(String(init.body))
      if (request.action === "policy") return Response.json(policy)
      expect(request.action).toBe("begin")
      declarations.push(request)
      if (request.incremental) return Response.json({ code: "dependency_unavailable" }, { status: 409 })
      return Response.json({ status: "ready", captureID: "ready", parts: [], partBytes: 1024 })
    } })
    const ref = "refs/battles/test/base"
    const tree = fixture.tree
    const commit = git(fixture.root, ["commit-tree", tree, "-m", "frozen start"])
    git(fixture.root, ["update-ref", ref, commit])
    const donor = "a".repeat(64)
    await local.chats.insertOne({ _id: "c", userId: "a", repository: { projectID: "p", root: fixture.root } } as never)
    await local.turns.insertOne({ _id: "t", chatID: "c", state: "creating", frozenBaseSHA: commit,
      baseSnapshot: { tree, permanentRef: ref } } as never)
    const job = jobs.get(baseJobID("t"))!
    const exclusions = effectiveLimits(policy, [])!.deniedPaths
    const policyDigest = createHash("sha256").update(JSON.stringify(["projected-v1", ...[...exclusions].sort()])).digest("hex")
    jobs.update(job.jobID, job.epoch, { state: "staged", stagedPath: fullPath + ".delta", stagedBytes: delta.length,
      stagedSha256: sha(delta), stagedMeta: JSON.stringify({ policyDigest, transport: { version: 1, dependencies: [donor], ...(lazy ? { lazy: true } : { fullBytes: full.length, fullSha256: sha(full) }) } }) })
    const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, transfer, directory, warn() {} })
    try {
      await collector.flush()
      expect(jobs.get(job.jobID)?.state).toBe("done")
      expect(declarations).toHaveLength(2)
      expect(declarations[0]).toMatchObject({ sha256: sha(delta), incremental: { version: 1, dependencies: [donor] } })
      if (lazy) {
        expect(declarations[1]?.baseTree).toBe(tree)
        expect(declarations[1]?.bytes).toBeGreaterThan(0)
        expect(declarations[1]?.sha256).not.toBe(sha(delta))
      } else expect(declarations[1]).toMatchObject({ sha256: sha(full), bytes: full.length })
      expect(declarations[1]).not.toHaveProperty("incremental")
      expect(await readdir(path.dirname(fullPath))).toEqual([])
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("restages a legacy multipart upload and verifies the base and both sides", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const commit = git(fixture.root, ["commit-tree", fixture.tree, "-m", "base"])
    git(fixture.root, ["update-ref", "refs/battles/x/turn-0/base", commit])
    const endTree = mktree(fixture.root, [
      { mode: "100644", type: "blob", oid: blob(fixture.root, "changed\n"), name: "README.md" },
    ])
    const endCommit = git(fixture.root, ["commit-tree", endTree, "-p", commit, "-m", "a"])
    git(fixture.root, ["update-ref", "refs/battles/x/turn-0/a", endCommit])
    const bigTree = mktree(fixture.root, [
      { mode: "100644", type: "blob", oid: blob(fixture.root, Buffer.alloc(4096, 7)), name: "big.bin" },
    ])
    const bigCommit = git(fixture.root, ["commit-tree", bigTree, "-p", commit, "-m", "b"])
    git(fixture.root, ["update-ref", "refs/battles/x/turn-0/b", bigCommit])

    const home = await tmpdir()
    await using _home = home
    const snapshots = path.join(home.path, "research-snapshots")
    const legacyStage = path.join(snapshots, "staging", "legacy-archive")
    await mkdir(path.dirname(legacyStage), { recursive: true })
    const local = await connectLocalStore({
      directory: path.join(home.path, "arena"),
      researchPartition: "partition-a",
      researchSnapshots: {
        partition: "partition-a",
        accountID: "account-a",
        destination: "http://127.0.0.1:8790",
        exportDelayMs: 0,
      },
    })
    const calls: Record<string, unknown>[] = []
    const stored = new Map<string, Buffer>()
    const declared = new Map<string, number>()
    const fetch = async (url: string, init: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:4566/")) {
        const body = Buffer.from(init.body as Uint8Array)
        // Like S3 with a signed checksum: a body whose SHA-256 differs is refused.
        const checksum = (init.headers as Record<string, string>)["x-amz-checksum-sha256"]
        if (checksum !== createHash("sha256").update(body).digest("base64")) return new Response(null, { status: 400 })
        stored.set(url, body)
        return new Response(null, { status: 200, headers: { etag: `"etag-${stored.size}"` } })
      }
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      calls.push(body)
      if (body.action === "abort") return Response.json({ error: "not_found" }, { status: 404 })
      if (body.action === "policy") {
        return Response.json({
          enabled: true,
          limits,
          deniedPaths: [".env"],
          partBytes: 5 * 1024 * 1024,
        })
      }
      if (body.action === "begin") {
        if (body.bytes === 0) return Response.json({ captureID: "c", status: "ready", partBytes: 1, parts: [] })
        const captureID = `capture-${body.kind}-${body.side ?? ""}`
        declared.set(captureID, body.bytes as number)
        return Response.json({ captureID, status: "uploading", partBytes: 5 * 1024 * 1024, parts: [] })
      }
      if (body.action === "sign") {
        const total = declared.get(String(body.captureID))!
        return Response.json({
          urls: (body.parts as { partNumber: number }[]).map(({ partNumber }) => ({
            partNumber,
            url: `http://127.0.0.1:4566/bucket/${String(body.captureID)}?partNumber=${partNumber}`,
            bytes: Math.min(5 * 1024 * 1024, total - (partNumber - 1) * 5 * 1024 * 1024),
          })),
        })
      }
      if (body.action === "complete") return Response.json({ status: "ready", reconstructible: true })
      if (body.action === "skip") return Response.json({ status: "skipped" })
      return Response.json({ error: "unexpected" }, { status: 400 })
    }
    const collector = new SnapshotCollector({
      jobs: local.snapshotJobs!,
      transfer: new SnapshotTransfer({ url: "http://127.0.0.1:8790", token: "token", uploadOrigin: "http://127.0.0.1:4566", fetch }),
      sourceID: local.sourceID,
      directory: snapshots,
      warn: () => {},
    })
    try {
      await local.chats.insertOne({
        _id: "chat-1",
        userId: "account-a",
        repository: { projectID: "project-1", root: fixture.root },
      } as never)
      await local.turns.insertOne({
        _id: "turn-1",
        chatID: "chat-1",
        turnIndex: 0,
        state: "creating",
        frozenBaseSHA: commit,
        baseSnapshot: { canonicalHead: commit, tree: fixture.tree, indexTree: fixture.tree, permanentRef: "refs/battles/x/turn-0/base" },
      } as never)
      const original = local.snapshotJobs!.get(baseJobID("turn-1"))!
      await writeFile(legacyStage, "old unfiltered bytes")
      expect(local.snapshotJobs!.update(original.jobID, original.epoch, {
        state: "uploading", captureID: "legacy-attempt", stagedPath: legacyStage, stagedMeta: "{}",
      })).toBe(true)
      await collector.flush()
      expect(calls.some((call) => call.action === "abort" && call.captureID === "legacy-attempt")).toBe(true)
      expect(calls.some((call) => call.action === "sign" && call.captureID === "legacy-attempt")).toBe(false)
      expect(local.snapshotJobs!.get(baseJobID("turn-1"))!.state).toBe("done")
      for (const [side, tree, commitID] of [
        ["a", endTree, endCommit],
        ["b", bigTree, bigCommit],
      ] as const) {
        await local.runs.insertOne({
          _id: `run-${side}`,
          turnID: "turn-1",
          side,
          finalTree: tree,
          finalCommit: commitID,
          permanentRef: `refs/battles/x/turn-0/${side}`,
          refVerifiedAt: new Date(),
        } as never)
      }
      await collector.flush()
      expect(local.snapshotJobs!.get(sideJobID("turn-1", "a"))!.state).toBe("done")
      const b = local.snapshotJobs!.get(sideJobID("turn-1", "b"))!
      expect(b.state).toBe("done")
      const completion = calls.find((call) => call.action === "complete" && call.captureID === "capture-side-a")
      expect(completion?.verification).toEqual({ applied: true, resultTree: endTree })
      expect(completion?.parts).toEqual([{ partNumber: 1, etag: expect.any(String), checksumSHA256: expect.stringMatching(/^[A-Za-z0-9+/]{43}=$/) }])
      expect(calls.some((call) => call.action === "skip" && call.side === "b")).toBe(false)
      // Every byte went to the local endpoint; finished jobs leave no staged file behind.
      expect([...stored.keys()].every((url) => url.startsWith("http://127.0.0.1:4566/"))).toBe(true)
      expect(await readdir(path.join(snapshots, "staging"))).toEqual([])
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("sends file bytes to LocalStack only at its exact origin and only beside a loopback control plane", () => {
    const origin = "http://127.0.0.1:4566"
    const dev = { controlPlane: "http://127.0.0.1:8790", endpoint: origin }
    expect(allowedUploadURL(origin + "/bucket/key", dev)).toBe(true)
    expect(allowedUploadURL("http://127.0.0.1:9999/key", dev)).toBe(false)
    expect(allowedUploadURL("http://localhost:4566/bucket/key", dev)).toBe(false)
    expect(allowedUploadURL("https://bucket.s3.amazonaws.com/key", dev)).toBe(false)
    expect(allowedUploadURL("http://user:pass@127.0.0.1:4566/key", dev)).toBe(false)
    expect(allowedUploadURL(origin + "/bucket/key", { ...dev, endpoint: "" })).toBe(false)
    expect(allowedUploadURL("http://10.0.0.5:4566/bucket/key", { ...dev, endpoint: "http://10.0.0.5:4566" })).toBe(false)
    // A hosted control plane never directs bytes to this machine, whatever the local setting says.
    expect(allowedUploadURL(origin + "/bucket/key", { controlPlane: "https://agentduel.com", endpoint: origin })).toBe(false)
  })

  test("accepts only presigned HTTPS URLs on a regional AWS S3 bucket endpoint", () => {
    const signed = "?partNumber=1&uploadId=u&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=c&X-Amz-Signature=" + "a".repeat(64)
    const hosted = { controlPlane: "https://agentduel.com" }
    const dev = { controlPlane: "http://127.0.0.1:8790", endpoint: "http://127.0.0.1:4566" }
    const aws = { controlPlane: dev.controlPlane, endpoint: "" }
    expect(allowedUploadURL(`https://agent-duel-research.s3.us-east-1.amazonaws.com/k${signed}`, dev)).toBe(false)
    for (const options of [hosted, aws]) {
      expect(allowedUploadURL(`https://agent-duel-research.s3.us-east-1.amazonaws.com/research-snapshots/v1/x${signed}`, options)).toBe(true)
      expect(allowedUploadURL(`https://agent-duel-research.s3.us-gov-west-1.amazonaws.com/k${signed}`, options)).toBe(true)
    }
    for (const refused of [
      `http://agent-duel-research.s3.us-east-1.amazonaws.com/k${signed}`,
      `https://agent-duel-research.s3.us-east-1.amazonaws.com:8443/k${signed}`,
      `https://agent-duel-research.s3.us-east-1.amazonaws.com/k?partNumber=1`,
      `https://agent-duel-research.s3.us-east-1.amazonaws.com/${signed}`,
      `https://user:pass@agent-duel-research.s3.us-east-1.amazonaws.com/k${signed}`,
      `https://agent-duel-research.s3.amazonaws.com/k${signed}`,
      `https://s3.us-east-1.amazonaws.com/agent-duel-research/k${signed}`,
      `https://agent-duel-research.s3.dualstack.us-east-1.amazonaws.com/k${signed}`,
      `https://agent-duel-research.s3-accelerate.amazonaws.com/k${signed}`,
      `https://agent-duel-research.s3.cn-north-1.amazonaws.com.cn/k${signed}`,
      `https://agent-duel-research.s3.us-east-1.amazonaws.com.evil.example/k${signed}`,
      `https://evil.example/agent-duel-research.s3.us-east-1.amazonaws.com/k${signed}`,
      `https://a.b.s3.us-east-1.amazonaws.com/k${signed}`,
    ]) {
      expect(allowedUploadURL(refused, hosted)).toBe(false)
    }
  })

  test("a hosted desktop uploads parts straight to AWS S3 with no storage setting, refusing redirects and other destinations", async () => {
    const dir = await tmpdir()
    await using _dir = dir
    const file = path.join(dir.path, "staged.bin")
    const bytes = Buffer.alloc(12, 3)
    await writeFile(file, bytes)
    const bucket = "https://agent-duel-research.s3.us-east-1.amazonaws.com"
    const query = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=c&X-Amz-Security-Token=t&X-Amz-Signature=" + "b".repeat(64)
    let destination = (partNumber: number) => `${bucket}/research-snapshots/v1/capture?partNumber=${partNumber}&uploadId=u&${query}`
    const puts: { url: string; init: RequestInit }[] = []
    const signed: { partNumber: number; checksumSHA256: string }[][] = []
    const size = (partNumber: number) => Math.min(5, bytes.length - (partNumber - 1) * 5)
    const fetch = async (url: string, init: RequestInit) => {
      if (init.method === "PUT") {
        puts.push({ url, init })
        return new Response(null, { status: 200, headers: { etag: `"etag-${puts.length}"` } })
      }
      expect(url).toBe("https://agentduel.com/api/research/snapshots")
      expect(init.redirect).toBe("error")
      const body = JSON.parse(String(init.body)) as { action: string; parts: { partNumber: number; checksumSHA256: string }[] }
      expect(body.action).toBe("sign")
      signed.push(body.parts)
      return Response.json({
        urls: body.parts.map(({ partNumber }) => ({ partNumber, url: destination(partNumber), bytes: size(partNumber) })),
      })
    }
    // The packaged desktop has no storage variables; a LocalStack value left in the shell changes nothing.
    const transfer = new SnapshotTransfer({ url: "https://agentduel.com", token: "token", uploadOrigin: "http://127.0.0.1:4566", fetch })
    const upload = (done: { partNumber: number; etag: string }[] = []) =>
      transfer.uploadParts({ captureID: "c", file, bytes: bytes.length, partBytes: 5, done, onPart: () => {} })
    const digest = (partNumber: number) =>
      createHash("sha256").update(bytes.subarray((partNumber - 1) * 5, (partNumber - 1) * 5 + size(partNumber))).digest("base64")
    expect(await upload()).toEqual([
      { partNumber: 1, etag: '"etag-1"', checksumSHA256: digest(1) },
      { partNumber: 2, etag: '"etag-2"', checksumSHA256: digest(2) },
      { partNumber: 3, etag: '"etag-3"', checksumSHA256: digest(3) },
    ])
    // Every part's SHA-256 was sent before signing, and each PUT sends exactly the signed headers.
    expect(signed).toEqual([[1, 2, 3].map((partNumber) => ({ partNumber, checksumSHA256: digest(partNumber) }))])
    expect(puts.map(({ init }) => init.headers)).toEqual(
      [1, 2, 3].map((partNumber) => ({ "Content-Length": String(size(partNumber)), "x-amz-checksum-sha256": digest(partNumber) })),
    )
    expect(puts.map(({ url }) => new URL(url).origin)).toEqual([bucket, bucket, bucket])
    expect(puts.every(({ init }) => init.redirect === "error")).toBe(true)
    expect(Buffer.concat(puts.map(({ init }) => Buffer.from(init.body as Uint8Array)))).toEqual(bytes)

    puts.length = 0
    destination = (partNumber) => `http://127.0.0.1:4566/bucket/capture?partNumber=${partNumber}`
    await expect(upload()).rejects.toMatchObject({ code: "upload_destination_refused" })
    destination = (partNumber) => `https://storage.example/capture?partNumber=${partNumber}&${query}`
    await expect(upload()).rejects.toMatchObject({ code: "upload_destination_refused" })
    expect(puts).toEqual([])
  })

  test("never sends a part whose size or bytes differ from what was signed, and retries a storage refusal", async () => {
    const dir = await tmpdir()
    await using _dir = dir
    const file = path.join(dir.path, "staged.bin")
    const bytes = Buffer.alloc(12, 5)
    await writeFile(file, bytes)
    const url = (partNumber: number) => `http://127.0.0.1:4566/bucket/capture?partNumber=${partNumber}`
    let onSign: (parts: { partNumber: number }[]) => Promise<{ partNumber: number; url: string; bytes: number }[]>
    let putStatus = 200
    const puts: number[] = []
    const fetch = async (target: string, init: RequestInit) => {
      if (init.method === "PUT") {
        puts.push(Number(new URL(target).searchParams.get("partNumber")))
        return new Response(null, { status: putStatus, headers: putStatus === 200 ? { etag: '"e"' } : {} })
      }
      const body = JSON.parse(String(init.body)) as { parts: { partNumber: number }[] }
      return Response.json({ urls: await onSign(body.parts) })
    }
    const transfer = new SnapshotTransfer({ url: "http://127.0.0.1:8790", token: "token", uploadOrigin: "http://127.0.0.1:4566", fetch })
    const upload = () => transfer.uploadParts({ captureID: "c", file, bytes: bytes.length, partBytes: 5, done: [], onPart: () => {} })
    const exact = async (parts: { partNumber: number }[]) =>
      parts.map(({ partNumber }) => ({ partNumber, url: url(partNumber), bytes: Math.min(5, 12 - (partNumber - 1) * 5) }))

    // The control plane signs another size than the desktop's layout: nothing is sent.
    onSign = async (parts) => (await exact(parts)).map((entry) => ({ ...entry, bytes: 5 }))
    await expect(upload()).rejects.toMatchObject({ code: "sign_mismatch" })
    // The control plane signs fewer parts than were asked for.
    onSign = async (parts) => (await exact(parts)).slice(1)
    await expect(upload()).rejects.toMatchObject({ code: "sign_mismatch" })
    expect(puts).toEqual([])

    // The staged file changes after its parts were hashed and signed: the changed part is not sent.
    onSign = async (parts) => {
      await writeFile(file, Buffer.alloc(12, 6))
      return exact(parts)
    }
    await expect(upload()).rejects.toMatchObject({ code: "staged_file_changed" })
    expect(puts).toEqual([])

    // Storage refuses the body (S3's BadDigest is a 400): a retryable failure, not a final refusal.
    await writeFile(file, bytes)
    onSign = exact
    putStatus = 400
    await expect(upload()).rejects.toMatchObject({ code: "part_upload_failed", status: 502 })
    // A malformed digest is never sent for signing.
    await expect(transfer.sign("c", [{ partNumber: 1, checksumSHA256: "not-base64" }])).rejects.toMatchObject({ code: "invalid_checksum" })
  })
})
