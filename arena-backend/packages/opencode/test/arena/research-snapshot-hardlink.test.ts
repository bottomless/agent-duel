import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { copyIgnoredSeed, createIgnoredContentSnapshot } from "../../src/arena/copy-snapshot"
import {
  exportInputsArchive,
  exportReadsArchive,
  INPUTS_DIGEST_NAME,
  INPUTS_META_NAME,
  inputsSource,
  READS_META_NAME,
  readsSource,
} from "../../src/arena/research-snapshot/inputs-archive"
import type { SnapshotRepository } from "../../src/arena/research-snapshot/git-objects"
import { SnapshotInputs, type ReadChunk } from "../../src/arena/research-snapshot/inputs"
import type { EffectiveLimits } from "../../src/arena/research-snapshot/policy"
import { tmpdir } from "../../../core/test/fixture/tmpdir"

const limits: EffectiveLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxFiles: 10_000,
  maxPatchBytes: 16 * 1024 * 1024,
  deniedPaths: ["*.pem"],
}

function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(cwd, ".gitconfig-empty"),
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@localhost",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@localhost",
    },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

interface TarEntry {
  readonly path: string
  readonly type: string
  readonly link?: string
  readonly mode?: string
  readonly data: Buffer
}

function readTar(file: Buffer): TarEntry[] {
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

async function whole(file: string): Promise<ReadChunk[]> {
  const bytes = await readFile(file)
  return [{ path: file, offset: 0, bytes, size: bytes.length }]
}

async function createWorkspaceLink(targetDir: string, linkPath: string) {
  await mkdir(path.dirname(linkPath), { recursive: true })
  if (process.platform === "win32") {
    await symlink(path.resolve(targetDir), linkPath, "junction")
    return
  }
  await symlink(path.relative(path.dirname(linkPath), targetDir), linkPath)
}

function fakeJobs(repository: SnapshotRepository) {
  const admitted: { kind: string; turnID: string; skip?: { reason: string; detail: string } }[] = []
  return {
    admitted,
    repositoryOf: () => repository,
    admitFrozen(kind: "inputs" | "repo" | "environment", turnID: string, skip?: { reason: string; detail: string }) {
      admitted.push({ kind, turnID, ...(skip ? { skip } : {}) })
      return true
    },
  }
}

describe("research snapshots with hardlinked dependencies and workspace junctions", () => {
  test("measures Kondo node_modules without copying, archives sibling ignored files, and records workspace reads cleanly", async () => {
    await using dir = await tmpdir()
    const root = path.join(dir.path, "project")
    const staged = path.join(root, ".agent-duel", "worktrees", "chat-1", "generation-1-a")
    const snapshots = path.join(dir.path, "snapshots")
    await mkdir(path.join(root, "packages", "pkg-a"), { recursive: true })
    await writeFile(path.join(root, ".gitconfig-empty"), "")
    await writeFile(path.join(root, ".gitignore"), "node_modules/\nlocal.db\n.agent-duel/\n.gitconfig-empty\n")
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "monorepo", workspaces: ["packages/*"] }))
    await writeFile(path.join(root, "packages", "pkg-a", "index.ts"), "export const value = 1\n")

    git(root, ["init", "-q", "-b", "main"])
    git(root, ["add", ".gitignore", "package.json", "packages/pkg-a/index.ts"])
    git(root, ["commit", "-q", "-m", "initial"])
    const head = git(root, ["rev-parse", "HEAD"])
    const baseTree = git(root, ["rev-parse", "HEAD^{tree}"])

    await mkdir(path.join(root, "node_modules", "dep"), { recursive: true })
    await writeFile(path.join(root, "node_modules", "dep", "index.js"), "module.exports = 42\n")
    await createWorkspaceLink(path.join(root, "packages", "pkg-a"), path.join(root, "node_modules", "@app", "pkg-a"))
    await writeFile(path.join(root, "local.db"), "sqlite-bytes\n")

    // Stage Side A without CoW, exercising hardlinked node_modules + retargeted workspace link.
    await mkdir(path.join(staged, "packages", "pkg-a"), { recursive: true })
    await writeFile(path.join(staged, ".gitignore"), "node_modules/\nlocal.db\n.agent-duel/\n.gitconfig-empty\n")
    await writeFile(path.join(staged, "package.json"), JSON.stringify({ name: "monorepo", workspaces: ["packages/*"] }))
    await writeFile(path.join(staged, "packages", "pkg-a", "index.ts"), "export const value = 1\n")
    git(dir.path, ["clone", "-q", "--bare", root, `${staged}.git`])

    const manifest = await createIgnoredContentSnapshot({
      canonical: root,
      clone: async () => undefined,
    })
    const nmEntry = manifest.entries.find((item) => item.relativePath === "node_modules")
    expect(nmEntry?.method).toBe("hardlink")
    expect(nmEntry?.state).toBe("copied")

    await copyIgnoredSeed({
      targetRoot: staged,
      manifest,
      clone: async () => undefined,
    })

    const jobs = fakeJobs({ root })
    const inputs = new SnapshotInputs({
      directory: snapshots,
      jobs,
      clone: async () => undefined,
      tmpOf: (session) => path.join(dir.path, "tmp", session),
    })

    const outcome = await inputs.freeze({
      turnID: "turn-hardlink-1",
      stagedRoot: staged,
      entries: manifest.entries,
      head,
    })
    expect(outcome).toBe("frozen")
    await inputs.flush()

    const packaged = await exportInputsArchive({
      source: inputsSource(snapshots, "turn-hardlink-1"),
      regenerable: { repository: { root } },
      baseTree,
      limits,
      destination: path.join(dir.path, "inputs.tar.zst"),
      engine: {},
    })
    const entries = readTar(await readFile(packaged.path))
    const byPath = new Map(entries.map((item) => [item.path, item]))
    expect(byPath.get("ignored/local.db")?.data.toString()).toBe("sqlite-bytes\n")
    expect(entries.some((item) => item.path.startsWith("ignored/node_modules"))).toBe(false)
    const metaText = byPath.get(INPUTS_META_NAME)!.data.toString()
    const meta = JSON.parse(metaText)
    expect(meta.omittedByReason.regenerable_kondo).toBe(1)
    expect(metaText).not.toContain(dir.path)
    expect(JSON.parse(byPath.get(INPUTS_DIGEST_NAME)!.data.toString()).contentDigest).toBe(
      packaged.diagnostics.contentDigest,
    )

    // Bind ReadTool observer: reading a hardlinked dependency file records its bytes under workspace,
    // while reading through the retargeted workspace junction stays inside the worktree (no checkout leak).
    inputs.bind({
      rootSessionID: "session-a",
      turnID: "turn-hardlink-1",
      side: "a",
      worktree: staged,
      checkout: root,
    })
    const depFile = path.join(staged, "node_modules", "dep", "index.js")
    const wsFile = path.join(staged, "node_modules", "@app", "pkg-a", "index.ts")
    inputs.recordRead("session-a", { path: depFile, chunks: await whole(depFile) })
    inputs.recordRead("session-a", { path: wsFile, chunks: await whole(wsFile) })
    await inputs.flush()
    await inputs.flushSide("turn-hardlink-1", "a")

    const readsArchive = await exportReadsArchive({
      source: readsSource(snapshots, "turn-hardlink-1", "a"),
      side: "a",
      limits,
      destination: path.join(dir.path, "reads-a.tar.zst"),
      engine: {},
    })
    const readsEntries = readTar(await readFile(readsArchive.path))
    const readsMeta = JSON.parse(readsEntries.find((item) => item.path === READS_META_NAME)!.data.toString())
    const recorded = readsMeta.events.filter((event: { event: string }) => event.event !== "bound")
    expect(recorded).toMatchObject([
      {
        event: "read",
        root: "workspace",
        path: "node_modules/dep/index.js",
        sha256: sha256("module.exports = 42\n"),
        complete: true,
      },
    ])
  })

  test("freezes non-Kondo polyglot node_modules with Windows workspace junctions without EPERM and prechecks oversized roots", async () => {
    await using dir = await tmpdir()
    const root = path.join(dir.path, "polyglot")
    const staged = path.join(root, ".agent-duel", "worktrees", "chat-1", "generation-1-a")
    const snapshots = path.join(dir.path, "snapshots")
    await mkdir(path.join(root, "packages", "ui"), { recursive: true })
    await writeFile(path.join(root, ".gitconfig-empty"), "")
    await writeFile(path.join(root, ".gitignore"), "node_modules/\nvenv/\nz-keep.txt\n.agent-duel/\n.gitconfig-empty\n")
    // Cargo.toml sorts before package.json, so Kondo classifies the root as Cargo and keeps node_modules.
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n')
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "app", workspaces: ["packages/*"] }))
    await writeFile(path.join(root, "packages", "ui", "index.ts"), "export const ui = true\n")

    git(root, ["init", "-q", "-b", "main"])
    git(root, ["add", ".gitignore", "Cargo.toml", "package.json", "packages/ui/index.ts"])
    git(root, ["commit", "-q", "-m", "polyglot"])
    const head = git(root, ["rev-parse", "HEAD"])
    const baseTree = git(root, ["rev-parse", "HEAD^{tree}"])

    await mkdir(path.join(root, "node_modules", "dep"), { recursive: true })
    await writeFile(path.join(root, "node_modules", "dep", "index.js"), "export default 1\n")
    await createWorkspaceLink(path.join(root, "packages", "ui"), path.join(root, "node_modules", "@app", "ui"))
    // Oversized non-Kondo venv/ (5,000 bytes > 512-byte plainCopy test budget) sorts after local.db/node_modules
    // or before z-keep.txt: verify precheck skips writing venv/ and preserves budget for z-keep.txt!
    await mkdir(path.join(root, "venv", "lib"), { recursive: true })
    await writeFile(path.join(root, "venv", "lib", "heavy.py"), "x".repeat(5_000))
    await writeFile(path.join(root, "z-keep.txt"), "kept-after-venv\n")

    await mkdir(path.join(staged, "packages", "ui"), { recursive: true })
    await writeFile(path.join(staged, "packages", "ui", "index.ts"), "export const ui = true\n")
    git(dir.path, ["clone", "-q", "--bare", root, `${staged}.git`])

    const manifest = await createIgnoredContentSnapshot({
      canonical: root,
      clone: async () => undefined,
    })
    await copyIgnoredSeed({
      targetRoot: staged,
      manifest,
      clone: async () => undefined,
    })

    const jobs = fakeJobs({ root })
    const inputs = new SnapshotInputs({
      directory: snapshots,
      jobs,
      clone: async () => undefined,
      plainCopy: { bytes: 512, files: 100, ms: 60_000 },
    })

    const outcome = await inputs.freeze({
      turnID: "turn-polyglot-1",
      stagedRoot: staged,
      entries: manifest.entries,
      head,
    })
    expect(outcome).toBe("frozen")
    await inputs.flush()

    const packaged = await exportInputsArchive({
      source: inputsSource(snapshots, "turn-polyglot-1"),
      regenerable: { repository: { root } },
      baseTree,
      limits,
      destination: path.join(dir.path, "polyglot-inputs.tar.zst"),
      engine: {},
    })
    const entries = readTar(await readFile(packaged.path))
    const byPath = new Map(entries.map((item) => [item.path, item]))
    expect(byPath.get("ignored/node_modules/dep/index.js")?.data.toString()).toBe("export default 1\n")
    expect(byPath.get("ignored/z-keep.txt")?.data.toString()).toBe("kept-after-venv\n")
    expect(entries.some((item) => item.path.startsWith("ignored/venv"))).toBe(false)
    const metaText = byPath.get(INPUTS_META_NAME)!.data.toString()
    const meta = JSON.parse(metaText)
    const omittedReasons = Object.fromEntries(
      meta.omitted.map((item: { path: string; reason: string }) => [item.path, item.reason]),
    )
    expect(omittedReasons.venv).toBe("plain_copy_budget")
    if (process.platform === "win32") {
      // Windows junctions store an absolute target, which exportInputsArchive strips cleanly.
      expect(omittedReasons["node_modules/@app/ui"]).toBe("absolute_symlink")
    }
    expect(metaText).not.toContain(dir.path)
  })
})
