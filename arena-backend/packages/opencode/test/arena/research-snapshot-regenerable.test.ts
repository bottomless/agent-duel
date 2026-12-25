import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, cp, lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { exportInputsArchive, inputsSource, INPUTS_META_NAME } from "../../src/arena/research-snapshot/inputs-archive"
import { SnapshotInputs, type FreezeEntry, type InputsOptions } from "../../src/arena/research-snapshot/inputs"
import type { EffectiveLimits } from "../../src/arena/research-snapshot/policy"
import {
  classifyRegenerable,
  kondoDetector,
  RegenerableFailure,
  type KondoDetector,
  type KondoProject,
  type ProbeDirectory,
  type RegenerableReport,
} from "../../src/arena/research-snapshot/regenerable"
import { tmpdir } from "../../../core/test/fixture/tmpdir"

// Windows refuses a symbolic link to a user without Developer Mode, so a plain file stands in there.
const windows = process.platform === "win32"
const BIN_SCRIPT = "../pkg/run.sh"

const limits: EffectiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 10_000,
  maxPatchBytes: 16 * 1024 * 1024,
  deniedPaths: [],
}

// An isolated Git: no system or global configuration can change what these fixtures contain.
function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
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

async function write(root: string, file: string, content: string, mode = 0o644) {
  const target = path.join(root, ...file.split("/"))
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
  await chmod(target, mode)
}

/** The entry paths of a staged-inputs archive and its metadata, read independently of the exporter. */
function readArchive(file: Buffer) {
  const archive = zstdDecompressSync(file)
  const paths: string[] = []
  let meta: Record<string, any> | undefined
  let offset = 0
  let pax: string | undefined
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512)
    if (block.every((byte) => byte === 0)) break
    const size = Number.parseInt(block.subarray(124, 136).toString("latin1").replace(/\0.*$/, ""), 8)
    const type = String.fromCharCode(block[156]!)
    const data = archive.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === "x") {
      pax = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1]
      continue
    }
    const name = block.subarray(0, 100)
    const entry = pax ?? name.subarray(0, name.indexOf(0) < 0 ? 100 : name.indexOf(0)).toString("utf8")
    pax = undefined
    if (entry === INPUTS_META_NAME) meta = JSON.parse(data.toString("utf8"))
    else paths.push(entry)
  }
  return { paths, meta: meta! }
}

/** Every entry below `root` with its kind, permissions and content: what "unchanged" is checked against. */
async function fingerprint(root: string) {
  const seen: Record<string, string> = {}
  const visit = async (relative: string) => {
    const absolute = path.join(root, relative)
    const stats = await lstat(absolute)
    const mode = (Number(stats.mode) & 0o777).toString(8)
    if (stats.isSymbolicLink()) seen[relative] = `link ${await readlink(absolute)}`
    else if (stats.isDirectory()) {
      seen[relative] = `dir ${mode}`
      for (const name of (await readdir(absolute)).sort()) await visit(path.posix.join(relative, name))
    } else seen[relative] = `file ${mode} ${createHash("sha256").update(await readFile(absolute)).digest("hex")}`
  }
  await visit("")
  return seen
}

const entry = (relativePath: string, type: FreezeEntry["type"]): FreezeEntry => ({ relativePath, type, state: "copied" })

// A plain copy, so the fixtures do not depend on the filesystem's copy-on-write support.
const copyClone = async (source: string, target: string) => {
  await cp(source, target, { recursive: true, verbatimSymlinks: true })
  return "test-copy"
}

const NODE: KondoProject = { projectType: "Node", artifactDirs: ["node_modules", ".angular"] }
const CARGO: KondoProject = { projectType: "Cargo", artifactDirs: ["target", ".xwin-cache"] }
const GRADLE: KondoProject = { projectType: "Gradle", artifactDirs: ["build", ".gradle"] }
const JUPYTER: KondoProject = { projectType: "Jupyter", artifactDirs: [".ipynb_checkpoints"] }
const PYTHON: KondoProject = { projectType: "Python", artifactDirs: [".venv", "__pycache__"] }

/**
 * Stands in for the helper so the engine's side is tested without a Rust build: one project type
 * per directory, as Kondo answers. The rules the product uses are Kondo's own; the tests at the end
 * ask the real helper.
 */
function stubDetector(seen?: Map<string, ProbeDirectory["entries"]>): KondoDetector {
  return async ({ directories }) => {
    const projects = new Map<string, KondoProject>()
    for (const directory of directories) {
      seen?.set(directory.id, directory.entries)
      const files = directory.entries.filter((item) => item.kind === "file").map((item) => item.name)
      const project = files.includes("package.json")
        ? NODE
        : files.includes("Cargo.toml")
          ? CARGO
          : files.includes("build.gradle")
            ? GRADLE
            : files.some((name) => name.endsWith(".ipynb"))
              ? JUPYTER
              : files.some((name) => name.endsWith(".py"))
                ? PYTHON
                : undefined
      if (project) projects.set(directory.id, project)
    }
    return { tool: "agent-duel-kondo", toolVersion: "stub", protocol: 1, kondoLib: "stub", projects, unprobed: new Set() }
  }
}

/**
 * A Node monorepo with a Node project and a Cargo crate nested in it, and a staged contestant
 * worktree holding the ignored roots a battle starts with.
 */
async function fixture(options: Pick<InputsOptions, "clone" | "plainCopy"> = {}) {
  const dir = await tmpdir()
  const root = path.join(dir.path, "project")
  const staged = path.join(dir.path, "worktree-a")
  const directory = path.join(dir.path, "snapshots")
  await mkdir(root, { recursive: true })
  git(root, ["init", "-q", "-b", "main"])
  await write(root, "package.json", "{}\n")
  await write(root, "package-lock.json", "{}\n")
  await write(root, "packages/app/package.json", "{}\n")
  await write(root, "crate/Cargo.toml", "[package]\n")
  // Markers of two project types in one directory: Kondo picks one.
  await write(root, "mixed/Cargo.toml", "[package]\n")
  await write(root, "mixed/package.json", "{}\n")
  // A Gradle project whose `build` directory holds a tracked file.
  await write(root, "svc/build.gradle", "\n")
  await write(root, "svc/build/tracked.txt", "kept in Git\n")
  // Tracked content at a path Kondo calls an artifact directory.
  await write(root, "py/app.py", "print(1)\n")
  await write(root, "py/.venv/pinned.txt", "tracked\n")
  await write(root, "third_party/Cargo.toml", "[package]\n")
  await write(root, "nb/analysis.ipynb", "{}\n")
  await write(root, "amb/package.json", "{}\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-q", "-m", "first"])
  const head = git(root, ["rev-parse", "HEAD"])
  const baseTree = git(root, ["rev-parse", "HEAD^{tree}"])
  git(dir.path, ["clone", "-q", "--bare", root, `${staged}.git`])

  await write(staged, "node_modules/pkg/index.js", "module.exports = 1\n")
  await write(staged, "node_modules/pkg/run.sh", "#!/bin/sh\n", 0o755)
  await mkdir(path.join(staged, "node_modules", ".bin"))
  if (windows) await write(staged, "node_modules/.bin/run", BIN_SCRIPT)
  else await symlink(BIN_SCRIPT, path.join(staged, "node_modules", ".bin", "run"))
  await write(staged, "packages/app/node_modules/dep/index.js", "module.exports = 2\n")
  await write(staged, "packages/app/yarn.lock", "# lock\n")
  await write(staged, "crate/target/debug/app", "binary\n", 0o755)
  await write(staged, "mixed/node_modules/m.js", "\n")
  await write(staged, "mixed/target/t", "\n")
  // Ignored and unknown to Kondo: a user's data beside the dependency directories.
  await write(staged, "data/fixture.bin", "user data\n")
  await write(staged, "local.db", "db\n")
  await write(staged, "svc/build/out/gen.txt", "generated beside tracked files\n")
  await write(staged, "py/.venv/lib.txt", "ignored\n")
  // An artifact directory by name that holds a repository.
  await write(staged, "third_party/target/.git/HEAD", "ref: refs/heads/main\n")
  await write(staged, "third_party/target/work.rs", "fn main() {}\n")
  // Recovery data a cleanup tool drops and nothing rebuilds.
  await write(staged, "nb/.ipynb_checkpoints/analysis-checkpoint.ipynb", "{}\n")
  await write(staged, "amb/node_modules/a.js", "\n")

  const inputs = new SnapshotInputs({
    directory,
    jobs: { repositoryOf: () => ({ root, baseTree }), admitFrozen: () => true },
    clone: copyClone,
    ...options,
  })
  const outcome = await inputs.freeze({
    turnID: "turn-1",
    stagedRoot: staged,
    head,
    entries: [
      entry("node_modules", "directory"),
      entry("packages/app/node_modules", "directory"),
      entry("packages/app/yarn.lock", "file"),
      entry("crate/target", "directory"),
      entry("mixed/node_modules", "directory"),
      entry("mixed/target", "directory"),
      entry("data", "directory"),
      entry("local.db", "file"),
      entry("svc/build/out", "directory"),
      entry("py/.venv", "directory"),
      entry("third_party/target", "directory"),
      entry("nb/.ipynb_checkpoints", "directory"),
      entry("amb/node_modules", "directory"),
      // A socket beside a project file: no probe can show it, so nothing is decided for `amb`.
      entry("amb/pipe", "special"),
    ],
  })
  expect(outcome).toBe("frozen")
  await inputs.flush()
  const source = inputsSource(directory, "turn-1")
  const pack = (name: string, detector?: KondoDetector | "off") =>
    exportInputsArchive({
      source,
      baseTree,
      limits,
      destination: path.join(dir.path, `${name}.tar.zst`),
      engine: {},
      ...(detector === "off" ? {} : { regenerable: { repository: { root }, detector } }),
    })
  return { dir, root, staged, source, baseTree, pack }
}

const ALL_ROOTS = [
  "amb/node_modules",
  "crate/target",
  "data",
  "local.db",
  "mixed/node_modules",
  "mixed/target",
  "nb/.ipynb_checkpoints",
  "node_modules",
  "packages/app/node_modules",
  "packages/app/yarn.lock",
  "py/.venv",
  "svc/build/out",
  "third_party/target",
]
const CANDIDATES = 11

function rootsIn(paths: readonly string[]) {
  return ALL_ROOTS.filter((root) => paths.some((item) => item === `ignored/${root}` || item.startsWith(`ignored/${root}/`)))
}

const without = (...omitted: string[]) => ALL_ROOTS.filter((root) => !omitted.includes(root))

describe("regenerable staged inputs", () => {
  test("keeps recovery provenance only for candidate files the Kondo archive retains", async () => {
    const { source, pack } = await fixture()
    const marker = path.join(source,"frozen.json")
    const record = JSON.parse(await readFile(marker,"utf8"))
    record.recovery = { kind:"historical", verification:"unverified", collectedAt:record.frozenAt,
      files:[{path:"node_modules/pkg/file.js"},{path:"data/fixture.bin"}] }
    await writeFile(marker,JSON.stringify(record))
    const archive = await pack("recovered",stubDetector())
    const {meta, paths} = readArchive(await readFile(archive.path))
    expect(meta.recovery.files).toEqual([{path:"data/fixture.bin"}])
    expect(meta.regenerable.omitted.map((item:{path:string})=>item.path)).toContain("node_modules")
    expect(meta.recovered).toBe(true)
    expect(paths).toContain("ignored/data/fixture.bin")
  })

  test("preserves the surviving bytes of a partially recovered dependency folder", async () => {
    const { source, pack } = await fixture()
    const marker = path.join(source, "frozen.json")
    const record = JSON.parse(await readFile(marker, "utf8"))
    record.recovery = { kind: "historical", verification: "unverified", collectedAt: record.frozenAt }
    // A dangling symlink in the original worktree produced a recorded gap before packaging.
    record.omitted.push({ path: "node_modules/.bin/missing", reason: "historical_copy_unavailable" })
    await writeFile(marker, JSON.stringify(record))
    const { paths, meta } = readArchive(await readFile((await pack("partial", stubDetector())).path))
    expect(paths).toContain("ignored/node_modules/pkg/index.js")
    expect(meta.omitted).toContainEqual({ path: "node_modules/.bin/missing", reason: "historical_copy_unavailable" })
    expect(meta.regenerable.omitted.map((item: {path: string}) => item.path)).toContain("packages/app/node_modules")
  })

  test("leaves out the directories of the project Kondo picks, in nested projects too, and keeps everything else", async () => {
    const { dir, root, staged, source, pack } = await fixture()
    const before = { root: await fingerprint(root), staged: await fingerprint(staged), source: await fingerprint(source) }
    const seen = new Map<string, ProbeDirectory["entries"]>()

    const packaged = await pack("inputs", stubDetector(seen))
    const { paths, meta } = readArchive(await readFile(packaged.path))

    // One shallow probe per directory: files and directories by name, nothing below a candidate.
    expect(seen.get("")).toEqual(expect.arrayContaining([
      { name: "package.json", kind: "file" },
      { name: "node_modules", kind: "directory" },
      { name: "packages", kind: "directory" },
    ]))
    expect([...seen.values()].flat().every((item) => !item.name.includes("/"))).toBe(true)
    expect(seen.has("amb")).toBe(false)

    // The archive: no byte of an omitted root, every byte of the rest.
    expect(rootsIn(paths)).toEqual(without("node_modules", "packages/app/node_modules", "crate/target", "mixed/node_modules"))
    expect(paths).toContain("ignored/data/fixture.bin")
    expect(paths).toContain("ignored/nb/.ipynb_checkpoints/analysis-checkpoint.ipynb")

    const report = meta.regenerable as RegenerableReport
    expect(report).toMatchObject({ classifier: "kondo", status: "classified", candidates: CANDIDATES, omittedTotal: 4 })
    expect(report.detector).toMatchObject({
      tool: "agent-duel-kondo",
      kondoLib: "stub",
      source: "https://github.com/tbillington/kondo",
    })
    expect(report.detector).not.toHaveProperty("options")
    const omitted = Object.fromEntries(report.omitted.map((item) => [item.path, item]))
    expect(omitted["node_modules"]).toMatchObject({
      reason: "regenerable_kondo",
      project: { path: ".", type: "Node", artifactDir: "node_modules", artifactDirs: NODE.artifactDirs },
      inventory: {
        entries: 6,
        files: windows ? 3 : 2,
        directories: 3,
        symlinks: windows ? 0 : 1,
        special: 0,
        bytes: "module.exports = 1\n".length + "#!/bin/sh\n".length + (windows ? BIN_SCRIPT.length : 0),
      },
      restoration: { verified: false, lockfiles: [{ path: "package-lock.json", source: "base_tree" }], exactReproduction: "unverified" },
    })
    expect(omitted["node_modules"]!.inventory.metadataDigest).toMatch(/^[0-9a-f]{64}$/)
    // Kondo's scan stops at the root project; the nested projects are still found.
    expect(omitted["packages/app/node_modules"]).toMatchObject({
      project: { path: "packages/app", type: "Node" },
      restoration: {
        lockfiles: [
          { path: "packages/app/yarn.lock", source: "staged_inputs" },
          { path: "package-lock.json", source: "base_tree" },
        ],
      },
    })
    expect(omitted["crate/target"]).toMatchObject({ project: { path: "crate", type: "Cargo" } })
    expect(omitted["mixed/node_modules"]).toMatchObject({ project: { path: "mixed", type: "Node" } })

    expect(Object.fromEntries(report.kept.map((item) => [item.path, item.reason]))).toEqual({
      // Kondo picked Node for `mixed`, so its Cargo directory is no artifact of that project.
      "mixed/target": "not_a_kondo_artifact",
      data: "not_a_kondo_artifact",
      "svc/build/out": "not_a_kondo_artifact",
      "py/.venv": "tracked_in_base_tree",
      "third_party/target": "contains_git_directory",
      "nb/.ipynb_checkpoints": "protected_recovery_data",
      "amb/node_modules": "ambiguous_project_directory",
    })

    // The same omissions in the archive's own list and in the diagnostics the control plane stores.
    const reasons = Object.fromEntries(meta.omitted.map((item: { path: string; reason: string }) => [item.path, item.reason]))
    expect(reasons["node_modules"]).toBe("regenerable_kondo")
    expect(packaged.diagnostics.omittedByReason.regenerable_kondo).toBe(4)
    expect(packaged.diagnostics.regenerable).toMatchObject({ status: "classified", omittedRoots: 4, kondoLib: "stub" })
    expect(JSON.stringify(meta)).not.toContain(dir.path)

    // A storage decision only: the checkout, the contestant's worktree and the frozen copy are as they were.
    expect(await fingerprint(root)).toEqual(before.root)
    expect(await fingerprint(staged)).toEqual(before.staged)
    expect(await fingerprint(source)).toEqual(before.source)
    expect(existsSync(`${packaged.path}.kondo`)).toBe(false)
  })

  test("a classifier failure keeps every root and the archive's contents as they are without it", async () => {
    const { dir, pack } = await fixture()
    const plain = await pack("plain", "off")
    const plainArchive = readArchive(await readFile(plain.path))
    expect(rootsIn(plainArchive.paths)).toEqual(ALL_ROOTS)
    expect(plainArchive.meta.regenerable).toBeUndefined()

    const failures: [string, KondoDetector, string][] = [
      ["timeout", async () => Promise.reject(new RegenerableFailure("detector_timeout")), "detector_timeout"],
      // An unexpected error keeps its message, which can name a path, out of the record.
      ["crash", async () => Promise.reject(new Error(`cannot read ${dir.path}`)), "error"],
      [
        "protocol",
        async () => ({ tool: "something-else", toolVersion: "1", protocol: 2, kondoLib: "0.9.0", projects: new Map(), unprobed: new Set() }),
        "detector_protocol",
      ],
    ]
    for (const [name, detector, code] of failures) {
      const packaged = await pack(name, detector)
      const { paths, meta } = readArchive(await readFile(packaged.path))
      expect(paths).toEqual(plainArchive.paths)
      expect(packaged.diagnostics.contentDigest).toBe(plain.diagnostics.contentDigest)
      expect(meta.regenerable).toMatchObject({ status: "failed", failure: code, omittedTotal: 0, omitted: [], keptByReason: { classifier_failed: CANDIDATES } })
      expect(meta.omitted).toEqual(plainArchive.meta.omitted)
      expect(JSON.stringify(meta)).not.toContain(dir.path)
      expect(existsSync(`${packaged.path}.kondo`)).toBe(false)
    }
  })

  test("without copy-on-write, measures what the archive leaves out instead of copying it", async () => {
    const cloned = await fixture()
    const tried: string[] = []
    const { dir, staged, source, pack } = await fixture({
      clone: async (from) => {
        tried.push(from)
        return undefined
      },
    })
    expect(new Set(tried).size).toBe(tried.length)
    const before = await fingerprint(staged)
    const record = JSON.parse(await readFile(path.join(source, "frozen.json"), "utf8"))
    const methods = Object.fromEntries(record.roots.map((root: { path: string; method: string }) => [root.path, root.method]))
    const leftOut = ["crate/target", "mixed/target", "node_modules", "packages/app/node_modules"]
    expect(Object.keys(methods).filter((root) => methods[root] === "measured")).toEqual(leftOut)
    expect(Object.keys(record.measured)).toEqual(leftOut)
    // No byte of them was copied, and every root the archive holds was, the ones Kondo names but the guards keep included.
    const frozen = Object.keys(await fingerprint(path.join(source, "ignored")))
    for (const root of leftOut) expect(frozen).not.toContain(root)
    for (const root of without(...leftOut)) expect(frozen).toContain(root)
    expect(await fingerprint(staged)).toEqual(before)

    // The archive is the one a filesystem with clones makes, down to the measurements.
    const [expected, packaged] = [await cloned.pack("inputs"), await pack("inputs")]
    const [want, got] = [readArchive(await readFile(expected.path)), readArchive(await readFile(packaged.path))]
    expect(packaged.diagnostics.contentDigest).toBe(expected.diagnostics.contentDigest)
    expect(got.paths).toEqual(want.paths)
    expect(got.meta.omitted).toEqual(want.meta.omitted)
    expect(got.meta.regenerable).toEqual(want.meta.regenerable)
    expect(got.meta.regenerable.omitted.map((item: { path: string }) => item.path)).toEqual(leftOut)

    // Without an answer at packaging they are still named: there is no copy to fall back on.
    const failed = readArchive(await readFile((await pack("failed", async () => Promise.reject(new Error(dir.path)))).path))
    expect(failed.paths).toEqual(got.paths)
    expect(failed.meta.omitted).toEqual(expect.arrayContaining(leftOut.map((root) => ({ path: root, reason: "regenerable_kondo", bytes: record.measured[root].bytes }))))
  })

  test("a dependency folder takes nothing from the plain copy's allowance", async () => {
    // Room for every root the archive keeps, but not for the dependency folders as well.
    const { pack } = await fixture({ clone: async () => undefined, plainCopy: { bytes: 1024 * 1024, files: 20, ms: 60_000 } })
    const { paths, meta } = readArchive(await readFile((await pack("inputs")).path))
    expect(rootsIn(paths)).toEqual(without("crate/target", "mixed/target", "node_modules", "packages/app/node_modules"))
    expect(meta.omitted.map((item: { reason: string }) => item.reason)).not.toContain("plain_copy_budget")
  })

  test("keeps a root whose inventory does not finish and a directory whose entries are of unknown kind", async () => {
    const { source, dir, root, baseTree } = await fixture()
    const classify = (ignored: Parameters<typeof classifyRegenerable>[0]["ignored"], entries: number) =>
      classifyRegenerable({
        repository: { root },
        baseTree,
        frozen: path.join(source, "ignored"),
        candidates: ["node_modules", "crate/target"],
        ignored: [{ path: "node_modules", type: "directory" }, { path: "crate/target", type: "directory" }, ...ignored],
        denied: () => undefined,
        scratch: path.join(dir.path, "scratch"),
        detector: stubDetector(),
        inventory: { entries, ms: 60_000 },
      })
    // `crate/target` holds three entries and fits; `node_modules` holds six and does not fit what is left.
    const bounded = await classify([], 5)
    expect(bounded.kept).toEqual([{ path: "node_modules", reason: "inventory_budget" }])
    expect(bounded.omitted.map((item) => item.path)).toEqual(["crate/target"])
    // A frozen record from before entry kinds: the root holds a path nothing is known about.
    const unknown = await classify([{ path: "cache", type: "unknown" }], 100)
    expect(unknown.kept).toEqual([{ path: "node_modules", reason: "ambiguous_project_directory" }])
    expect(unknown.omitted.map((item) => item.path)).toEqual(["crate/target"])
  })
})

describe("Kondo's rules", () => {
  const file = (name: string) => ({ name, kind: "file" as const })
  const directory = (name: string) => ({ name, kind: "directory" as const })
  const link = (name: string) => ({ name, kind: "symlink" as const })
  const ask = (directories: ProbeDirectory[]) => kondoDetector()({ directories, scratch: "" })

  test("names Kondo 0.9.0's project type for every marker it knows, and nothing for other names", async () => {
    const expected: [string, string, string][] = [
      ["Cargo.toml", "Cargo", "target"],
      ["package.json", "Node", "node_modules"],
      ["Assembly-CSharp.csproj", "Unity", "Library"],
      ["stack.yaml", "Stack", ".stack-work"],
      ["cabal.project", "Cabal", "dist-newstyle"],
      ["build.sbt", "SBT", "project/target"],
      ["pom.xml", "Maven", "target"],
      ["CMakeLists.txt", "CMake", "cmake-build-debug"],
      ["composer.json", "Composer", "vendor"],
      ["pubspec.yaml", "Pub", ".dart_tool"],
      ["pixi.toml", "Pixi", ".pixi"],
      ["mix.exs", "Elixir", "_build"],
      ["Package.swift", "Swift", ".swiftpm"],
      ["build.gradle", "Gradle", ".gradle"],
      ["build.gradle.kts", "Gradle", "build"],
      ["build.zig", "Zig", "zig-out"],
      ["project.godot", "Godot 4.x", ".godot"],
      ["turbo.json", "Turborepo", ".turbo"],
      [".terraform.lock.hcl", "Terraform", ".terraform"],
      ["Podfile", "CocoaPods", "Pods"],
      ["Game.uproject", "Unreal", "DerivedDataCache"],
      ["analysis.ipynb", "Jupyter", ".ipynb_checkpoints"],
      ["main.py", "Python", ".venv"],
      ["App.csproj", ".NET", "obj"],
      ["Lib.fsproj", ".NET", "bin"],
    ]
    const others = ["pyproject.toml", "requirements.txt", "README.md", "PACKAGE.JSON.txt", "main.pyc", "package-lock.json"]
    const answer = await ask([...expected.map(([name]) => ({ id: name, entries: [file(name)] })), ...others.map((name) => ({ id: name, entries: [file(name)] }))])
    expect(answer).toMatchObject({ tool: "agent-duel-kondo-rules", protocol: 1, kondoLib: "0.9.0" })
    for (const [name, type, artifact] of expected) {
      expect([name, answer.projects.get(name)?.projectType]).toEqual([name, type])
      expect(answer.projects.get(name)!.artifactDirs).toContain(artifact)
    }
    // Kondo needs a `*.py` file to see Python: `pyproject.toml` alone is no project.
    for (const name of others) expect(answer.projects.has(name)).toBe(false)
  })

  test("reads markers as Kondo does: files only, its special cases, and one pick in name order", async () => {
    const answer = await ask([
      // `C` sorts before `p`, so Cargo is picked, every time and on every machine.
      { id: "combined", entries: [file("package.json"), file("Cargo.toml")] },
      { id: "react-native", entries: [file("package.json"), directory("ios"), directory("android")] },
      // Kondo reads neither a marker nor `ios` through a link.
      { id: "links", entries: [file("package.json"), link("ios"), link("android")] },
      { id: "linked-marker", entries: [link("Cargo.toml"), directory("src")] },
      { id: "marker-directory", entries: [directory("package.json")] },
      { id: "godot-csharp", entries: [file("Game.csproj"), file("project.godot")] },
      { id: "unity", entries: [file("Game.csproj"), file("Assembly-CSharp.csproj")] },
      { id: "none", entries: [file("README.md"), file("package-lock.json"), directory("src")] },
    ])
    expect(answer.projects.get("combined")?.projectType).toBe("Cargo")
    expect(answer.projects.get("react-native")).toMatchObject({ projectType: "Node (React Native)" })
    expect(answer.projects.get("react-native")!.artifactDirs).toContain("ios/Pods")
    expect(answer.projects.get("links")?.projectType).toBe("Node")
    expect(answer.projects.has("linked-marker")).toBe(false)
    expect(answer.projects.has("marker-directory")).toBe(false)
    expect(answer.projects.get("godot-csharp")?.projectType).toBe("Godot 4.x")
    expect(answer.projects.get("unity")?.projectType).toBe("Unity")
    expect(answer.projects.has("none")).toBe(false)
    expect(answer.unprobed.size).toBe(0)
  })

  test("decides nothing for a directory whose names differ only by case", async () => {
    const answer = await ask([{ id: "folded", entries: [file("PACKAGE.JSON"), file("package.json")] }])
    expect(answer.projects.has("folded")).toBe(false)
    expect([...answer.unprobed]).toEqual(["folded"])
  })

  test("classifies the fixture end to end with the default detector, as the collector runs it", async () => {
    const { pack } = await fixture()
    const packaged = await pack("real")
    const { paths, meta } = readArchive(await readFile(packaged.path))
    expect(meta.regenerable).toMatchObject({ status: "classified", detector: { tool: "agent-duel-kondo-rules", kondoLib: "0.9.0" } })
    // `mixed` holds a Cargo and a Node marker: Cargo is picked, so only `mixed/target` is left out.
    expect(rootsIn(paths)).toEqual(without("node_modules", "packages/app/node_modules", "crate/target", "mixed/target"))
  })
})
