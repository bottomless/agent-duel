import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Transform, type TransformCallback } from "node:stream"
import { syncFile, SnapshotSkip } from "./archive"
import {
  gitBytes,
  gitText,
  objectFormatOf,
  ObjectReader,
  repositoryArgs,
  repositoryEnvironment,
  type SnapshotRepository,
} from "./git-objects"
import { deniedPathMatcher, unsafeName, type EffectiveLimits } from "./policy"

/**
 * Patch format 1: the bytes of `git diff-tree -p --binary --full-index --no-renames` from the
 * frozen tree to a side's ending tree, with `a/` and `b/` prefixes and short submodule lines.
 * Plumbing and explicit flags keep the user's diff configuration (textconv, external diff, prefix
 * settings) out of it. An unchanged result is an empty patch. Apply it with
 * `git apply --cached --binary` to an index holding exactly the frozen tree.
 */
export const PATCH_FORMAT_VERSION = 1

export interface PatchSummary {
  readonly files: number
  readonly additions: number
  readonly deletions: number
  readonly binaryFiles: number
  readonly modeChanges: number
  readonly symlinks: number
  readonly gitlinks: number
  readonly deletedFiles: number
}

export interface StagedPatch {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly summary: PatchSummary
  /** The tree the patch produced when applied to the frozen tree in an isolated repository. */
  readonly appliedTree: string
  readonly exportMs: number
}

const ZERO = /^0+$/

function splitZ(bytes: Buffer) {
  const parts: Buffer[] = []
  let start = 0
  for (;;) {
    const end = bytes.indexOf(0, start)
    if (end < 0) break
    parts.push(bytes.subarray(start, end))
    start = end + 1
  }
  return parts
}

async function checkChangedFiles(input: {
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly endTree: string
  readonly limits: EffectiveLimits
}) {
  const raw = splitZ(
    await gitBytes(input.repository, "read_side_changes", [
      "diff-tree",
      "-r",
      "-z",
      "--raw",
      "--no-abbrev",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=none",
      input.baseTree,
      input.endTree,
    ]),
  )
  const denied = deniedPathMatcher(input.limits.deniedPaths)
  const reader = new ObjectReader(input.repository)
  let modeChanges = 0
  let symlinks = 0
  let gitlinks = 0
  let deletedFiles = 0
  let changedFiles = 0
  let changedBytes = 0
  try {
    for (let index = 0; index + 1 < raw.length; index += 2) {
      const meta = raw[index]!.toString("latin1")
      const file = raw[index + 1]!
      const [srcMode, dstMode, srcOid, dstOid, status] = meta.replace(/^:/, "").split(" ")
      if (!srcMode || !dstMode || !srcOid || !dstOid || !status) throw new Error(`Unexpected diff-tree line: ${meta}`)
      const text = file.toString("utf8")
      if (file.toString("latin1").split("/").some((name) => unsafeName(Buffer.from(name, "latin1")))) {
        throw new SnapshotSkip("unsafe_path", text)
      }
      if (srcMode !== dstMode && !ZERO.test(srcMode) && !ZERO.test(dstMode)) modeChanges++
      // A deletion or replacement can carry the old file's bytes under a newer export policy.
      if (denied(text)) throw new SnapshotSkip("denied_path", text)
      if (!ZERO.test(srcMode) && srcMode !== "160000") {
        const { size } = await reader.info(srcOid)
        if (size > input.limits.maxFileBytes) throw new SnapshotSkip("file_too_large", `${text} (${size} bytes)`)
      }
      if (status.startsWith("D")) {
        deletedFiles++
        continue
      }
      const type = Number.parseInt(dstMode, 8) & 0o170000
      if (type === 0o160000) {
        gitlinks++
        continue
      }
      if (type === 0o120000) symlinks++
      changedFiles++
      if (changedFiles > input.limits.maxFiles) throw new SnapshotSkip("too_many_files", `more than ${input.limits.maxFiles}`)
      const { size } = await reader.info(dstOid)
      changedBytes += size
      if (changedBytes > input.limits.maxTotalBytes) throw new SnapshotSkip("total_too_large", `more than ${input.limits.maxTotalBytes} bytes`)
      if (size > input.limits.maxFileBytes) throw new SnapshotSkip("file_too_large", `${text} (${size} bytes)`)
    }
  } finally {
    await reader.close()
  }
  return { modeChanges, symlinks, gitlinks, deletedFiles }
}

async function numstat(repository: SnapshotRepository, baseTree: string, endTree: string) {
  const parts = splitZ(
    await gitBytes(repository, "read_side_numstat", [
      "diff-tree",
      "-r",
      "-z",
      "--numstat",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=none",
      baseTree,
      endTree,
    ]),
  )
  let files = 0
  let additions = 0
  let deletions = 0
  let binaryFiles = 0
  for (const part of parts) {
    const [added, removed] = part.toString("latin1").split("\t")
    if (added === undefined || removed === undefined) continue
    files++
    if (added === "-" || removed === "-") binaryFiles++
    else {
      additions += Number(added)
      deletions += Number(removed)
    }
  }
  return { files, additions, deletions, binaryFiles }
}

class PatchMeter extends Transform {
  readonly hash = createHash("sha256")
  bytes = 0
  constructor(private readonly limit: number) {
    super()
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    this.bytes += chunk.length
    if (this.bytes > this.limit) {
      callback(new SnapshotSkip("patch_too_large", `more than ${this.limit} bytes`))
      return
    }
    this.hash.update(chunk)
    callback(null, chunk)
  }
}

async function writePatch(input: {
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly endTree: string
  readonly destination: string
  readonly limit: number
}) {
  const child = Bun.spawn(
    [
      "git",
      ...repositoryArgs(input.repository),
      "diff-tree",
      "-p",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-textconv",
      "--no-ext-diff",
      "--no-color",
      "--submodule=short",
      "--ignore-submodules=none",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "-r",
      input.baseTree,
      input.endTree,
    ],
    { env: repositoryEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  )
  const meter = new PatchMeter(input.limit)
  const stderr = new Response(child.stderr).text()
  try {
    await pipeline(
      async function* () {
        const reader = child.stdout.getReader()
        try {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return
            yield chunk.value
          }
        } finally {
          reader.releaseLock()
        }
      },
      meter,
      createWriteStream(input.destination, { flags: "wx" }),
    )
  } catch (error) {
    child.kill()
    await child.exited.catch(() => undefined)
    throw error
  }
  const code = await child.exited
  if (code !== 0) throw new Error(`git diff-tree failed: ${(await stderr).trim()}`)
  return { bytes: meter.bytes, sha256: meter.hash.digest("hex") }
}

/**
 * Applies a patch to `baseTree` in a temporary repository whose configuration is empty and which
 * borrows the user's objects through `alternates`, then returns the tree it produced. Nothing is
 * written to the user's repository.
 */
export async function applyInIsolation(input: {
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly patchFile: string
  readonly empty: boolean
}) {
  const objects = await gitText(input.repository, "find_objects_directory", [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ])
  const directory = await mkdtemp(path.join(tmpdir(), "agent-duel-snapshot-verify-"))
  try {
    const home = path.join(directory, "home")
    const worktree = path.join(directory, "repo")
    const globalConfig = path.join(directory, "gitconfig")
    await writeFile(globalConfig, "")
    const env = repositoryEnvironment({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_ATTR_NOSYSTEM: "1",
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_INDEX_FILE: path.join(directory, "index"),
    })
    const isolated = { root: worktree }
    const format = objectFormatOf(input.baseTree)
    const init = Bun.spawn(["git", "init", "-q", `--object-format=${format}`, worktree], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    if ((await init.exited) !== 0) throw new Error(`git init failed: ${await new Response(init.stderr).text()}`)
    await writeFile(path.join(worktree, ".git", "objects", "info", "alternates"), `${objects}\n`)
    await gitBytes(isolated, "read_base_tree", ["read-tree", input.baseTree], { env })
    if (!input.empty) {
      await gitBytes(
        isolated,
        "apply_side_patch",
        ["apply", "--cached", "--binary", "--whitespace=nowarn", input.patchFile],
        { env },
      )
    }
    return await gitText(isolated, "write_applied_tree", ["write-tree"], { env })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** Writes and verifies one side's patch. A policy breach throws `SnapshotSkip`. */
export async function exportSidePatch(input: {
  readonly repository: SnapshotRepository
  readonly baseTree: string
  readonly endTree: string
  readonly limits: EffectiveLimits
  readonly destination: string
}): Promise<StagedPatch> {
  const started = performance.now()
  const partial = `${input.destination}.partial`
  try {
    const changes = await checkChangedFiles(input)
    const counts = await numstat(input.repository, input.baseTree, input.endTree)
    await rm(partial, { force: true })
    const written = await writePatch({ ...input, destination: partial, limit: input.limits.maxPatchBytes })
    await syncFile(partial)
    const appliedTree = await applyInIsolation({
      repository: input.repository,
      baseTree: input.baseTree,
      patchFile: partial,
      empty: written.bytes === 0,
    })
    if (appliedTree !== input.endTree) {
      throw new Error(`Patch applied to ${appliedTree}, not the recorded ending tree ${input.endTree}`)
    }
    await rename(partial, input.destination)
    return {
      path: input.destination,
      ...written,
      summary: { ...counts, ...changes },
      appliedTree,
      exportMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
}

export * as SnapshotPatch from "./patch"
