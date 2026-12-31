import { describe, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { gzipSync, gunzipSync, zstdDecompressSync } from "node:zlib"
import { connectLocalStore } from "../../src/arena/local-store"
import { exportTreeArchive } from "../../src/arena/research-snapshot/archive"
import { applyInIsolation, exportSidePatch } from "../../src/arena/research-snapshot/patch"
import { fileInventory } from "../../src/arena/research-snapshot/inventory"
import { readsSource, READS_LOG_NAME } from "../../src/arena/research-snapshot/inputs-archive"
import { Database } from "bun:sqlite"
import { INITIAL_FREEZE_WAIT_MS, SnapshotCollector } from "../../src/arena/research-snapshot/collector"
import { MigrationWorkers } from "../../src/arena/research-snapshot/migration-workers"
import {
  CAPACITY_TTL_MS, INITIAL_BACKGROUND_BYTES_PER_MS, SnapshotTransfer, UploadPacer, allowedUploadURL,
} from "../../src/arena/research-snapshot/transfer"
import {
  baseJobID, environmentJobID, inputsJobID, pacedUpload, ROUND_LINK_WAIT_MS, sideJobID, SnapshotJobs, UPLOAD_DEMAND_LEASE_MS, uploadRank,
} from "../../src/arena/research-snapshot/jobs"
import { environmentSource, writeEnvironmentSource } from "../../src/arena/research-snapshot/environment"
import { deniedPathMatcher, effectiveLimits, readSnapshotSettings, withLocalDeniedPaths, type EffectiveLimits } from "../../src/arena/research-snapshot/policy"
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

  test("a start tree keeps a committed .env.example and names what the standard rules left out", async () => {
    const fixture = await fixtureRepository()
    await using _dir = fixture.dir
    const file = (name: string) => ({ mode: "100644", type: "blob" as const, oid: blob(fixture.root, name), name })
    const app = mktree(fixture.root, [file(".env.local"), file("index.ts")])
    const tree = mktree(fixture.root, [
      file(".env.example"),
      file(".npmrc"),
      { mode: "040000", type: "tree", oid: app, name: "app" },
      file("customer-list.csv"),
    ])
    const policy = { enabled: true, deniedPaths: [".env", ".env.*", ".npmrc"], limits } as never
    const archive = await exportTreeArchive({ repository: { root: fixture.root }, tree,
      limits: effectiveLimits(policy, ["customer-*"])!, destination: path.join(fixture.root, "template.tar.zst"), engine: {} })
    expect(readTar(zstdDecompressSync(await readFile(archive.path))).map(entry => entry.path.toString().replace(/\/$/, ""))).toEqual([
      "agent-duel-snapshot.json", "tree/.env.example", "tree/app", "tree/app/index.ts"])
    // The user's own exclusion is counted without its name.
    expect(archive.diagnostics.omittedByPolicy).toBe(3)
    expect(archive.diagnostics.omittedPaths).toEqual([".npmrc", "app/.env.local"])
  })

  test("only .env.example is let through, and only from the project's own tree", () => {
    const policy = { enabled: true, deniedPaths: [".env", ".env.*"], limits } as never
    const shared = effectiveLimits(policy, [])!
    const denied = deniedPathMatcher(shared.deniedPaths)
    for (const file of [".env.example", "app/.env.example"]) expect(denied(file)).toBeUndefined()
    for (const file of [".env", ".env.local", ".env.example.local", ".env.example/key", "app/.ENV.production"]) expect(denied(file)).toBeTruthy()
    expect(deniedPathMatcher(effectiveLimits(policy, [".env.*"])!.deniedPaths)(".env.example")).toBeTruthy()
    // Ignored files and external reads.
    expect(deniedPathMatcher(withLocalDeniedPaths(shared).deniedPaths)(".env.example")).toBeTruthy()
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
  test("only the codebase and the sides' changes upload at full speed", () => {
    const kinds = ["base", "side", "repo", "environment", "reads", "inputs", "services"] as const
    expect(kinds.filter((kind) => !pacedUpload(kind))).toEqual(["base", "side"])
  })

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

  test("a stale skip cannot clean the files of a re-finalized side", async () => {
    const { local, home } = await store({ hosted: true })
    await using _home = home
    const jobs = local.snapshotJobs!
    const directory = path.join(home.path, "snapshots")
    const stagedPath = path.join(directory, "staging", "pending.patch")
    await mkdir(path.dirname(stagedPath), { recursive: true })
    await writeFile(stagedPath, "needed after re-finalization")
    const id = sideJobID("turn-1", "a")
    await admit(local, home.path)
    jobs.update(baseJobID("turn-1"), 1, { state: "done" })
    await local.runs.insertOne({ _id: "run-a", turnID: "turn-1", side: "a", runState: "stopped",
      finalTree: "d".repeat(40), finalCommit: "e".repeat(40), permanentRef: "refs/battles/test/a", refVerifiedAt: new Date() } as never)
    expect(jobs.update(id, 1, { state: "staged", stagedPath })).toBe(true)
    const transfer = new SnapshotTransfer({ url: "http://fixture.test", token: "test", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.action === "policy") return Response.json({ enabled: true, inventoryVersion: 1, limits, deniedPaths: [] })
      expect(body.kind).toBe("sideInventory")
      await local.runs.updateOne({ _id: "run-a" }, { $set: { finalTree: "f".repeat(40) } })
      expect(jobs.update(id, 2, { stagedPath, nextAttempt: Date.now() + 60_000 })).toBe(true)
      return Response.json({ code: "too_large" }, { status: 413 })
    } })
    const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, transfer, directory, warn() {} })
    try {
      await collector.flush()
      expect(jobs.get(id)).toMatchObject({ epoch: 2, state: "pending", stagedPath })
      expect(await readFile(stagedPath, "utf8")).toBe("needed after re-finalization")
    } finally {
      await collector.close()
      await local.close()
    }
  })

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

  test("switching accounts in one chat retains the next round and stages only its repository diff", async () => {
    const fixture = await fixtureRepository()
    await using _project = fixture.dir
    const first = await store({ hosted: true })
    await using home = first.home
    const root = fixture.root
    const unchanged = blob(root, Buffer.alloc(256 * 1024, 42))
    const tree = (readme: string) => mktree(root, [
      { mode: "100644", type: "blob", name: "unchanged.bin", oid: unchanged },
      { mode: "100644", type: "blob", name: "README.md", oid: blob(root, readme) },
    ])
    const previous = tree("round one winner\n")
    const next = tree("round one winner\nround two edit\n")
    const ref = "refs/battles/turn-2/base"
    const commit = git(root, ["commit-tree", next, "-m", "round two"])
    git(root, ["update-ref", ref, commit])
    try {
      await admit(first.local, root)
      await first.local.turns.updateOne({ _id: "turn-1" }, { $set: { appliedSide: "a", runIDs: { a: "first-winner", b: "first-other" } } })
      // The winning side is still queued, so the next round waits for it instead of uploading alone.
      const winnerRef = "refs/battles/turn-1/a"
      git(root, ["update-ref", winnerRef, git(root, ["commit-tree", previous, "-m", "round one winner"])])
      await first.local.runs.insertOne({ _id: "first-winner", turnID: "turn-1", side: "a", finalTree: previous,
        finalCommit: git(root, ["rev-parse", winnerRef]), permanentRef: winnerRef, refVerifiedAt: new Date() } as never)
      first.local.snapshotJobs!.update(baseJobID("turn-1"), 1, { state: "done" })
    } finally {
      await first.local.close()
    }

    let skew = 0
    const clock = () => Date.now() + skew
    const scope = { partition: "partition-b", accountID: "account-b", destination: "http://127.0.0.1:8790", exportDelayMs: 0, now: clock }
    const reopen = () => connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const second = await reopen()
    const jobs = second.snapshotJobs!
    const actions: string[] = []
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "fixture", fetch: async (_url, init) => {
      actions.push(JSON.parse(String(init.body)).action)
      return Response.json({ enabled: true, inventoryVersion: 1, incrementalVersion: 1, battleLinkVersion: 1, limits, deniedPaths: [] })
    } })
    const directory = path.join(home.path, "snapshots")
    const collector = new SnapshotCollector({ jobs, sourceID: second.sourceID, directory, transfer, now: clock, warn() {} })
    try {
      await second.turns.insertOne({ _id: "turn-2", accountId: scope.accountID, chatID: "chat-1", turnIndex: 1,
        state: "creating", frozenBaseSHA: commit, baseSnapshot: { tree: next, permanentRef: ref } } as never)
      for (const kind of ["repo", "inputs", "environment"] as const) expect(jobs.admitFrozen(kind, "turn-2")).toBe(true)
      await second.runs.insertOne({ _id: "second-a", turnID: "turn-2", side: "a", finalTree: next,
        finalCommit: commit, permanentRef: ref, refVerifiedAt: new Date() } as never)
      await collector.flush()
      expect(actions).toEqual(["policy"])
      expect(jobs.forTurn("turn-2").map(j => j.state)).toEqual(Array(6).fill("waiting_for_round_link"))
      const base = jobs.get(baseJobID("turn-2"))!
      expect(JSON.parse(base.stagedMeta!)).toMatchObject({ previousTurnID: "turn-1", retainedBaseTree: previous, retainedEndTree: next })
      expect(base.stagedBytes).toBeLessThan(1024)
      expect(await applyInIsolation({ repository: { root }, baseTree: previous, patchFile: base.stagedPath!, empty: false })).toBe(next)
      expect(await second.turns.findOne({ _id: "turn-1" })).toMatchObject({ chatID: "chat-1", appliedSide: "a" })
      // The previous round can still finish: the recheck after five idle minutes keeps waiting for it.
      skew = 6 * 60_000
      await collector.flush()
      expect(jobs.get(baseJobID("turn-2"))).toMatchObject({ state: "waiting_for_round_link", linkedRound: 1, stagedPath: base.stagedPath })
    } finally {
      await collector.close()
      await second.close()
    }
    const resumed = await reopen()
    try {
      const held = resumed.snapshotJobs!.get(baseJobID("turn-2"))!
      expect(held.state).toBe("waiting_for_round_link")
      expect(resumed.snapshotJobs!.referencedStagingFiles().has(held.stagedPath!)).toBe(true)
      expect(resumed.snapshotJobs!.next(Date.now() + 1000)).toBeUndefined()
      resumed.snapshotJobs!.update(held.jobID, held.epoch, { state: "skipped" })
      expect(resumed.snapshotJobs!.forTurn(held.turnID).filter(job => job.kind !== "base").map(job => [job.state, job.reason]))
        .toEqual(Array(5).fill(["skipped", "base_skipped"]))

    } finally {
      await resumed.close()
    }
  })

  test.each(["linked", "no-winner", "checkpoint", "replaced-attempt", "skipped-parent", "return-to-owner", "pending-side", "no-link", "stuck-parent"])(
    "collects a switched battle and uploads its whole transcript (%s)", async scenario => {
    const first = await store({ hosted: true })
    await using home = first.home
    const project = await fixtureRepository()
    await using _repo = project.dir
    const content = randomBytes(64 * 1024)
    const messages = (round: number) => Buffer.from(JSON.stringify([content.toString("base64"), ...(round ? ["next prompt"] : [])]))
    let skew = 0
    const clock = () => Date.now() + skew
    const tree = (text: string) => mktree(project.root, [
      { mode: "100644", type: "blob", oid: blob(project.root, content), name: "common.bin" },
      { mode: "100644", type: "blob", oid: blob(project.root, text), name: "note" },
    ])
    const previous = tree("one"), current = tree("two")
    const attempt = "1".repeat(64)
    const directory = path.join(home.path, "snapshots")
    const url = "http://127.0.0.1:8790"
    let round = 0
    const declarations: Record<string, unknown>[] = []
    const transfer = new SnapshotTransfer({ url, token: "fixture",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        // An older or non-incremental control plane advertises no battle links.
        if (body.action === "policy") return Response.json({ enabled: true, limits, deniedPaths: [],
          ...(scenario === "no-link" && round ? {} : { incrementalVersion: 1, battleLinkVersion: 1 }) })
        if (body.action === "incrementalCandidates") return Response.json({ candidates: [] })
        if (scenario === "checkpoint" && body.roundParentID) return Response.json({ code: "round_checkpoint_required", error: "Checkpoint required" }, { status: 409 })
        if (scenario === "stuck-parent" && body.roundParentID) return Response.json({ code: "round_parent_pending", error: "The previous upload is in progress" }, { status: 409 })
        declarations.push(body)
        return Response.json({ status: "ready", captureID: attempt, partBytes: 1_000_000, parts: [], objectID: "2".repeat(64) })
      } })
    const image = Buffer.from("fixture image"), imageID = createHash("sha256").update(image).digest("hex")
    const putTurn = async (local: typeof first.local, baseTree: string) => {
      const id = "round-" + round, winner = "winner-" + round, ref = "refs/battles/" + id + "/base"
      const commit = git(project.root, ["commit-tree", baseTree, "-m", id])
      git(project.root, ["update-ref", ref, commit])
      await local.turns.insertOne({ _id: id, accountId: round ? "account-b" : "account-a", chatID: "chat",
        turnIndex: round, state: "creating", frozenBaseSHA: commit, baseSnapshot: { tree: baseTree, permanentRef: ref },
        appliedSide: "a", runIDs: { a: winner, b: "other-" + round } } as never)
      await local.runs.insertOne({ _id: winner, turnID: id, finalTree: scenario === "pending-side" && !round ? tree("winner edit") : baseTree } as never)
      const data = gzipSync(messages(round))
      await local.artifacts.insertOne({ _id: winner + "|transcript", turnID: id, runID: winner, kind: "transcript", compression: "gzip", data, imageIDs: [imageID] } as never)
      await local.artifacts.insertOne({ _id: winner + "|image|" + imageID, runID: winner, turnID: id, kind: "image", mimeType: "image/png", data: image, contentHash: imageID, storedSize: image.length } as never)
    }
    const run = async (local: typeof first.local) => {
      const collector = new SnapshotCollector({ jobs: local.snapshotJobs!, directory, sourceID: local.sourceID, transfer, now: clock, warn() {} })
      try { await collector.flush() } finally { await collector.close() }
    }
    try {
      await first.local.chats.insertOne({ _id: "chat", userId: scenario === "return-to-owner" ? "account-b" : "account-a", repository: { projectID: "p", root: project.root } } as never)
      if (scenario === "return-to-owner") await first.local.turns.insertOne({ _id: "pre-switch", chatID: "chat", turnIndex: -1, accountId: "account-b", state: "done" } as never)
      await putTurn(first.local, previous)
      await run(first.local)
      if (scenario === "no-winner") await first.local.turns.updateOne({ _id: "round-0" }, { $unset: { appliedSide: "" } } as never)
      const queue = first.local.researchQueue!
      queue.acknowledge(queue.peek(100))
      first.local.snapshotJobs!.update(baseJobID("round-0"), 1, { state: (scenario === "skipped-parent" || scenario === "return-to-owner") ? "skipped" : "uploading", captureID: attempt, roundReceipt: null })
    } finally { await first.local.close() }
    round++
    const second = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: "b",
      researchSnapshots: { accountID: "account-b", partition: "b", destination: url, exportDelayMs: 0, now: clock } })
    try {
      await putTurn(second, current)
      // Research records never wait for the repository link, and transcripts and images go whole.
      const pending = second.researchQueue!.peek(100).map(row => JSON.parse(row.json))
      expect(pending.find(row => row.id === "winner-1|transcript")?.document.compression).toBe("gzip")
      expect(pending.some(row => row.collection === "images")).toBe(true)
      second.researchQueue!.acknowledge(second.researchQueue!.peek(100))
      // The previous upload is still open on the cloud when the link deadline passes.
      if (scenario === "stuck-parent") skew = ROUND_LINK_WAIT_MS
      if (scenario === "replaced-attempt") {
        const jobs = second.snapshotJobs!
        const donor = jobs.donor.bind(jobs)
        const owner = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: "partition-a",
          researchSnapshots: { accountID: "account-a", partition: "partition-a", destination: url, exportDelayMs: 0 } })
        const update = jobs.update.bind(jobs)
        jobs.update = (...args) => {
          const applied = update(...args)
          if (applied && args[2].state === "staged" && args[2].stagedMeta && JSON.parse(String(args[2].stagedMeta)).roundParentID === attempt) {
            const prior = donor(jobs.get(args[0])!)!
            owner.snapshotJobs!.update(prior.jobID, prior.epoch, { captureID: "3".repeat(64) })
          }
          return applied
        }
        try { await run(second) } finally { jobs.update = update; await owner.close() }
      } else await run(second)
      expect(second.snapshotJobs!.get(baseJobID("round-1"))?.state).toBe("done")
      expect(declarations).toHaveLength(2)
      const checkpoint = ["checkpoint", "skipped-parent", "return-to-owner", "no-link", "stuck-parent"].includes(scenario)
      if (checkpoint) expect(declarations[1]!.roundParentID).toBeUndefined()
      else {
        const parent = declarations[1]!.previousBattle as { accountID: string; turnID: string; receipt: string }
        expect(parent.accountID).toBe("account-a")
        expect(parent.turnID).toBe("round-0")
        expect(createHash("sha256").update(parent.receipt).digest("hex") === declarations[0]!.battleReceiptHash).toBe(true)
        expect(declarations[1]!.battleReceiptHash !== declarations[0]!.battleReceiptHash).toBe(true)
        expect(declarations[1]).toMatchObject({ roundParentID: scenario === "replaced-attempt" ? "3".repeat(64) : attempt, kind: "base", turnID: "round-1" })
        expect(Number(declarations[1]!.bytes)).toBeLessThan(2048)
      }
      expect(second.researchQueue!.rejected()).toEqual([])
      const original = await second.artifacts.findOne({ _id: "winner-1|transcript" })
      expect(gunzipSync(original!.data!)).toEqual(messages(1))
    } finally { await second.close() }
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
  test("a recovered base waits for an older cloud to gain support for reopening skipped slots", async () => {
    const fixture = await fixtureRepository()
    await using _repo = fixture.dir
    await using home = await tmpdir()
    const scope = { partition: "test", accountID: "owner", destination: "https://plane.example", exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const ref = "refs/battles/reopen/base"
    const commit = git(fixture.root, ["commit-tree", fixture.tree, "-m", "base"])
    git(fixture.root, ["update-ref", ref, commit])
    await local.chats.insertOne({ _id: "c", userId: "owner", repository: { projectID: "p", root: fixture.root } } as never)
    await local.turns.insertOne({ _id: "reopen", chatID: "c", state: "complete" } as never)
    await local.turns.insertOne({ _id: "fresh", chatID: "c", state: "creating", frozenBaseSHA: commit,
      baseSnapshot: { tree: fixture.tree, permanentRef: ref } } as never)
    expect(jobs.admitHistorical({ kind: "base", turnID: "reopen", chatID: "c", projectID: "p", projectRoot: fixture.root,
      gitDir: null, baseTree: fixture.tree, anchorRef: ref, anchorCommit: commit, remoteEpoch: 1, engine: {}, recovery: {} })).toBe(true)
    const calls: Record<string, unknown>[] = []
    let upgraded = false
    let now = Date.now() + 1000
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "fixture", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      calls.push(body)
      if (body.action === "policy") return Response.json({ enabled: true, limits, deniedPaths: [], ...(upgraded ? { inventoryVersion: 1 } : {}) })
      return Response.json({ captureID: "ready", status: "ready", parts: [], partBytes: 1024 })
    } })
    const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, directory: path.join(home.path, "snapshots"), transfer, now: () => now, warn() {} })
    try {
      await collector.flush()
      expect(calls.map(c => c.action)).toEqual(["policy", "begin"])
      expect(calls[1]).toMatchObject({ turnID: "fresh", kind: "base", epoch: 1 })
      expect(calls[1]).not.toHaveProperty("inventorySha256")
      expect(jobs.get(baseJobID("fresh"))?.state).toBe("done")
      expect(jobs.get(baseJobID("reopen"))).toMatchObject({ state: "pending", epoch: 2, detail: "waiting_for_cloud_upgrade" })
      upgraded = true
      now += 6 * 60_000
      await collector.flush()
      expect(calls.filter(c => c.action === "begin" && c.turnID === "reopen").map(c => [c.kind, c.epoch])).toEqual([["inventory", 2], ["base", 2]])
      expect(jobs.get(baseJobID("reopen"))?.state).toBe("done")
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("pauses queued uploads while the cloud reports collection off, and finishes them once it is back", async () => {
    const fixture = await fixtureRepository()
    await using _repo = fixture.dir
    await using home = await tmpdir()
    const scope = { partition: "test", accountID: "owner", destination: "https://plane.example", exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const ref = "refs/battles/paused/base"
    const commit = git(fixture.root, ["commit-tree", fixture.tree, "-m", "base"])
    git(fixture.root, ["update-ref", ref, commit])
    await local.chats.insertOne({ _id: "c", userId: "owner", repository: { projectID: "p", root: fixture.root } } as never)
    await local.turns.insertOne({ _id: "paused", chatID: "c", state: "creating", frozenBaseSHA: commit,
      baseSnapshot: { tree: fixture.tree, permanentRef: ref } } as never)
    const jobID = baseJobID("paused")
    let enabled = false, refuseBegin = false
    const calls: Record<string, unknown>[] = []
    let now = Date.now() + 1000
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "fixture", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      calls.push(body)
      if (body.action === "policy") return Response.json(enabled ? { enabled: true, limits, deniedPaths: [] } : { enabled: false })
      if (body.action === "abort") return Response.json({ status: "aborted" })
      if (refuseBegin) return Response.json({ error: "Research snapshot collection is disabled", code: "collection_disabled" }, { status: 403 })
      return Response.json({ captureID: "ready", status: "ready", parts: [], partBytes: 1024 })
    } })
    const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, directory: path.join(home.path, "snapshots"), transfer, now: () => now, warn() {} })
    try {
      await collector.flush()
      expect(jobs.get(jobID)).toMatchObject({ state: "pending", detail: "collection_disabled", reason: null })
      // The cloud turns collection off between the policy check and the upload.
      enabled = true
      refuseBegin = true
      now += 6 * 60_000
      await collector.flush()
      const staged = jobs.get(jobID)!
      expect(staged).toMatchObject({ state: "staged", detail: "collection_disabled", reason: null })
      // An open attempt gives its storage back, and the staged file stays for the next attempt.
      jobs.update(jobID, staged.epoch, { state: "uploading", captureID: "open-attempt" })
      enabled = false
      now += 6 * 60_000
      await collector.flush()
      expect(calls.filter(c => c.action === "abort").map(c => c.captureID)).toEqual(["open-attempt"])
      expect(jobs.get(jobID)).toMatchObject({ state: "staged", captureID: null, detail: "collection_disabled" })
      enabled = true
      refuseBegin = false
      now += 6 * 60_000
      await collector.flush()
      expect(jobs.get(jobID)?.state).toBe("done")
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("restarts after losing the sealed inventory acknowledgment and uses the new exclusions", async () => {
    const fixture = await fixtureRepository()
    await using _repo = fixture.dir
    await using home = await tmpdir()
    const directory = path.join(home.path, "snapshots")
    const scope = { partition: "test", accountID: "owner", destination: "https://plane.example", exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: scope.partition, researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const ref = "refs/battles/retry/base"
    const commit = git(fixture.root, ["commit-tree", fixture.tree, "-m", "base"])
    git(fixture.root, ["update-ref", ref, commit])
    await local.chats.insertOne({ _id: "c", userId: "owner", repository: { projectID: "p", root: fixture.root } } as never)
    await local.turns.insertOne({ _id: "t", chatID: "c", state: "creating", frozenBaseSHA: commit,
      baseSnapshot: { tree: fixture.tree, permanentRef: ref } } as never)
    const sealed: string[] = []
    const generations: number[] = []
    let payloadPlan: string | undefined
    let clock = Date.now() + 1000
    const transfer = new SnapshotTransfer({ url: scope.destination, token: "fixture", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.action === "policy") return Response.json({ enabled: true, inventoryVersion: 1, limits, deniedPaths: [] })
      expect(body.action).toBe("begin")
      if (body.kind === "inventory") {
        sealed.push(body.sha256)
        generations.push(body.inventoryGeneration)
        // The server already sealed these bytes. The response is lost before the job can record them.
        if (sealed.length === 1) throw new Error("lost ready response")
      } else payloadPlan = body.inventorySha256
      return Response.json({ captureID: "stored", status: "ready", partBytes: 1024, parts: [] })
    } })
    const start = () => new SnapshotCollector({ jobs, sourceID: local.sourceID, directory, transfer, now: () => clock, warn() {} })
    let collector = start()
    try {
      await collector.flush()
      expect(jobs.get(baseJobID("t"))).toMatchObject({ state: "pending", inventorySha256: null, attempts: 1 })
      await collector.close()
      await writeFile(path.join(directory, "pilot.json"), JSON.stringify({ projects: [{ root: fixture.root, deniedPaths: ["README.md"] }] }))
      clock += 60_000
      collector = start()
      await collector.flush()
      expect(sealed).toHaveLength(2)
      expect(sealed[1]).not.toBe(sealed[0])
      expect(generations).toEqual([1, 2])
      expect(payloadPlan).toBe(sealed[1])
      expect(jobs.get(baseJobID("t"))).toMatchObject({ state: "done", inventorySha256: sealed[1] })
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
    const policy = { enabled: true, inventoryVersion: 1 as const, incrementalVersion: 1 as const, limits, deniedPaths: [".env"] }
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
      if (request.kind !== "inventory") declarations.push(request)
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
    const policyDigest = createHash("sha256").update(JSON.stringify(["projected-kondo-year-v2", ...[...exclusions].sort()])).digest("hex")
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
          inventoryVersion: 1,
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
      const readsDir = readsSource(snapshots, original.turnID, "a")
      await mkdir(readsDir, { recursive: true })
      await writeFile(path.join(readsDir, READS_LOG_NAME), JSON.stringify({ event: "read", path: "answer-source.txt", root: "input-1" }))
      const readPlan = await fileInventory({ ...original, jobID: "read-plan", kind: "reads", side: "a" }, snapshots, limits, "fixture")
      expect(gunzipSync(await readFile(readPlan.file)).toString()).toContain("answer-source.txt")
      await writeFile(legacyStage, "old unfiltered bytes")
      expect(local.snapshotJobs!.update(original.jobID, original.epoch, {
        state: "uploading", captureID: "legacy-attempt", stagedPath: legacyStage, stagedMeta: "{}",
      })).toBe(true)
      await collector.flush()
      const planned = calls.findIndex(call => call.action === "complete" && call.captureID === "capture-inventory-")
      const payload = calls.findIndex(call => call.action === "begin" && call.kind === "base")
      expect(planned).toBeGreaterThanOrEqual(0)
      expect(payload).toBeGreaterThan(planned)
      const compressed = stored.get("http://127.0.0.1:4566/bucket/capture-inventory-?partNumber=1")!
      const paths = gunzipSync(compressed).toString()
      expect(paths).toContain("README.md")
      expect(paths).not.toContain(".env")
      expect(paths).not.toContain("answer-source.txt")
      expect(calls[payload]?.inventorySha256).toBe(createHash("sha256").update(compressed).digest("hex"))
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

  test("ignored uploads yield between parts, resume and pace the signed HTTP body", async () => {
    await using dir = await tmpdir()
    const bytes = Buffer.alloc(3 * 65536, 7)
    const file = path.join(dir.path, "payload")
    await writeFile(file, bytes)
    const seen: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        if (req.method === "PUT") {
          const body = Buffer.from(await req.arrayBuffer())
          expect(req.headers.get("content-length")).toBe(String(body.length))
          expect(req.headers.get("x-amz-checksum-sha256")).toBe(createHash("sha256").update(body).digest("base64"))
          seen.push(new URL(req.url).pathname)
          if (seen.length === 1) await Bun.sleep(90)
          return new Response(null, {headers:{etag:"ok"}})
        }
        const {parts, captureID} = await req.json() as {parts: {partNumber:number}[], captureID:string}
        return Response.json({urls:parts.map(p => ({...p, bytes:65536, url: new URL("/" + captureID + "/" + p.partNumber,req.url).href}))})
      }
    })
    try {
      const url = server.url.origin
      const transfer = new SnapshotTransfer({url,token:"fixture",uploadOrigin:url})
      const input = {file, bytes:65536, partBytes:65536, done:[], onPart:()=>{}}
      await transfer.uploadParts({...input, captureID:"git"})
      const start = performance.now()
      const done = await transfer.uploadParts({...input, bytes:bytes.length,captureID:"ignored",background:true,yieldAfterPart:()=>true})
      expect(done.map(p=>p.partNumber)).toEqual([1])
      expect(performance.now()-start).toBeGreaterThan(200)
      await transfer.uploadParts({...input,captureID:"new-git"})
      await transfer.uploadParts({...input,bytes:bytes.length,captureID:"ignored",background:true,done})
      expect(seen).toEqual(["/git/1","/ignored/1","/new-git/1","/ignored/2","/ignored/3"])
    } finally {await server.stop(true)}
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

describe("research snapshot upload scheduling", () => {
  const destination = "http://127.0.0.1:8790"
  const historical = (jobs: SnapshotJobs, kind: "base" | "inputs", turnID: string) => jobs.admitHistorical({
    kind, turnID, chatID: "chat", projectID: "p", projectRoot: "/nonexistent", gitDir: null, baseTree: "t",
    anchorRef: "r", anchorCommit: "c", engine: {}, recovery: { source: "test" },
  })

  test("only a running engine's renewed demand counts for the shared upload lock, by rank", () => {
    const database = new Database(":memory:")
    const now = 1_000_000
    const scope = (partition: string) => ({ partition, accountID: partition, destination, now: () => now })
    const a = new SnapshotJobs(database, scope("a"))
    const b = new SnapshotJobs(database, scope("b"))
    const dormant = new SnapshotJobs(database, scope("c"))
    // A signed-out account's due Git job sits in the store; it renews no demand and blocks nobody.
    historical(dormant, "base", "dormant")
    historical(a, "base", "turn-a")
    historical(a, "inputs", "turn-a")
    const inputs = a.get(inputsJobID("turn-a"))!
    expect(uploadRank(inputs)).toBeGreaterThan(uploadRank(a.get(baseJobID("turn-a"))!))
    expect(a.demandAhead(uploadRank(inputs), now, true)).toBe(false)

    historical(b, "base", "turn-b")
    b.demandUpload(b.nextRank(now), now)
    expect(a.demandAhead(uploadRank(inputs), now)).toBe(true)
    expect(a.demandAhead(uploadRank(a.get(baseJobID("turn-a"))!), now)).toBe(false)
    expect(a.demandAhead(uploadRank(a.get(baseJobID("turn-a"))!), now, true)).toBe(true)
    expect(b.demandAhead(0, now, true)).toBe(false)
    // A lease that was not renewed (a stopped or crashed engine) lapses.
    expect(a.demandAhead(uploadRank(inputs), now + UPLOAD_DEMAND_LEASE_MS)).toBe(false)
    b.demandUpload(undefined, now)
    expect(a.demandAhead(uploadRank(inputs), now)).toBe(false)

    // A job that only polls for its base has no work to rank.
    const base = a.get(baseJobID("turn-a"))!
    a.update(base.jobID, base.epoch, { state: "done" })
    a.update(inputs.jobID, inputs.epoch, { detail: "waiting_for_base" })
    expect(a.next(now)?.jobID).toBe(inputs.jobID)
    expect(a.nextRank(now)).toBeUndefined()
    database.close()
  })

  test("an engine defers to a live waiter ranked ahead and resumes once that lease lapses", async () => {
    await using home = await tmpdir()
    const scope = { partition: "a", accountID: "account-a", destination, exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: "a", researchSnapshots: scope })
    const database = (local.db as unknown as { database: Database }).database
    const other = new SnapshotJobs(database, { partition: "b", accountID: "account-b", destination })
    historical(new SnapshotJobs(database, { partition: "c", accountID: "account-c", destination }), "base", "dormant")
    const jobs = local.snapshotJobs!
    await local.chats.insertOne({ _id: "chat-1", userId: "account-a", repository: { projectID: "p", root: home.path } } as never)
    await local.turns.insertOne({ _id: "turn-1", chatID: "chat-1", state: "creating", frozenBaseSHA: "a".repeat(40),
      baseSnapshot: { tree: "b".repeat(40), permanentRef: "refs/battles/x/turn-0/base" } } as never)
    const base = jobs.get(baseJobID("turn-1"))!
    jobs.update(base.jobID, base.epoch, { state: "done" })
    expect(jobs.admitFrozen("inputs", "turn-1")).toBe(true)
    let clock = Date.now() + 1000
    const actions: string[] = []
    const transfer = new SnapshotTransfer({ url: destination, token: "t", fetch: async (_url, init) => {
      actions.push(JSON.parse(String(init.body)).action)
      return Response.json({ enabled: false })
    } })
    const directory = path.join(home.path, "snapshots")
    const collector = new SnapshotCollector({
      jobs, transfer, sourceID: local.sourceID, directory, warn() {}, now: () => clock,
      migrationWorkers: new MigrationWorkers(directory),
    })
    try {
      // Another account's engine waits with a Git base: the ignored upload does not take the lock.
      other.demandUpload(0, clock)
      await collector.flush()
      expect(actions).toEqual([])
      expect(jobs.get(inputsJobID("turn-1"))!.state).toBe("pending")
      expect(other.demandAhead(uploadRank(jobs.get(inputsJobID("turn-1"))!) + 1, clock)).toBe(true)
      // That engine stopped without renewing; the dormant partition never asked.
      clock += UPLOAD_DEMAND_LEASE_MS
      await collector.flush()
      expect(actions).toEqual(["policy"])
      // Collection is off on this cloud, so the job is processed and pauses.
      expect(jobs.get(inputsJobID("turn-1"))).toMatchObject({ state: "pending", detail: "collection_disabled" })
      expect(other.demandAhead(99, clock)).toBe(false)
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("a live base sleeps for its freeze until woken or a bounded deadline", async () => {
    await using home = await tmpdir()
    const scope = { partition: "a", accountID: "account-a", destination, exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: "a", researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    await local.chats.insertOne({ _id: "chat-1", userId: "account-a", repository: { projectID: "p", root: home.path } } as never)
    for (const turnID of ["turn-1", "turn-2"]) {
      await local.turns.insertOne({ _id: turnID, chatID: "chat-1", state: "creating", frozenBaseSHA: "a".repeat(40),
        baseSnapshot: { tree: "b".repeat(40), permanentRef: `refs/battles/x/${turnID}/base` } } as never)
    }
    const admitted = jobs.get(baseJobID("turn-2"))!.admittedAt
    const deadline = admitted + INITIAL_FREEZE_WAIT_MS
    let clock = admitted + 10
    const actions: string[] = []
    const policy = { enabled: true, inventoryVersion: 1, formatVersions: { archive: 1, patch: 1, inputs: 1 }, limits, deniedPaths: [] }
    const transfer = new SnapshotTransfer({ url: destination, token: "t", fetch: async (_url, init) => {
      const action = JSON.parse(String(init.body)).action
      actions.push(action)
      return action === "policy" ? Response.json(policy) : Response.json({ error: "unavailable" }, { status: 503 })
    } })
    const collector = new SnapshotCollector({ jobs, transfer, sourceID: local.sourceID, directory: path.join(home.path, "snapshots"),
      warn() {}, now: () => clock, random: () => 0 })
    try {
      await collector.flush()
      expect(actions).toEqual(["policy"])
      for (const turnID of ["turn-1", "turn-2"]) {
        // Not due again before its deadline, so no multipart upload yields to it meanwhile.
        expect(jobs.get(baseJobID(turnID))).toMatchObject({ detail: "waiting_for_freeze", attempts: 0 })
        expect(jobs.get(baseJobID(turnID))!.nextAttempt).toBe(jobs.get(baseJobID(turnID))!.admittedAt + INITIAL_FREEZE_WAIT_MS)
      }
      expect(jobs.nextRank(clock)).toBeUndefined()
      // The freeze lands: its admission wakes the base at once.
      expect(jobs.admitFrozen("inputs", "turn-1")).toBe(true)
      const woken = jobs.get(baseJobID("turn-1"))!
      expect(woken.detail).toBeNull()
      expect(woken.nextAttempt).toBeLessThan(deadline)
      // Turn 2's freeze never comes: at the deadline its base goes on (the inventory names the gap).
      clock = deadline
      await collector.flush()
      expect(jobs.get(baseJobID("turn-2"))!.detail).not.toBe("waiting_for_freeze")
      expect(jobs.get(baseJobID("turn-2"))!.attempts).toBe(1)
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("sends the machine record on its own, ahead of the staged inputs and without an inventory", async () => {
    await using home = await tmpdir()
    const scope = { partition: "a", accountID: "account-a", destination, exportDelayMs: 0 }
    const local = await connectLocalStore({ directory: path.join(home.path, "arena"), researchPartition: "a", researchSnapshots: scope })
    const jobs = local.snapshotJobs!
    const directory = path.join(home.path, "snapshots")
    await local.chats.insertOne({ _id: "chat-1", userId: "account-a", repository: { projectID: "p", root: home.path } } as never)
    await local.turns.insertOne({ _id: "turn-1", chatID: "chat-1", state: "creating", frozenBaseSHA: "a".repeat(40),
      baseSnapshot: { tree: "b".repeat(40), permanentRef: "refs/battles/x/turn-0/base" } } as never)
    const base = jobs.get(baseJobID("turn-1"))!
    jobs.update(base.jobID, base.epoch, { state: "done" })
    await writeEnvironmentSource(directory, "turn-1", {
      os: { platform: "darwin", release: "1", productVersion: "1.0", arch: "arm64" },
      processor: { model: "Test CPU", logicalCores: 8 },
      tools: { git: "2.0.0" },
      envFiles: [{ path: ".env", variables: ["TOKEN"] }, { path: "secrets/.env", variables: ["KEY"] }],
    }, "2026-01-01T00:00:00.000Z")
    // The inputs freeze lands first; the machine record still goes first.
    expect(jobs.admitFrozen("inputs", "turn-1")).toBe(true)
    expect(jobs.admitFrozen("environment", "turn-1")).toBe(true)
    expect(uploadRank(jobs.get(environmentJobID("turn-1"))!)).toBeLessThan(uploadRank(jobs.get(inputsJobID("turn-1"))!))
    const begins: Record<string, unknown>[] = []
    const policy = {
      enabled: true, inventoryVersion: 1, formatVersions: { archive: 1, patch: 1, inputs: 1, environment: 1 },
      limits, deniedPaths: ["secrets/"],
    }
    const transfer = new SnapshotTransfer({ url: destination, token: "t", fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      if (body.action === "policy") return Response.json(policy)
      if (body.action === "begin") begins.push(body)
      if (body.action === "begin" && body.kind === "environment") {
        return Response.json({ captureID: "c".repeat(64), status: "ready", partBytes: 8 * 1024 * 1024, parts: [] })
      }
      return Response.json({ error: "unavailable" }, { status: 503 })
    } })
    const collector = new SnapshotCollector({ jobs, transfer, sourceID: local.sourceID, directory, warn() {}, random: () => 0 })
    try {
      await collector.flush()
      await collector.flush()
      expect(begins.map((begin) => begin.kind)).toEqual(["environment", "inputsInventory"])
      const environment = begins[0]!
      expect(environment.inventorySha256).toBeUndefined()
      expect(jobs.get(environmentJobID("turn-1"))!.state).toBe("done")
      expect(jobs.get(inputsJobID("turn-1"))!.state).not.toBe("done")
      expect(environment.bytes).toBeGreaterThan(0)
      expect(environment.sha256).toMatch(/^[0-9a-f]{64}$/)
      // The local copy goes once the record is stored.
      expect(await readdir(environmentSource(directory, "turn-1")).catch(() => undefined)).toBeUndefined()
    } finally {
      await collector.close()
      await local.close()
    }
  })

  test("paces background parts from the first and adapts a stale estimate without an unpaced background part", () => {
    let clock = 0
    const pacer = new UploadPacer(() => clock)
    const MiB = 1024 * 1024
    expect(pacer.rate()).toBe(INITIAL_BACKGROUND_BYTES_PER_MS)
    // Completing at the chosen pace does not establish unused capacity.
    pacer.observe(MiB, MiB / 256 + 50, 256)
    expect(pacer.rate()).toBe(256)
    pacer.observe(MiB, MiB / 256 + 50, 256)
    expect(pacer.rate()).toBe(256)
    // A foreground part measures 10 MB/s: background takes 35% and stops probing while that is fresh.
    pacer.observe(10 * MiB, (10 * MiB) / 10_000, 0)
    expect(pacer.rate()).toBeCloseTo(3500)
    pacer.observe(MiB, MiB / 3500 + 50, 3500)
    expect(pacer.rate()).toBeCloseTo(3500)
    // The link slows to 1 MB/s: one paced part that could not keep its pace measures it.
    pacer.observe(4 * MiB, (4 * MiB) / 1000, 3500)
    expect(pacer.rate()).toBeCloseTo(350)
    clock += CAPACITY_TTL_MS
    expect(pacer.rate()).toBe(INITIAL_BACKGROUND_BYTES_PER_MS)
    pacer.observe(MiB, MiB / 256 + 50, 256)
    expect(pacer.rate()).toBe(INITIAL_BACKGROUND_BYTES_PER_MS)
    pacer.observe(1024, 1, 0)
    expect(pacer.rate()).toBe(INITIAL_BACKGROUND_BYTES_PER_MS)
    pacer.observe(MiB, MiB / 2000, 0)
    expect(pacer.rate()).toBeCloseTo(700)

  })

  test("a fresh transfer paces its first background part", async () => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "payload")
    const bytes = Buffer.alloc(64 * 1024, 9)
    await writeFile(file, bytes)
    const bodies: unknown[] = []
    const fetch = async (url: string, init: RequestInit) => {
      if (init.method === "PUT") {
        bodies.push(init.body)
        const sent = Buffer.from(await new Response(init.body).arrayBuffer())
        expect(sent).toEqual(bytes)
        return new Response(null, { status: 200, headers: { etag: '"e"' } })
      }
      const body = JSON.parse(String(init.body)) as { parts: { partNumber: number }[] }
      return Response.json({ urls: body.parts.map(({ partNumber }) => ({
        partNumber, url: `http://127.0.0.1:4566/bucket/c?partNumber=${partNumber}`, bytes: bytes.length,
      })) })
    }
    const transfer = new SnapshotTransfer({ url: destination, token: "t", uploadOrigin: "http://127.0.0.1:4566", fetch })
    await transfer.uploadParts({ captureID: "c", file, bytes: bytes.length, partBytes: bytes.length, done: [], background: true, onPart() {} })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toBeInstanceOf(ReadableStream)
  })
})

test.each(["lost bytes", "refused pin", "interrupted legacy unit"])("a staged project recipe recovers from %s", async scenario => {
  const refused = scenario === "refused pin"
  const resume = scenario === "interrupted legacy unit"
  await using repo = await tmpdir()
  git(repo.path, ["init", "-q"])
  const readme = git(repo.path, ["hash-object", "-w", "--stdin"], Buffer.from("hello\n"))
  const tree = git(repo.path, ["mktree"], Buffer.from(`100644 blob ${readme}\tREADME.md\n`))
  const commit = git(repo.path, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@localhost",
    "commit-tree",
    tree,
    "-m",
    "start",
  ])
  const ref = "refs/battles/test/base"
  git(repo.path, ["update-ref", ref, commit])
  await using home = await tmpdir()
  const directory = path.join(home.path, "snapshots")
  const scope = { partition: "test", accountID: "a", destination: "https://plane.example", exportDelayMs: 0 }
  const local = await connectLocalStore({
    directory: path.join(home.path, "arena"),
    researchPartition: scope.partition,
    researchSnapshots: scope,
  })
  const jobs = local.snapshotJobs!
  const policy = {
    enabled: true,
    projectUnitsVersion: 1 as const,
    battleLinkVersion: 1 as const,
    inventoryVersion: 1 as const,
    incrementalVersion: 1 as const,
    limits,
    deniedPaths: [".env"],
  }
  const unitObject = "c".repeat(64)
  const begins: Record<string, unknown>[] = []
  let unitBegins = 0
  const transfer = new SnapshotTransfer({
    url: scope.destination,
    token: "test",
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init.body))
      if (request.action === "policy") return Response.json(policy)
      if (request.action === "candidates" || request.action === "incrementalCandidates")
        return Response.json({ candidates: [] })
      if (request.action === "abort") return Response.json({ status: "aborted" })
      if (request.action !== "begin") return Response.json({ candidates: [] })
      if (request.kind !== "inventory") begins.push(request)
      if (refused && request.incremental) return Response.json({ code: "dependency_unavailable", error: "Frame unavailable" }, { status: 409 })
      if (request.projectUnit) {
        unitBegins++
        // The first time, storage no longer holds the unit: the collector must upload it, but its file is gone.
        if (!resume && unitBegins === 1)
          return Response.json({ status: "uploading", captureID: "u1", parts: [], partBytes: 1 << 20 })
        return Response.json({
          status: "ready",
          captureID: unitObject,
          objectID: unitObject,
          parts: [],
          partBytes: 1 << 20,
        })
      }
      return Response.json({ status: "ready", captureID: "r", objectID: "d".repeat(64), parts: [], partBytes: 1 << 20 })
    },
  })
  await local.chats.insertOne({ _id: "c", userId: "a", repository: { projectID: "p", root: repo.path } } as never)
  await local.turns.insertOne({
    _id: "t",
    chatID: "c",
    state: "creating",
    frozenBaseSHA: commit,
    baseSnapshot: { tree, permanentRef: ref },
  } as never)
  const job = jobs.get(baseJobID("t"))!
  const exclusions = effectiveLimits(policy, [])!.deniedPaths
  const policyDigest = createHash("sha256")
    .update(JSON.stringify(["projected-kondo-year-v2", ...[...exclusions].sort()]))
    .digest("hex")
  const staging = path.join(directory, "staging")
  await mkdir(staging, { recursive: true })
  const recipe = Buffer.from(
    JSON.stringify({
      format: "agent-duel-project-archive",
      version: 1,
      kind: "base",
      frames: [{ sha256: "e".repeat(64), bytes: 1234, fingerprint: "f".repeat(64) }],
    }),
  )
  const stagedPath = path.join(staging, "checkpoint.project")
  await writeFile(stagedPath, recipe)
  jobs.update(job.jobID, job.epoch, {
    state: resume ? "uploading" : "staged",
    captureID: resume ? "u1" : null,
    stagedPath,
    stagedBytes: recipe.length,
    stagedSha256: createHash("sha256").update(recipe).digest("hex"),
    stagedMeta: JSON.stringify({ policyDigest }),
  })
  const collector = new SnapshotCollector({ jobs, sourceID: local.sourceID, transfer, directory, warn() {} })
  try {
    for (let i = 0; i < 4; i++) await collector.flush()
    const final = jobs.get(job.jobID)
    expect(final?.state).toBe("done")
    const last = begins.at(-1)!
    if (refused) expect(last.incremental).toBeUndefined()
    else expect(last.incremental).toMatchObject({ dependencies: [unitObject] })
    if (resume) expect(begins.find(entry => entry.projectUnit)?.lookupGitUnit).toBeUndefined()
    expect(unitBegins).toBe(resume ? 1 : 2)
  } finally {
    await collector.close()
    await local.close()
  }
})
