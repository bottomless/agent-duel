import { describe, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { chmod, cp, lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { gunzipSync, zstdDecompressSync } from "node:zlib"
import { captureEnvironment, connection, environmentSource, exportEnvironment, gitSettings, redactGitText } from "../../src/arena/research-snapshot/environment"
import { checkoutOf } from "../../src/arena/research-snapshot/services"
import { ProjectFrameCache } from "../../src/arena/research-snapshot/project-frame-cache"
import {
  exportInputsArchive,
  exportReadsArchive,
  inputsSource,
  INPUTS_DIGEST_NAME,
  INPUTS_META_NAME,
  READS_META_NAME,
  readsSource,
  repoSource,
} from "../../src/arena/research-snapshot/inputs-archive"
import { SnapshotInputs, type FreezeEntry, type ReadChunk } from "../../src/arena/research-snapshot/inputs"
import type { EffectiveLimits } from "../../src/arena/research-snapshot/policy"
import { freezeRepository, readRepoRecord, verifyRepoBundle } from "../../src/arena/research-snapshot/repo-bundle"
import { tmpdir } from "../../../core/test/fixture/tmpdir"

const limits: EffectiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 10_000,
  maxPatchBytes: 16 * 1024 * 1024,
  deniedPaths: ["*.pem"],
}

// An isolated Git: no system or global configuration can change what these fixtures contain.
function git(cwd: string, args: string[], stdin?: Uint8Array) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: stdin ?? "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@localhost",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@localhost",
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

async function commit(root: string, file: string, content: string, message: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), content)
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", message])
  return git(root, ["rev-parse", "HEAD"])
}

interface TarEntry {
  path: string
  type: string
  link?: string
  mode?: string
  data: Buffer
}

/** A minimal pax reader written for this test, independent of the exporter. */
function readTar(file: Buffer) {
  const archive = zstdDecompressSync(file)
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
      path: (pax.get("path") ?? name.subarray(0, name.indexOf(0) < 0 ? 100 : name.indexOf(0))).toString("utf8"),
      type,
      link: pax.get("linkpath")?.toString("utf8"),
      mode: pax.get("AGENTDUEL.mode")?.toString("latin1"),
      data: Buffer.from(data),
    })
    pax = new Map()
  }
  return entries
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

const entry = (relativePath: string, type: FreezeEntry["type"]): FreezeEntry => ({ relativePath, type, state: "copied" })

function fakeJobs(root: string | undefined) {
  const admitted: { kind: string; turnID: string; skip?: { reason: string; detail: string } }[] = []
  return {
    admitted,
    repositoryOf: () => (root ? { root } : undefined),
    admitFrozen(kind: "inputs" | "repo" | "environment", turnID: string, skip?: { reason: string; detail: string }) {
      admitted.push({ kind, turnID, ...(skip ? { skip } : {}) })
      return true
    },
  }
}

// A plain copy, so the fixtures do not depend on the filesystem's copy-on-write support.
const copyClone = async (source: string, target: string) => {
  await cp(source, target, { recursive: true, verbatimSymlinks: true })
  return "test-copy"
}

/** What the read tool's file handle would answer for the whole file at this moment. */
async function whole(file: string): Promise<ReadChunk[]> {
  const bytes = await readFile(file)
  return [{ path: file, offset: 0, bytes, size: bytes.length }]
}

describe("staged inputs", () => {
  test("skips empty project groups and bounds the combined staging bytes before upload", async () => {
    await using dir = await tmpdir()
    const tree = path.join(dir.path, "ignored")
    await mkdir(tree)
    const roots = [
      { path: "a", type: "symlink" },
      { path: "b", type: "symlink" },
      { path: "one", type: "file" },
      { path: "two", type: "file" },
    ]
    for (const { path: name, type } of roots) {
      if (type === "symlink") await symlink("/outside", path.join(tree, name))
      else await writeFile(path.join(tree, name), randomBytes(3000))
    }
    await writeFile(
      path.join(dir.path, "frozen.json"),
      JSON.stringify({
        format: "agent-duel-frozen-inputs",
        formatVersion: 1,
        frozenAt: "test",
        roots: roots.map((root) => ({ ...root, method: "copy" })),
        omitted: [],
        notStaged: [],
      }),
    )
    const options = { source: dir.path, baseTree: "0".repeat(40), engine: {}, projectUnits: true }
    const dest = path.join(dir.path, "budget")
    await expect(
      exportInputsArchive({ ...options, destination: dest, limits: { ...limits, maxArchiveBytes: 5000 } }),
    ).rejects.toMatchObject({ reason: "archive_too_large" })
    expect(await lstat(dest + ".units").catch(() => null)).toBeNull()
    expect(await lstat(dest + ".project").catch(() => null)).toBeNull()
    const staged = await exportInputsArchive({ ...options, destination: dest, limits })
    const recipe = JSON.parse(await readFile(staged.path, "utf8"))
    expect(recipe.frames.filter((frame: { fingerprint?: string }) => frame.fingerprint)).toHaveLength(2)
    expect(staged.diagnostics.omittedByReason.absolute_symlink).toBe(2)
  })

  test("reuses a verified frozen folder and invalidates it for same-size edits or a permission change", async () => {
    await using dir = await tmpdir()
    const source = path.join(dir.path, "ignored/cache")
    await mkdir(source, { recursive: true })
    const file = path.join(source, "value")
    await writeFile(file, "one")
    await writeFile(
      path.join(dir.path, "frozen.json"),
      JSON.stringify({
        format: "agent-duel-frozen-inputs",
        formatVersion: 1,
        frozenAt: "2026-12-10",
        roots: [{ path: "cache", type: "directory", method: "test-copy" }],
        omitted: [],
        notStaged: [],
      }),
    )
    const frameCache = new ProjectFrameCache()
    async function run(name: string, frozen = dir.path) {
      const destination = path.join(dir.path, name)
      const staged = await exportInputsArchive({
        source: frozen,
        baseTree: "0".repeat(40),
        limits,
        engine: {},
        projectUnits: true,
        frameCache,
        frameScope: "project-a",
        destination,
      })
      const frame = JSON.parse(await readFile(staged.path, "utf8")).frames[1]
      const packaged = await lstat(path.join(destination + ".units", "1")).then(
        () => true,
        () => false,
      )
      return { fingerprint: frame.fingerprint, digest: staged.diagnostics.contentDigest, packaged }
    }
    const first = await run("a")
    expect(first.packaged).toBe(true)
    expect(await run("b")).toEqual({ ...first, packaged: false })
    await using clone = await tmpdir()
    await cp(path.join(dir.path, "ignored"), path.join(clone.path, "ignored"), { recursive: true })
    await cp(path.join(dir.path, "frozen.json"), path.join(clone.path, "frozen.json"))
    expect(await run("clone", clone.path)).toEqual({ ...first, packaged: false })
    await writeFile(file, "two")
    const changed = await run("c")
    expect(changed.packaged).toBe(true)
    expect(changed.fingerprint).not.toBe(first.fingerprint)
    await chmod(file, 0o755)
    const mode = await run("d")
    expect(mode.fingerprint).not.toBe(changed.fingerprint)
    expect(mode.packaged).toBe(true)
  })

  test("historical archives describe only the files they retain under the current policy", async () => {
    await using dir = await tmpdir()
    const files = ["local.csv", "excluded.csv"]
    await mkdir(path.join(dir.path, "ignored"))
    for (const file of files) await writeFile(path.join(dir.path, "ignored", file), file)
    await writeFile(path.join(dir.path, "frozen.json"), JSON.stringify({
      format: "agent-duel-frozen-inputs", formatVersion: 1, frozenAt: "2026-01-01",
      roots: files.map((path) => ({ path, type: "file", method: "historical_copy" })), omitted: [], notStaged: [],
      recovery: { kind: "historical", collectedAt: "2026-02-01", files: files.map((path) => ({ path, source: "project" })) },
    }))
    const packaged = await exportInputsArchive({
      source: dir.path, baseTree: "0".repeat(40), limits: { ...limits, deniedPaths: ["excluded.csv"] },
      destination: path.join(dir.path, "inputs.tar.zst"), engine: {},
    })
    const metadata = readTar(await readFile(packaged.path)).find((entry) => entry.path === INPUTS_META_NAME)!
    expect(JSON.parse(metadata.data.toString()).recovery.files).toEqual([{ path: "local.csv", source: "project" }])
  })

  test("freezes the staged ignored roots once and packages them with modes and symlinks", async () => {
    const dir = await tmpdir()
    const root = path.join(dir.path, "project")
    // A staged contestant worktree and its host repository, as staging leaves them.
    const staged = path.join(dir.path, "worktree-a")
    const directory = path.join(dir.path, "snapshots")
    await mkdir(root, { recursive: true })
    await mkdir(path.join(staged, "node_modules", "pkg"), { recursive: true })
    git(root, ["init", "-q", "-b", "main"])
    const head = await commit(root, "README.md", "hello\n", "first")
    git(dir.path, ["clone", "-q", "--bare", root, `${staged}.git`])
    const nested = path.join(staged, "node_modules", "pkg", "run.sh")
    await writeFile(nested, "#!/bin/sh\necho one\n")
    await chmod(nested, 0o755)
    await symlink("run.sh", path.join(staged, "node_modules", "pkg", "link"))
    await writeFile(path.join(staged, "node_modules", "pkg", "server.pem"), "nested secret\n")
    await writeFile(path.join(staged, "local.db"), "db\n")
    await writeFile(
      path.join(staged, ".env"),
      'TOKEN="secret-value\nFAKE=not_a_key\n"\nexport API_URL=secret-url\n' +
        // Only the scheme, whether the host is this machine, and the port may leave.
        "DATABASE_URL=postgres://secret-user:secret-pass@localhost:5433/secret-db?sslmode=disable # local\n" +
        "REMOTE='https://secret-host.example.com/secret-path'\n",
    )
    await writeFile(path.join(staged, "node_modules/pkg/.ENV.local"), "INNER=secret-inner\n")
    await symlink(path.join(staged, ".env"), path.join(staged, "node_modules/pkg/.env.link"))

    const jobs = fakeJobs(root)
    // No copy-on-write here: the roots are copied byte for byte within the turn's allowance.
    const inputs = new SnapshotInputs({ directory, jobs, clone: async () => undefined })
    const outcome = await inputs.freeze({
      turnID: "turn-1",
      stagedRoot: staged,
      head,
      entries: [
        entry("node_modules", "directory"),
        entry("local.db", "file"),
        entry(".env", "file"),
        entry("moved.cache", "file"),
        { relativePath: "huge", type: "directory", state: "omitted", omissionReason: "ignored_total_limit" },
      ],
    })
    expect(outcome).toBe("frozen")
    // The contestant starts and rewrites a nested file; a commit lands in the user's repository.
    await writeFile(nested, "#!/bin/sh\necho two\n")
    await commit(root, "later.txt", "later\n", "after staging")
    await inputs.flush()
    expect(jobs.admitted).toEqual([
      { kind: "inputs", turnID: "turn-1" },
      { kind: "environment", turnID: "turn-1" },
      { kind: "repo", turnID: "turn-1" },
    ])
    expect((await readRepoRecord(repoSource(directory, "turn-1")))?.refs).toEqual([{ name: "refs/heads/main", oid: head }])
    expect(await inputs.freeze({ turnID: "turn-1", stagedRoot: staged, entries: [] })).toBe("exists")

    const packaged = await exportInputsArchive({
      source: inputsSource(directory, "turn-1"),
      baseTree: "0".repeat(40),
      limits,
      destination: path.join(dir.path, "inputs.tar.zst"),
      engine: {},
    })
    const entries = readTar(await readFile(packaged.path))
    const byPath = new Map(entries.map((item) => [item.path, item]))
    expect(byPath.get("ignored/node_modules/pkg/run.sh")?.data.toString()).toBe("#!/bin/sh\necho one\n")
    expect(byPath.get("ignored/node_modules/pkg/run.sh")?.mode).toBe("100755")
    expect(byPath.get("ignored/node_modules/pkg/link")?.link).toBe("run.sh")
    expect(byPath.get("ignored/node_modules/pkg/link")?.mode).toBe("120000")
    expect(byPath.get("ignored/local.db")?.data.toString()).toBe("db\n")
    expect(entries.some((item) => item.path.includes(".env") || item.path.endsWith(".pem") || item.path.includes("moved"))).toBe(false)

    const meta = JSON.parse(byPath.get(INPUTS_META_NAME)!.data.toString())
    // The machine record travels on its own, never inside the staged inputs.
    expect(meta.environment).toBeUndefined()
    const machine = await exportEnvironment({
      source: environmentSource(directory, "turn-1"),
      baseTree: "0".repeat(40),
      limits,
      destination: path.join(dir.path, "environment.json.gz"),
      engine: { agentDuelVersion: "test" },
    })
    const environment = JSON.parse(gunzipSync(await readFile(machine.path)).toString())
    expect(machine.sha256).toBe(createHash("sha256").update(await readFile(machine.path)).digest("hex"))
    expect(environment.format).toBe("agent-duel-environment")
    expect(environment.baseTree).toBe("0".repeat(40))
    expect(environment.engine).toEqual({ agentDuelVersion: "test" })
    const dotenv = {
      path: ".env",
      variables: ["API_URL", "DATABASE_URL", "REMOTE", "TOKEN"],
      connections: [
        { variable: "DATABASE_URL", scheme: "postgres", local: true, port: 5433 },
        { variable: "REMOTE", scheme: "https", local: false },
      ],
    }
    expect(environment.envFiles).toEqual([dotenv, { path: "node_modules/pkg/.ENV.local", variables: ["INNER"] }])
    // No value leaves the machine, also one that points at it: only names and what a URL connects to.
    const text = gunzipSync(await readFile(machine.path)).toString()
    expect(text).not.toMatch(/secret-|not_a_key|sslmode/)
    expect(environment.locale.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(environment.shell.variables).toContain("PATH")
    expect(environment.services).toBeDefined()
    expect(environment.os.platform).toBe(process.platform)
    expect(environment.processor.logicalCores).toBeGreaterThan(0)
    expect(environment.tools.git).toMatch(/^\d+\.\d+/)
    // Nothing else leaves: not the token, the remote URL, or a value in another file.
    const withoutLocal = JSON.stringify({ ...environment, envFiles: environment.envFiles.map(({ local: _local, ...file }: { local?: unknown }) => file) })
    expect(withoutLocal).not.toContain("secret-")
    // A path the control plane denies loses even its dotenv names.
    const denied = await exportEnvironment({
      source: environmentSource(directory, "turn-1"),
      baseTree: "0".repeat(40),
      limits: { ...limits, deniedPaths: ["node_modules/"] },
      destination: path.join(dir.path, "environment-denied.json.gz"),
      engine: {},
    })
    expect(JSON.parse(gunzipSync(await readFile(denied.path)).toString()).envFiles).toEqual([dotenv])
    expect(await readFile(path.join(inputsSource(directory,"turn-1"), "ignored/node_modules/pkg/.ENV.local"), "utf8")).toBe("")
    const reasons = Object.fromEntries(meta.omitted.map((item: { path: string; reason: string }) => [item.path, item.reason]))
    expect(reasons[".env"]).toBe("denied_path")
    expect(reasons["moved.cache"]).toBe("not_in_staged_worktree")
    expect(meta.roots.map((frozen: { method: string }) => frozen.method)).toEqual(["copy", "filtered_copy"])
    expect(reasons["node_modules/pkg/server.pem"]).toBe("denied_path")
    expect(meta.notStaged).toEqual([{ path: "huge", reason: "ignored_total_limit" }])
    expect(JSON.stringify(meta)).not.toContain(dir.path)

    // The content digest is recomputable from the entries alone.
    const digest = createHash("sha256")
    for (const item of entries) {
      if (!item.path.startsWith("ignored/")) continue
      const relative = item.path.slice("ignored/".length)
      const [letter, content] =
        item.type === "5" ? ["d", ""] : item.type === "2" ? ["l", sha256(item.link!)] : ["f", sha256(item.data)]
      digest.update(Buffer.concat([Buffer.from(`${letter} ${item.mode} ${relative}`), Buffer.from([0]), Buffer.from(`${content}\n`)]))
    }
    const recorded = JSON.parse(byPath.get(INPUTS_DIGEST_NAME)!.data.toString())
    expect(recorded.contentDigest).toBe(digest.digest("hex"))
    expect(packaged.diagnostics.contentDigest).toBe(recorded.contentDigest)
  })

  test("freezes nothing for a turn that is not collected", async () => {
    const dir = await tmpdir()
    const jobs = fakeJobs(undefined)
    const inputs = new SnapshotInputs({ directory: path.join(dir.path, "snapshots"), jobs, clone: copyClone })
    expect(await inputs.freeze({ turnID: "turn-1", stagedRoot: dir.path, entries: [] })).toBe("not_collected")
    expect(jobs.admitted).toEqual([])
  })

  test("keeps the machine record when copying the roots fails", async () => {
    const dir = await tmpdir()
    const staged = path.join(dir.path, "worktree-a")
    const directory = path.join(dir.path, "snapshots")
    await mkdir(staged, { recursive: true })
    await writeFile(path.join(staged, "local.db"), "db\n")
    const jobs = fakeJobs(dir.path)
    const inputs = new SnapshotInputs({
      directory,
      jobs,
      clone: async () => undefined,
      // Reading the copy allowance is the first step of the copy: make the whole copy throw.
      get plainCopy(): { bytes: number; files: number; ms: number } {
        throw Object.assign(new Error("copy failed"), { code: "EIO" })
      },
    })
    expect(await inputs.freeze({ turnID: "turn-1", stagedRoot: staged, entries: [entry("local.db", "file")] })).toBe("failed")
    expect(jobs.admitted.slice(0, 2)).toEqual([
      { kind: "inputs", turnID: "turn-1", skip: { reason: "inputs_not_frozen", detail: "freeze_failed:EIO" } },
      { kind: "environment", turnID: "turn-1" },
    ])
    const machine = await exportEnvironment({
      source: environmentSource(directory, "turn-1"),
      baseTree: "0".repeat(40),
      limits,
      destination: path.join(dir.path, "environment.json.gz"),
      engine: {},
    })
    expect(JSON.parse(gunzipSync(await readFile(machine.path)).toString()).os.platform).toBe(process.platform)
  })

  test("leaves a root out whole when a plain copy does not fit the allowance", async () => {
    const dir = await tmpdir()
    const staged = path.join(dir.path, "worktree-a")
    const directory = path.join(dir.path, "snapshots")
    await mkdir(path.join(staged, "cache"), { recursive: true })
    // Twelve bytes in two files against an allowance of ten: the second file does not fit.
    await writeFile(path.join(staged, "cache", "a"), "123456")
    await writeFile(path.join(staged, "cache", "b"), "123456")
    await writeFile(path.join(staged, "small.txt"), "kept\n")
    const inputs = new SnapshotInputs({
      directory,
      jobs: fakeJobs(dir.path),
      clone: async () => undefined,
      plainCopy: { bytes: 10, files: 100, ms: 60_000 },
    })
    await inputs.freeze({ turnID: "turn-1", stagedRoot: staged, entries: [entry("cache", "directory"), entry("small.txt", "file")] })
    const record = JSON.parse(await readFile(path.join(inputsSource(directory, "turn-1"), "frozen.json"), "utf8"))
    expect(record.omitted).toEqual([{ path: "cache", reason: "plain_copy_budget" }])
    // Nothing of the refused root stays on disk, and a root that fits is still kept.
    expect(await lstat(path.join(inputsSource(directory, "turn-1"), "ignored", "cache")).catch(() => undefined)).toBeUndefined()
    expect(record.roots).toEqual([{ path: "small.txt", type: "file", method: "copy" }])
  })
})

describe("history bundle", () => {
  async function fixture() {
    const dir = await tmpdir()
    const root = path.join(dir.path, "project")
    await mkdir(root, { recursive: true })
    git(root, ["init", "-q", "-b", "main"])
    const first = await commit(root, "README.md", "one\n", "first")
    await commit(root, "old.pem", "an old key\n", "add a key")
    // The same bytes under a second, innocent name: the object listing shows one name per object.
    await commit(root, "a-copy.txt", "an old key\n", "copy the key")
    git(root, ["rm", "-q", "old.pem"])
    git(root, ["commit", "-q", "-m", "remove the key"])
    git(root, ["tag", "-a", "v1", "-m", "one", first])
    git(root, ["checkout", "-q", "-b", "feature"])
    const feature = await commit(root, "feature.txt", "feature\n", "feature work")
    // Arena's own refs and the stash never leave the machine.
    git(root, ["update-ref", "refs/heads/agent-duel/side-a", feature])
    git(root, ["update-ref", "refs/battles/turn/base", feature])
    git(root, ["checkout", "-q", "--detach", first])
    return { dir, root, first, feature }
  }

  test("bundles the refs as frozen and restores them in a fresh repository", async () => {
    const { dir, root, first, feature } = await fixture()
    const source = path.join(dir.path, "repo-source")
    const record = await freezeRepository({ repository: { root }, destination: source, head: first, now: "2026-01-01T00:00:00.000Z" })
    expect(record.head).toEqual({ oid: first, ref: null })
    expect(record.refs.map((ref) => ref.name).sort()).toEqual(["refs/heads/feature", "refs/heads/main", "refs/tags/v1"])

    // A ref that moves after the freeze is not in the bundle a retry sends.
    git(root, ["checkout", "-q", "feature"])
    const later = await commit(root, "later.txt", "later\n", "after the freeze")
    const scratch = path.join(dir.path, "scratch")
    await mkdir(scratch)
    const staged = await verifyRepoBundle({ source, limits: { ...limits, deniedPaths: [] }, scratch })
    expect(staged.diagnostics.refsDigest).toBe(record.refsDigest)
    expect(staged.diagnostics).toMatchObject({ branches: 2, tags: 1, remotes: 0 })
    expect(staged.sha256).toBe(sha256(await readFile(staged.path)))

    const fresh = path.join(dir.path, "fresh.git")
    git(dir.path, ["init", "-q", "--bare", fresh])
    git(fresh, ["fetch", "-q", "--no-tags", staged.path, "+refs/*:refs/*", "+HEAD:refs/restored/HEAD"])
    const restored = git(fresh, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"]).split("\n").sort()
    expect(restored).toEqual(record.refs.map((ref) => `${ref.oid} ${ref.name}`).sort())
    expect(git(fresh, ["rev-parse", "refs/restored/HEAD"])).toBe(first)
    // History that HEAD does not reach came along; the later commit did not.
    expect(git(fresh, ["cat-file", "-t", feature])).toBe("commit")
    expect(git(fresh, ["cat-file", "-t", "refs/tags/v1"])).toBe("tag")
    expect(() => git(fresh, ["cat-file", "-e", later])).toThrow()
    // Arena's own refs stay behind.
    expect(git(fresh, ["for-each-ref", "refs/heads/agent-duel", "refs/battles"])).toBe("")
  })

  test("removes denied historical files while retaining branches, tags, merges and allowed copies", async () => {
    const { dir, root, first, feature } = await fixture()
    git(root, ["checkout", "-q", "main"])
    await commit(root, "config/.ENV.example", "unique excluded bytes\n", "add configuration template")
    const secret = git(root, ["rev-parse", "HEAD:config/.ENV.example"])
    git(root, ["merge", "-q", "--no-ff", "-m", "merge feature", "feature"])
    git(root, ["tag", "-a", "after-merge", "-m", "release notes"])
    git(root, ["tag", "-a", "outer", "-m", "outer notes", "after-merge"])
    const originalHead = git(root, ["rev-parse", "HEAD"])
    const source = path.join(dir.path, "repo-source")
    const record = await freezeRepository({ repository: { root }, destination: source, now: new Date().toISOString() })
    const scratch = path.join(dir.path, "scratch")
    await mkdir(scratch)
    const staged = await verifyRepoBundle({ source, limits: { ...limits, deniedPaths: ["*.pem", ".env.*"] }, scratch })
    expect(staged.path).not.toBe(path.join(source, "repo.bundle"))
    expect(staged.diagnostics.refsDigest).not.toBe(record.refsDigest)
    expect(staged.diagnostics.excludedPaths).toBeGreaterThan(0)
    const fresh = path.join(dir.path, "restored.git")
    git(dir.path, ["init", "-q", "--bare", fresh])
    git(fresh, ["fetch", "-q", "--no-tags", staged.path, "+refs/*:refs/*"])
    expect(git(fresh, ["show", "main:a-copy.txt"])).toBe("an old key")
    expect(git(fresh, ["show", "main:feature.txt"])).toBe("feature")
    expect(git(fresh, ["log", "--all", "--format=%H", "--", "config/.ENV.example", "old.pem"])).toBe("")
    expect(git(fresh, ["rev-parse", "main^2"])).toBe(git(fresh, ["rev-parse", "feature"]))
    expect(git(fresh, ["rev-parse", "v1^{}"])).toBe(first)
    expect(git(fresh, ["rev-parse", "outer^{}"])).toBe(staged.diagnostics.head.oid!)
    expect(git(fresh, ["cat-file", "tag", "outer"])).toContain("outer notes")
    expect(() => git(fresh, ["cat-file", "-e", originalHead])).toThrow()
    expect(() => git(fresh, ["cat-file", "-e", secret])).toThrow()
    expect(() => git(fresh, ["cat-file", "-e", feature])).toThrow()
    expect(git(root, ["rev-parse", "HEAD"])).toBe(originalHead)
  })

  test("projects trees reached only through tags and omits standalone blob refs", async () => {
    const dir = await tmpdir()
    const root = path.join(dir.path, "project")
    await mkdir(root, { recursive: true })
    git(root, ["init", "-q", "-b", "main"])
    const blob = git(root, ["hash-object", "-w", "--stdin"], Buffer.from("a key\n"))
    const tree = git(root, ["mktree"], Buffer.from(`100644 blob ${blob}\ta-copy.txt\n100644 blob ${blob}\tserver.pem\n`))
    git(root, ["tag", "-a", "tagged-tree", "-m", "a tree", tree])
    git(root, ["tag", "tagged-blob", blob])
    const source = path.join(dir.path, "source")
    const scratch = path.join(dir.path, "scratch")
    await mkdir(scratch)
    await freezeRepository({ repository: { root }, destination: source, now: new Date().toISOString() })
    const result = await verifyRepoBundle({ source, limits, scratch })
    expect(result.diagnostics.omittedRefs).toBe(1)
    const fresh = path.join(dir.path, "fresh.git")
    git(dir.path, ["init", "-q", "--bare", fresh])
    git(fresh, ["fetch", "-q", "--no-tags", result.path, "+refs/*:refs/*"])
    expect(git(fresh, ["ls-tree", "-r", "--name-only", "tagged-tree^{}"])).toBe("a-copy.txt")
    expect(git(fresh, ["tag", "-l"])).toBe("tagged-tree")
  })

  test("only the retained bytes count toward the history size limit, including for HEAD-only recovery", async () => {
    const { dir, root } = await fixture()
    git(root, ["checkout", "-q", "main"])
    await writeFile(path.join(root, "private.pem"), crypto.getRandomValues(new Uint8Array(64 * 1024)))
    git(root, ["add", "private.pem"])
    git(root, ["commit", "-q", "-m", "large key"])
    const source = path.join(dir.path, "source")
    const original = await freezeRepository({
      repository: { root }, destination: source, now: new Date().toISOString(),
      frozen: { objectFormat: "sha1", shallow: false, head: { oid: git(root, ["rev-parse", "HEAD"]), ref: null }, refs: [] },
    })
    expect(original.bundleBytes).toBeGreaterThan(32_768)
    const scratch = path.join(dir.path, "scratch")
    await mkdir(scratch)
    const result = await verifyRepoBundle({ source, limits: { ...limits, maxRepoBytes: 32_768 }, scratch })
    expect(result.bytes).toBeLessThan(32_768)
    expect(git(root, ["bundle", "list-heads", result.path])).toBe(`${result.diagnostics.head.oid} HEAD`)
    const over = path.join(dir.path, "over")
    await mkdir(over)
    await expect(verifyRepoBundle({ source, limits: { ...limits, maxRepoBytes: 10 }, scratch: over }))
      .rejects.toMatchObject({ reason: "archive_too_large" })
  })

  test("retains the available history of an already shallow checkout", async () => {
    const {dir, root} = await fixture()
    const shallow = path.join(dir.path, "shallow")
    git(dir.path, ["clone", "-q", "--depth", "1", "--branch", "main", `file://${root}`, shallow])
    const source = path.join(dir.path, "s")
    await freezeRepository({repository: {root:shallow}, destination:source, now:new Date().toISOString()})
    const scratch = path.join(dir.path, "check")
    await mkdir(scratch)
    const result = await verifyRepoBundle({source, limits, scratch})
    expect(result.diagnostics.shallowCount).toBe(1)
  })

  test.each([
    ["dormant", "2026-01-01T00:00:00Z", "2028-01-01T00:00:00Z"],
    ["active", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
    ["future-dated", "2027-06-01T00:00:00Z", "2026-01-01T00:00:00Z"],
  ])("%s repository restores the last year of history", async (_, tipDate, frozenAt) => {
    const dir = await tmpdir()
    const root = dir.path
    git(root, ["init", "-q", "-b", "main"])
    const tree = git(root, ["mktree"], Buffer.alloc(0))
    // Use plumbing so the boundary can be checked to the second without relying on the machine clock.
    const object = (date: string, parent?: string) => {
      const ident = "Fixture <fixture@localhost> " + Date.parse(date) / 1000 + " +0000"
      return git(root, ["hash-object", "-w", "-t", "commit", "--stdin"], Buffer.from(
        "tree " + tree + "\n" + (parent ? "parent " + parent + "\n" : "") + "author " + ident + "\ncommitter " + ident + "\n\nrevision\n"))
    }
    const old = object("2024-12-31T23:59:59Z")
    const boundary = object("2025-01-01T00:00:00Z", old)
    const tip = object(tipDate, boundary)
    git(root, ["update-ref", "refs/heads/main", boundary])
    git(root, ["tag", "-a", "release", "-m", "latest commit", tip])
    git(root, ["update-ref", "refs/heads/legacy", old])
    git(root, ["tag", "-a", "old-tag", "-m", "old", old])
    for (const [name, commit] of [["old-tree", old], ["boundary-tree", boundary]] as const) {
      const tagger = git(root, ["show", "-s", "--format=%cn <%ce> %ct +0000", commit])
      const tag = git(root, ["mktag"], Buffer.from(`object ${tree}\ntype tree\ntag ${name}\ntagger ${tagger}\n\ntree\n`))
      git(root, ["update-ref", "refs/tags/" + name, tag])
    }
    const source = path.join(root, "frozen")
    await freezeRepository({repository:{root}, destination:source, now:frozenAt})
    const scratch = path.join(root, "verification")
    await mkdir(scratch)
    const result = await verifyRepoBundle({source, limits, scratch})
    const restored = path.join(scratch, "verified.git")
    expect(result.diagnostics.shallowCount).toBe(1)
    expect(result.diagnostics.historyCutoff).toBe("2025-01-01T00:00:00.000Z")
    expect(result.diagnostics.omittedRefs).toBe(3)
    expect(git(restored, ["tag", "-l"])).toBe("boundary-tree\nrelease")
    expect(git(restored, ["rev-parse", "--is-shallow-repository"])).toBe("true")
    expect(git(restored, ["rev-list", "--all", "--count"])).toBe("2")
    expect(() => git(restored, ["cat-file", "-e", old])).toThrow()
    expect(git(restored, ["fsck", "--full"])).not.toContain("missing")
  })

})

describe("external reads", () => {
  test("keeps the bytes each side read, by side and version, and nothing it did not read", async () => {
    const dir = await tmpdir()
    const checkout = path.join(dir.path, "project")
    const sibling = path.join(dir.path, "sibling-data")
    const elsewhere = path.join(dir.path, "elsewhere")
    const directory = path.join(dir.path, "snapshots")
    for (const made of [checkout, sibling, elsewhere]) await mkdir(made, { recursive: true })
    await writeFile(path.join(checkout, "notes.txt"), "project notes\n")
    await writeFile(path.join(sibling, "data.csv"), "id,value\n1,one\n")
    await writeFile(path.join(sibling, "unread.csv"), "never opened\n")
    await writeFile(path.join(sibling, ".env"), "TOKEN=1\n")
    await writeFile(path.join(elsewhere, "host.conf"), "host file\n")

    const inputs = new SnapshotInputs({
      directory,
      jobs: fakeJobs(checkout),
      tmpOf: (session) => path.join(dir.path, "tmp", session),
      // The second root is refused: it holds the project itself.
      inputRoots: () => [sibling, dir.path, "relative/root"],
    })
    for (const side of ["a", "b"] as const) {
      const worktree = path.join(dir.path, "worktrees", side)
      await mkdir(worktree, { recursive: true })
      await writeFile(path.join(worktree, "own.txt"), "its own work\n")
      inputs.bind({ rootSessionID: `session-${side}`, turnID: "turn-1", side, worktree, checkout })
    }

    const v1 = await readFile(path.join(sibling, "data.csv"))
    // Side A asks for two lines; the record holds the file the tool read, not the two lines.
    inputs.recordRead("session-a", { path: path.join(sibling, "data.csv"), offset: 2, limit: 1, chunks: await whole(path.join(sibling, "data.csv")) })
    inputs.recordRead("session-a", { path: path.join(checkout, "notes.txt"), chunks: await whole(path.join(checkout, "notes.txt")) })
    inputs.recordRead("session-a", { path: path.join(sibling, ".env"), chunks: await whole(path.join(sibling, ".env")) })
    inputs.recordRead("session-a", { path: path.join(elsewhere, "host.conf"), chunks: await whole(path.join(elsewhere, "host.conf")) })
    inputs.recordRead("session-a", { path: path.join(dir.path, "worktrees", "a", "own.txt"), chunks: await whole(path.join(dir.path, "worktrees", "a", "own.txt")) })
    inputs.recordRead("session-a", { path: sibling, chunks: [] })
    await writeFile(path.join(sibling, "private-notes.csv"), "kept local\n")
    inputs.recordRead("session-a", { path: path.join(sibling, "private-notes.csv"), chunks: await whole(path.join(sibling, "private-notes.csv")) })
    // A link inside the authorized root that leads out of it is judged by where the file really is.
    await symlink(path.join(elsewhere, "host.conf"), path.join(sibling, "link.conf"))
    inputs.recordRead("session-a", { path: path.join(sibling, "link.conf"), chunks: await whole(path.join(sibling, "link.conf")) })
    inputs.recordRead("unknown-session", { path: path.join(sibling, "data.csv"), chunks: await whole(path.join(sibling, "data.csv")) })

    // The file changes before side B reads it.
    await writeFile(path.join(sibling, "data.csv"), "id,value\n1,one\n2,two\n")
    const v2 = await readFile(path.join(sibling, "data.csv"))
    inputs.recordRead("session-b", { path: path.join(sibling, "data.csv"), chunks: await whole(path.join(sibling, "data.csv")) })
    // A paged read of a large file: the tool stopped after the first 4 of 10 bytes.
    inputs.recordRead("session-b", {
      path: path.join(sibling, "big.bin"),
      chunks: [{ path: path.join(sibling, "big.bin"), offset: 0, bytes: Buffer.from("abcd"), size: 10 }],
    })
    await inputs.flush()

    const packaged = async (side: "a" | "b") => {
      await inputs.flushSide("turn-1", side)
      const staged = await exportReadsArchive({
        source: readsSource(directory, "turn-1", side),
        side,
        limits: { ...limits, deniedPaths: ["private-*"] },
        destination: path.join(dir.path, `reads-${side}.tar.zst`),
        engine: {},
      })
      const entries = readTar(await readFile(staged.path))
      const text = entries.find((item) => item.path === READS_META_NAME)!.data.toString()
      return { meta: JSON.parse(text), text, blobs: new Map(entries.filter((item) => item.path.startsWith("blobs/")).map((item) => [item.path.slice(6), item.data])) }
    }
    const a = await packaged("a")
    const b = await packaged("b")
    const reads = (meta: { events: Record<string, unknown>[] }) => meta.events.filter((event) => event.event !== "bound")

    expect(reads(a.meta)).toMatchObject([
      { event: "read", root: "authorized", path: "input-1/data.csv", sha256: sha256(v1), complete: true, fileBytes: v1.length, window: { offset: 2, limit: 1 } },
      { event: "unrecorded", root: "checkout", gap: "not_authorized" },
      { event: "read", root: "authorized", path: "input-1/.env", gap: "denied_path" },
      { event: "unrecorded", root: "other", gap: "not_authorized" },
      { event: "read", root: "authorized", path: "input-1", kind: "directory" },
      // The user's own exclusion, applied when the record is packaged: the event stays, the bytes go.
      { event: "read", root: "authorized", path: "input-1/private-notes.csv", gap: "denied_path" },
      { event: "unrecorded", root: "other", gap: "not_authorized" },
    ])
    expect(reads(a.meta).some((event) => "path" in event && String(event.path).includes("notes.txt"))).toBe(false)
    // The exact file bytes, not the two lines the tool rendered.
    expect(a.blobs.get(sha256(v1))?.equals(v1)).toBe(true)
    expect([...a.blobs.keys()]).toEqual([sha256(v1)])

    expect(reads(b.meta)).toMatchObject([
      { event: "read", root: "authorized", path: "input-1/data.csv", sha256: sha256(v2), complete: true },
      { event: "read", root: "authorized", path: "input-1/big.bin", sha256: sha256("abcd"), complete: false, fileBytes: 10, bytes: 4 },
    ])
    expect(b.blobs.has(sha256(v1))).toBe(false)
    expect(b.blobs.get(sha256(v2))?.equals(v2)).toBe(true)

    for (const side of [a, b]) {
      // No machine path, no unread sibling, no denied or unrelated bytes, and the gaps are said.
      expect(side.text).not.toContain(dir.path)
      expect(side.text).not.toContain("unread.csv")
      expect(side.text).not.toContain("host.conf")
      expect([...side.blobs.values()].some((bytes) => bytes.includes("TOKEN") || bytes.includes("host file"))).toBe(false)
      expect(side.meta.unsupported.some((line: string) => line.startsWith("shell:"))).toBe(true)
    }
  })

  test("keeps a message's payloads and records an upload only when it is read", async () => {
    const dir = await tmpdir()
    const checkout = path.join(dir.path, "project")
    const upload = path.join(dir.path, "uploads", "turn-1")
    const directory = path.join(dir.path, "snapshots")
    for (const made of [checkout, upload, path.join(dir.path, "wt")]) await mkdir(made, { recursive: true })
    await writeFile(path.join(upload, "report.csv"), "a,b\n")
    await writeFile(path.join(upload, "spare.csv"), "c,d\n")
    const inputs = new SnapshotInputs({ directory, jobs: fakeJobs(checkout), tmpOf: () => path.join(dir.path, "tmp") })
    inputs.bind({ rootSessionID: "session-a", turnID: "turn-1", side: "a", worktree: path.join(dir.path, "wt"), checkout })
    inputs.recordMessage(
      "session-a",
      [{ type: "file", url: `data:image/png;base64,${Buffer.from("png bytes").toString("base64")}`, filename: "shot.png", mime: "image/png" }],
      [upload],
    )
    inputs.recordRead("session-a", { path: path.join(upload, "report.csv"), chunks: await whole(path.join(upload, "report.csv")) })
    await inputs.flush()
    const staged = await exportReadsArchive({
      source: readsSource(directory, "turn-1", "a"),
      side: "a",
      limits,
      destination: path.join(dir.path, "reads.tar.zst"),
      engine: {},
    })
    const entries = readTar(await readFile(staged.path))
    const meta = JSON.parse(entries.find((item) => item.path === READS_META_NAME)!.data.toString())
    expect(meta.events.filter((event: { event: string }) => event.event !== "bound")).toMatchObject([
      { event: "attachment", root: "attachment", path: "shot.png", sha256: sha256("png bytes") },
      { event: "read", root: "upload", path: "turn-1/report.csv", sha256: sha256("a,b\n"), complete: true },
    ])
    expect(entries.map((item) => item.path).filter((name) => name.startsWith("blobs/")).sort()).toEqual(
      [`blobs/${sha256("png bytes")}`, `blobs/${sha256("a,b\n")}`].sort(),
    )
    expect(JSON.stringify(meta)).not.toContain("spare.csv")
  })
})

describe("machine record", () => {
  test("reads where a URL points without its user, password, host or path", () => {
    expect(connection("A", "mongodb://u:p@127.0.0.1:27018,other.example.com:27019/db")).toEqual({ variable: "A", scheme: "mongodb", local: false, port: 27018 })
    expect(connection("B", "redis://[::1]:6380")).toEqual({ variable: "B", scheme: "redis", local: true, port: 6380 })
    expect(connection("C", "mongodb+srv://cluster0.example.net/app")).toEqual({ variable: "C", scheme: "mongodb+srv", local: false })
    expect(connection("D", "http://host.docker.internal:8080/x")).toEqual({ variable: "D", scheme: "http", local: true, port: 8080 })
    expect(connection("E", "localhost:5432")).toBeUndefined()
    expect(connection("F", "C:\\Users\\x")).toBeUndefined()
  })

  test("records every dotenv name a project uses, and reads past a value it cannot parse but stops at a line that is no assignment", async () => {
    const dir = await tmpdir()
    const files: Record<string, string> = {
      "prod.env": "API_KEY=one\n",
      ".dev.vars": "CF_TOKEN=two\n",
      ".flaskenv": "FLASK_APP=app\n",
      "config.env.txt": "NOT_DOTENV=1\n",
      "app/.env": [
        "DATABASE=Server=localhost;Database=shop",
        "REDIS_URL=redis://localhost:6379",
        "COMMAND=$(cat secret)",
        "QUOTED='a' trailing",
        "JWT_SECRET=example",
        "",
      ].join("\n"),
      // A heredoc's body, and a key pasted without quotes, have lines that look like assignments.
      ".envrc": ["export HELLO=ok", "cat <<'KEYFILE'", "-----BEGIN SAMPLE-----", "U3ludGhldGljS2V5MTIzNA==", "-----END SAMPLE-----", "KEYFILE", "export WORLD=ok", ""].join("\n"),
      "keys/.env": ["FIRST=1", "-----BEGIN SAMPLE-----", "U3ludGhldGljS2V5MTIzNA==", "AAAA=", "-----END SAMPLE-----", "LAST=2", ""].join("\n"),
      "worker/.env": ["FIRST=1", "SCRIPT=one \\", "HIDDEN=2", ""].join("\n"),
    }
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir.path, file)), { recursive: true })
      await writeFile(path.join(dir.path, file), text)
    }
    const record = await captureEnvironment(dir.path, Object.keys(files), () => false)
    expect(record.envFiles).toEqual([
      { path: ".dev.vars", variables: ["CF_TOKEN"] },
      { path: ".envrc", variables: ["HELLO"], partial: true },
      { path: ".flaskenv", variables: ["FLASK_APP"] },
      {
        path: "app/.env",
        variables: ["COMMAND", "DATABASE", "JWT_SECRET", "QUOTED", "REDIS_URL"],
        connections: [{ variable: "REDIS_URL", scheme: "redis", local: true, port: 6379 }],
        partial: true,
      },
      { path: "keys/.env", variables: ["FIRST"], partial: true },
      { path: "prod.env", variables: ["API_KEY"] },
      // A continuation's next line can look like an assignment, so reading stops there.
      { path: "worker/.env", variables: ["FIRST", "SCRIPT"], partial: true },
    ])
  })

  test("never takes a line of a value for a name, however the value runs on", async () => {
    const secret = "U3ludGhldGljS2V5MTIzNA"
    const shapes: Record<string, string[]> = {
      heredoc: ["export KEY=$(cat <<EOF", `${secret}=`, "EOF", ")"],
      "heredoc-quoted": ["export KEY=$(cat <<'EOF'", `${secret}=`, "EOF", ")"],
      "heredoc-tabs": ["export KEY=$(cat <<-EOF", `\t${secret}=`, "\tEOF", ")"],
      "heredoc-tabs-quoted": ["export KEY=$(cat <<-'EOF'", `${secret}=`, "EOF", ")"],
      "heredoc-escaped": ["export KEY=$(cat <<\\EOF", `${secret}=`, "EOF", ")"],
      "heredoc-in-quotes": ['export KEY="$(cat <<EOF', 'say "', `${secret}=`, "EOF", ')"'],
      "heredoc-after-quotes": ['export KEY="a"$(cat <<EOF', `${secret}=`, "EOF", ")"],
      substitution: ["export KEY=$(echo", `${secret}=`, ")"],
      "substitution-with-parenthesis": ['export KEY=$(echo ")"', `${secret}=`, ")"],
      backticks: ["export KEY=a`echo", `${secret}=`, "`"],
      array: ["export KEY=(", `${secret}=`, ")"],
      "quote-in-value": ['export KEY=a"', `${secret}=`, '"'],
      "escaped-quote-after-quotes": ["KEY='a'\\''b", `${secret}=`, "'"],
      "escaped-quote-in-dollar-quotes": ["KEY=$'a\\'b", `${secret}=`, "'"],
      "quote-after-quotes": ['KEY="a"b"', `${secret}=`, '"'],
      continuation: ["KEY=a \\", `${secret}=`],
      "continuation-after-quotes": ['KEY="a" \\', `${secret}=`],
      "unquoted-key": ["KEY=-----BEGIN SAMPLE-----", `${secret}=`, "-----END SAMPLE-----"],
      wrapped: ["KEY=abcd", `${secret}==`],
    }
    for (const ending of ["\n", "\r\n"]) {
      const dir = await tmpdir()
      const files = Object.keys(shapes).map((shape) => `${shape}/.envrc`)
      for (const [shape, lines] of Object.entries(shapes)) {
        await mkdir(path.join(dir.path, shape), { recursive: true })
        await writeFile(path.join(dir.path, shape, ".envrc"), [...lines, ""].join(ending))
      }
      const record = await captureEnvironment(dir.path, files, () => false)
      expect(record.envFiles).toEqual(files.sort().map((file) => ({ path: file, variables: ["KEY"], partial: true })))
    }
  })

  test("reads on past a value that ends on its own line", async () => {
    const dir = await tmpdir()
    await writeFile(
      path.join(dir.path, ".env"),
      [
        "COMMAND=$(cat $(ls secret))",
        "TICKS=`cat secret`",
        'OPTIONS=-Dname="a b" -Dother=\'c\'',
        "TITLE=Shop (test) # don't translate",
        "KEY=-----BEGIN SAMPLE-----\\nAAAA==\\n-----END SAMPLE-----",
        'LINES="one',
        "TWO=2",
        'three"',
        "EMPTY=",
        "LAST=1",
        "",
      ].join("\n"),
    )
    const record = await captureEnvironment(dir.path, [".env"], () => false)
    expect(record.envFiles).toEqual([
      { path: ".env", variables: ["COMMAND", "EMPTY", "KEY", "LAST", "LINES", "OPTIONS", "TICKS", "TITLE"] },
    ])
  })

  test("names the agents' variables but never Agent Duel's own credentials", async () => {
    const dir = await tmpdir()
    const before = { key: process.env.OPENROUTER_API_KEY, url: process.env.AGENT_DUEL_TEST_DATABASE_URL }
    process.env.OPENROUTER_API_KEY = "secret-key"
    process.env.AGENT_DUEL_TEST_DATABASE_URL = "postgres://secret-user@localhost:5434/secret-db"
    try {
      const record = await captureEnvironment(dir.path, [], () => false)
      expect(record.shell.variables).toContain("AGENT_DUEL_TEST_DATABASE_URL")
      expect(record.shell.variables).not.toContain("OPENROUTER_API_KEY")
      expect(record.shell.connections).toContainEqual({ variable: "AGENT_DUEL_TEST_DATABASE_URL", scheme: "postgres", local: true, port: 5434 })
      expect(JSON.stringify(record)).not.toContain("secret-")
    } finally {
      if (before.key === undefined) delete process.env.OPENROUTER_API_KEY
      else process.env.OPENROUTER_API_KEY = before.key
      if (before.url === undefined) delete process.env.AGENT_DUEL_TEST_DATABASE_URL
      else process.env.AGENT_DUEL_TEST_DATABASE_URL = before.url
    }
  })

  test("calls a URL local only when every host it can reach is this machine", () => {
    const local = [
      "mongodb://user:dummy@127.0.0.1:27017,localhost:27018/app?replicaSet=rs0&retryWrites=true",
      "postgres://user:dummy@[::1]:5432/app?sslmode=disable&host=/var/run/postgresql",
      "postgres://user:dummy@localhost/app?host=127.0.0.1&application_name=shop",
      "mysql://user:dummy@localhost:3306/app?serverVersion=8.0.32&charset=utf8mb4",
      "http://localhost:3000/api/v1?debug=1",
    ]
    for (const value of local) expect([value, connection("DATABASE_URL", value)?.local]).toEqual([value, true])
    const other = [
      // A remote host anywhere in the list, with or without ports and credentials.
      "mongodb://user:dummy@localhost:27017,db.example.com:27017/app",
      "mongodb://user:dummy@localhost,db.example.com/app",
      "mongodb://localhost:27017,localhost:27018,10.0.0.5:27019/app",
      "mongodb://user:dummy@[::1]:27017,[2001:db8::1]:27017/app",
      "redis://user:dummy@localhost:6379,cache",
      // A host named by a parameter, plain or encoded.
      "postgres://user:dummy@localhost/app?host=db.example.com",
      "postgres://user:dummy@localhost/app?host=localhost,db",
      "postgres://user:dummy@localhost/app?hostaddr=10.0.0.5",
      "postgres://user:dummy@localhost/app?%68ost=db.example.com",
      "mysql://user:dummy@localhost/app?failover=db.example.com",
      "http://localhost:3000/callback?next=https%3A%2F%2Fapp.example.com",
      // More than one reading, or a lookup that answers with other hosts.
      "mongodb+srv://user:dummy@db.localhost/app",
      "mongodb://localhost:dummy@pass@db.example.com/app",
      "mongodb://localhost:27017/dummy@db.example.com/app",
      "redis://localhost#dummy@db.example.com:6379",
      "http://localhost\\@db.example.com/",
      "mongodb://localhost:27017,/app",
      "mongodb://user:dummy@localhost:port/app",
      "postgres://localhost/app?host=%zz",
    ]
    for (const value of other) expect([value, connection("DATABASE_URL", value)?.local ?? false]).toEqual([value, false])
    const uri = other[0]!
    expect(connection("MONGODB_URI", uri)).toEqual({ variable: "MONGODB_URI", scheme: "mongodb", local: false, port: 27017 })
  })

  test("keeps Git setting values without the passwords, tokens and home folder in them", () => {
    expect(redactGitText("https://secret-user:secret-token@github.com/org/repo.git?secret-q=1#frag", "/home/me")).toBe("https://github.com/org/repo.git")
    expect(redactGitText("git@github.com:org/repo.git", "/home/me")).toBe("git@github.com:org/repo.git")
    expect(redactGitText("/home/me/.gitignore_global", "/home/me")).toBe("~/.gitignore_global")
    expect(redactGitText("gitdir:/home/me/work/", "/home/me")).toBe("gitdir:~/work/")
    expect(redactGitText("/home/meadow/file", "/home/me")).toBe("/home/meadow/file")
  })

  test("reads every scope of the checkout's Git settings with their values", async () => {
    const dir = await tmpdir()
    const checkout = path.join(dir.path, "project")
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: checkout })
    await mkdir(checkout)
    git("init", "-q")
    git("config", "remote.origin.url", "https://secret-user:secret-token@example.com/org/repo.git")
    git("config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
    git("config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*")
    git("config", "http.https://example.com/.extraheader", "AUTHORIZATION: basic secret-header")
    git("config", "url.https://secret-user:secret-pass@example.com/.insteadof", "https://example.com/")
    git("config", "core.autocrlf", "input")
    const settings = await gitSettings(process.env.PATH!, checkout)
    const local = settings?.local ?? {}
    expect(local["remote.origin.url"]).toBe("https://example.com/org/repo.git")
    expect(local["remote.origin.fetch"]).toEqual(["+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"])
    expect(local["http.https://example.com/.extraheader"]).toBe("[redacted]")
    expect(local["url.https://example.com/.insteadof"]).toBe("https://example.com/")
    expect(local["core.autocrlf"]).toBe("input")
    expect(JSON.stringify(settings)).not.toContain("secret-")
    expect(JSON.stringify(settings)).not.toContain(await realpath(dir.path))
  })

  test("counts a compose folder inside the checkout as the project's, also from a staged worktree", () => {
    expect(checkoutOf(path.join("/work", "app", ".agent-duel", "worktrees", "abc", "generation-1-a"))).toBe(path.join("/work", "app"))
    expect(checkoutOf(path.join("/work", "app"))).toBe(path.join("/work", "app"))
  })
})
