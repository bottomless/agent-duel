import { constants } from "fs"
import { chmod, copyFile, cp, link, lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "fs/promises"
import path from "path"
import { cloneTree } from "../util/copy-tree"
import { renameRetrying, transientCopyError } from "../util/rename-retry"

export interface CopyGitStateInput {
  /** Canonical common git directory, absolute. */
  readonly source: string
  /** Host directory to create. Must not exist. */
  readonly target: string
  /**
   * Ref name prefixes, each ending in `/`, left out of the copy along with their reflogs.
   * Only a files-backend repository is filtered; reftable refs are left to the caller.
   */
  readonly excludeRefPrefixes?: readonly string[]
  /** Override the clone for filesystems without copy-on-write support in tests. */
  readonly clone?: typeof cloneTree
  /** How many times the copy is tried; see `copyGitState`. */
  readonly attempts?: number
  /** The wait before the second attempt, growing by as much before each later one. */
  readonly retryDelayMs?: number
}

const COPY_ATTEMPTS = 5
const COPY_RETRY_DELAY_MS = 200
const LINK_FALLBACK_CODES = new Set(["EXDEV", "EMLINK", "EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"])

/**
 * True for a top-level git directory entry that must not reach a host copy: the
 * linked-worktree registrations, which would register the developer's worktrees inside the
 * contestant; the per-worktree half of the config, which belongs to the developer's checkout
 * and not to a copy of it; the file-system monitor's directory, which holds a live Unix socket
 * that cannot be copied at all; and lock files, which mark a write in flight in the source and
 * would block every ref update in the host. Everything else is copied, including the index and
 * the files of an operation in progress; a bare repository does not read them.
 *
 * `config.worktree` matters three times, because git reads it whenever `extensions.worktreeConfig`
 * is set and it wins over `config`. The source's copy is dropped: `git config --worktree core.bare
 * false` there would survive the bare-ification below and make `git worktree add` fail with
 * `'main' is already used by worktree at <host>`; `git sparse-checkout set` turns the extension on
 * by itself, and the `core.sparseCheckout` it leaves would give the contestant a partial tree
 * without saying so. The host then writes its own, because with the extension on a `core.bare` in
 * the shared `config` reaches the linked worktrees too and makes the contestant bare, so
 * `git reset --hard` in it dies with `this operation must be run in a work tree`. `core.bare`
 * belongs in the bare host's own `config.worktree`, which no linked worktree reads.
 */
export function isExcludedGitEntry(name: string) {
  return name === "worktrees" || name === "config.worktree" || name === "fsmonitor--daemon" || name.endsWith(".lock")
}

/**
 * Loose objects at which a checkout's objects are packed. Battle results reach the checkout
 * through small fetches, which git keeps loose, and a host copy links or copies every loose object
 * as a file of its own: 6,000 of them took 1.5 s a copy on Windows, the same objects in one pack
 * 65 ms. The auto maintenance that each of those fetches starts left all 6,000 loose.
 */
export const LOOSE_OBJECT_LIMIT = 1024

/**
 * The repack for `LOOSE_OBJECT_LIMIT`. A geometric repack packs every loose object, reachable or
 * not, rolls the smaller packs up with them, and then deletes only what the new pack holds. Nothing
 * is pruned, so an object the engine wrote without a ref, or one the developer's stash dropped,
 * stays. `-l` leaves out the packs a checkout borrows through `objects/info/alternates`, as
 * `git gc` does; without it a checkout cloned with `--reference` gets copies of its mirror's packs.
 * Deleting a pack that a multi-pack-index covers deletes the index too, so one that exists is
 * written again. Two threads and no bitmap keep it a background job on the developer's machine.
 */
export async function packLooseObjectsArgs(gitDir: string) {
  const midx = await stat(path.join(gitDir, "objects", "pack", "multi-pack-index")).then(
    () => true,
    () => false,
  )
  return [
    ...["-c", "pack.threads=2", "-c", "pack.windowMemory=64m"],
    ...["repack", "-d", "-l", "-q", "-n", "--geometric=2", "--no-write-bitmap-index"],
    ...(midx ? ["--write-midx"] : []),
  ]
}

/**
 * Temporary pack files in a git directory older than a day. A repack killed with the engine on
 * Windows leaves its partial pack behind, which every host copy would then carry; git itself waits
 * two weeks to prune one.
 */
export async function staleTemporaryPacks(gitDir: string) {
  const directory = path.join(gitDir, "objects", "pack")
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  const names = (await readdir(directory).catch(() => [])).filter((name) => name.startsWith("tmp_"))
  const stale = await Promise.all(
    names.map((name) =>
      stat(path.join(directory, name)).then(
        (info) => (info.mtimeMs < cutoff ? path.join(directory, name) : undefined),
        () => undefined,
      ),
    ),
  )
  return stale.filter((file): file is string => file !== undefined)
}

/** The loose objects in a git directory, counted without starting git. */
export async function countLooseObjects(gitDir: string) {
  const objects = path.join(gitDir, "objects")
  const fanout = (await readdir(objects).catch(() => [])).filter((name) => /^[0-9a-f]{2}$/.test(name))
  const counts = await Promise.all(
    fanout.map((name) =>
      readdir(path.join(objects, name)).then(
        (entries) => entries.filter((entry) => /^[0-9a-f]{38}$|^[0-9a-f]{62}$/.test(entry)).length,
        () => 0,
      ),
    ),
  )
  return counts.reduce((sum, count) => sum + count, 0)
}

/**
 * Copy a git directory into a new bare repository.
 *
 * The copy is what makes a contestant behave like the developer's checkout: the same
 * hooks, config, remotes, objects, and refs. The copy lands in `<target>.partial` and is
 * renamed at the end, so a `HEAD` at the target means the copy is complete.
 *
 * The whole directory is cloned copy-on-write first where the volume supports it. Where
 * copy-on-write is unavailable (`ext4`, `NTFS`), immutable loose and packed objects under
 * `objects/` are hardlinked like `git clone --local` while refs, config, hooks, logs and
 * `objects/info` are copied separately so neither side shares mutable files or sees objects
 * imported into the checkout while the battle runs.
 *
 * The source is a live git directory. A ref `git pack-refs` folds in, or a loose object a repack
 * removes, can go between the listing and the read, and on Windows an antivirus or an editor can
 * hold a file open without sharing it; robocopy then gives up on the file and `cp` fails with
 * ENOENT or EBUSY. Either ended the battle. Each attempt starts again from an empty `.partial`,
 * so the copy is run again for about two seconds before the error stands.
 */
export async function copyGitState(input: CopyGitStateInput) {
  const attempts = input.attempts ?? COPY_ATTEMPTS
  const delayMs = input.retryDelayMs ?? COPY_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return await copyGitStateOnce(input)
    } catch (error) {
      if (attempt >= attempts || !transientCopyError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
    }
  }
}

async function copyGitStateOnce(input: CopyGitStateInput) {
  const partial = `${input.target}.partial`
  const clone = input.clone ?? cloneTree
  await rm(partial, { recursive: true, force: true })
  const { mode } = await stat(input.source)
  if (!(await cloneGitDirectory(input.source, partial, clone))) {
    // On Windows robocopy copies metadata outside `objects/` first; if a ref is locked it cleans
    // up and falls back to `cp` below so callers receive the underlying EBUSY error.
    const robocopiedMetadata = await robocopyGitMetadata(input.source, partial)
    if (!robocopiedMetadata) {
      // cloneTree creates its parent first; preserve the mode cp would give a new git directory.
      await mkdir(partial, { recursive: true, mode })
    }
    const clonedObjects = !robocopiedMetadata && (await cloneObjects(input.source, partial, clone))
    const linkedObjectDirs = clonedObjects ? new Set<string>() : await linkGitObjects(input.source, partial)
    if (robocopiedMetadata) {
      await copyRemainingObjectsEntries(input.source, partial, linkedObjectDirs)
    } else {
      await cp(input.source, partial, {
        recursive: true,
        filter: (entry) => {
          const relative = path.relative(input.source, entry)
          if (!relative) return true
          const segments = relative.split(path.sep)
          if (clonedObjects && segments[0] === "objects") return false
          if (segments[0] === "objects" && segments.length >= 2 && linkedObjectDirs.has(segments[1]!)) {
            return false
          }
          if (segments.length === 1) return !isExcludedGitEntry(segments[0]!)
          // Below the top level only lock files are skipped: a directory named `worktrees` deep
          // in `refs/heads/` is a branch, not the registration directory.
          return !path.basename(entry).endsWith(".lock")
        },
      })
    }
  }
  await chmod(partial, mode)
  await absoluteAlternates(path.join(input.source, "objects"), path.join(partial, "objects", "info", "alternates"))
  // Read together: neither key is written below, and a git process takes tens of milliseconds to
  // start on Windows.
  const [worktreeConfig, refStorage] = await Promise.all([
    gitConfigBool(partial, "extensions.worktreeConfig"),
    gitConfigValue(partial, "extensions.refStorage"),
  ])
  if (worktreeConfig) {
    // Exit 5: the key was not set. Anything else is a real failure.
    await gitConfig(partial, ["--unset", "core.bare"], [0, 5])
    await gitConfig(partial, ["--worktree", "core.bare", "true"])
  } else {
    await gitConfig(partial, ["core.bare", "true"])
  }
  await gitConfig(partial, ["--unset", "core.worktree"], [0, 5])
  if (input.excludeRefPrefixes?.length) await dropRefs(partial, input.excludeRefPrefixes, refStorage)
  await renameRetrying(partial, input.target)
}

/**
 * Delete every ref under `prefixes` from a copied git directory: the loose refs, their lines
 * in `packed-refs` with the peeled line that follows each, and their reflogs.
 *
 * Edited as files, so no git process has to list a few thousand battle refs first; nothing
 * reads the copy before the rename after this, so nothing sees it half filtered. A reftable
 * repository keeps refs in binary tables only git may edit, so it is left alone and the
 * caller removes those refs through git.
 */
async function dropRefs(gitDir: string, prefixes: readonly string[], storage: string | undefined) {
  if (storage !== undefined && storage !== "files") return
  for (const prefix of prefixes) {
    const relative = prefix.replace(/\/+$/, "")
    for (const root of [gitDir, path.join(gitDir, "logs")]) {
      const target = path.join(root, relative)
      // A file at the prefix is a ref named like the namespace, `refs/heads/agent-duel` itself,
      // which is not under it.
      if ((await lstat(target).catch(() => undefined))?.isDirectory()) {
        await rm(target, { recursive: true, force: true })
      }
    }
  }
  const packed = path.join(gitDir, "packed-refs")
  const text = await readFile(packed, "utf8").catch(() => undefined)
  if (text === undefined) return
  const kept: string[] = []
  let dropping = false
  for (const line of text.split("\n")) {
    // `^<id>` is the peeled value of the ref on the line above and goes with it.
    if (line.startsWith("^")) {
      if (!dropping) kept.push(line)
      continue
    }
    const name = line.startsWith("#") ? "" : line.slice(line.indexOf(" ") + 1)
    dropping = prefixes.some((prefix) => name.startsWith(prefix))
    if (!dropping) kept.push(line)
  }
  const filtered = kept.join("\n")
  if (filtered !== text) await writeFile(packed, filtered)
}

/**
 * Clone the whole git directory and bring it to what the filtered copy would produce. The
 * excluded top-level entries and lock files outside `objects` are removed, as the filter skips
 * them. A symlink or special file anywhere, or a lock under `objects`, means the clone is not
 * that copy: it is discarded and `false` returned, and the caller takes the per-part path.
 */
async function cloneGitDirectory(source: string, target: string, clone: typeof cloneTree) {
  const method = await clone(source, target).catch(() => undefined)
  if (method && (await lstat(target).catch(() => undefined))?.isDirectory()) {
    for (const name of await readdir(target)) {
      if (isExcludedGitEntry(name)) await rm(path.join(target, name), { recursive: true, force: true })
    }
    const entries = await readdir(target, { recursive: true, withFileTypes: true })
    const locks: string[] = []
    const faithful = entries.every((entry) => {
      if (!entry.isFile() && !entry.isDirectory()) return false
      if (!entry.name.endsWith(".lock")) return true
      const full = path.join(entry.parentPath, entry.name)
      locks.push(full)
      return path.relative(target, full).split(path.sep)[0] !== "objects"
    })
    if (faithful) {
      for (const lock of locks) await rm(lock, { recursive: true, force: true })
      return true
    }
  }
  await rm(target, { recursive: true, force: true })
  return false
}

/**
 * Copy git metadata outside `objects/` with robocopy, skipping what the filtered copy skips: the
 * excluded top-level entries (named by full path so a branch directory called `worktrees` deeper
 * down is kept), `objects/` (populated through hardlinks), and every lock file.
 */
async function robocopyGitMetadata(source: string, target: string) {
  if (process.platform !== "win32") return false
  const child = Bun.spawn(
    [
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "robocopy.exe"),
      source,
      target,
      ...["/E", "/COPY:DAT", "/DCOPY:T", "/MT:16", "/R:0", "/W:0"],
      ...["/XD", path.join(source, "worktrees"), path.join(source, "fsmonitor--daemon"), path.join(source, "objects")],
      ...["/XF", path.join(source, "config.worktree"), path.join(source, "fsmonitor--daemon"), "*.lock"],
      ...["/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  )
  // Below 8 every file was copied.
  if ((await child.exited) < 8) return true
  await rm(target, { recursive: true, force: true })
  return false
}

async function cloneObjects(source: string, target: string, clone: typeof cloneTree) {
  const objects = path.join(target, "objects")
  const method = await clone(path.join(source, "objects"), objects)
  if (method && (await lstat(objects).catch(() => undefined))?.isDirectory()) {
    // Validate the completed clone, not the changing source. The filtered copy excludes
    // locks and resolves symlinks; a raw clone must not bypass either behavior.
    const entries = await readdir(objects, { recursive: true, withFileTypes: true })
    if (entries.every((entry) => !entry.name.endsWith(".lock") && (entry.isFile() || entry.isDirectory()))) {
      return true
    }
  }
  await rm(objects, { recursive: true, force: true })
  return false
}

function isObjectSubdirectory(name: string) {
  return name === "pack" || /^[0-9a-f]{2}$/.test(name)
}

async function linkOrCopyObjectFile(sourceFile: string, targetFile: string) {
  try {
    await link(sourceFile, targetFile)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code && LINK_FALLBACK_CODES.has(code)) {
      await copyFile(sourceFile, targetFile, constants.COPYFILE_EXCL)
      return
    }
    throw error
  }
}

/**
 * Hardlink immutable loose and packed objects into `targetGitDir/objects`, returning the top-level
 * `objects/` directory names (`pack`, `00`..`ff`) that were populated. Lock files and in-flight
 * temporary files (`tmp_*`) are skipped; `objects/info` is left to the filtered metadata copy so
 * `alternates`, `commit-graph`, and any relative symlinks remain independent per host.
 */
async function linkGitObjects(sourceGitDir: string, targetGitDir: string): Promise<Set<string>> {
  const sourceObjects = path.join(sourceGitDir, "objects")
  const targetObjects = path.join(targetGitDir, "objects")
  const stats = await lstat(sourceObjects).catch(() => undefined)
  if (!stats?.isDirectory()) return new Set()

  await mkdir(targetObjects, { recursive: true })
  const linked = new Set<string>()
  const entries = await readdir(sourceObjects, { withFileTypes: true })
  const candidates = entries.filter((entry) => entry.isDirectory() && isObjectSubdirectory(entry.name))

  await Promise.all(
    candidates.map(async (directory) => {
      const fromDir = path.join(sourceObjects, directory.name)
      const toDir = path.join(targetObjects, directory.name)
      const children = await readdir(fromDir, { withFileTypes: true })
      const wanted = children.filter((child) => !child.name.endsWith(".lock") && !child.name.startsWith("tmp_"))
      if (!wanted.every((child) => child.isFile())) return
      await mkdir(toDir, { recursive: true })
      for (const child of wanted) {
        await linkOrCopyObjectFile(path.join(fromDir, child.name), path.join(toDir, child.name))
      }
      linked.add(directory.name)
    }),
  )

  return linked
}

async function copyRemainingObjectsEntries(
  sourceGitDir: string,
  targetGitDir: string,
  linkedObjectDirs: ReadonlySet<string>,
) {
  const sourceObjects = path.join(sourceGitDir, "objects")
  const targetObjects = path.join(targetGitDir, "objects")
  const entries = await readdir(sourceObjects).catch(() => [])
  await mkdir(targetObjects, { recursive: true })
  for (const name of entries) {
    if (linkedObjectDirs.has(name) || name.endsWith(".lock")) continue
    await cp(path.join(sourceObjects, name), path.join(targetObjects, name), {
      recursive: true,
      filter: (entry) => !path.basename(entry).endsWith(".lock"),
    })
  }
}

/** A relative alternates line is relative to the source objects directory, not the copy's. */
async function absoluteAlternates(sourceObjects: string, file: string) {
  const text = await readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return
  const lines = text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#") || path.isAbsolute(trimmed)) return line
    return path.resolve(sourceObjects, trimmed)
  })
  await writeFile(file, lines.join("\n"))
}

/** Exit 1 means the key is unset, which reads as undefined. */
async function gitConfigValue(gitDir: string, key: string) {
  const child = Bun.spawn(["git", "--git-dir", gitDir, "config", "--get", key], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const text = await new Response(child.stdout).text()
  const code = await child.exited
  if (code === 1) return undefined
  if (code !== 0) throw new Error(`git config --get ${key} failed with exit ${code}`)
  return text.trim().toLowerCase()
}

/** Exit 1 means the key is unset, which reads as false. */
async function gitConfigBool(gitDir: string, key: string) {
  const child = Bun.spawn(["git", "--git-dir", gitDir, "config", "--type=bool", "--get", key], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const text = await new Response(child.stdout).text()
  const code = await child.exited
  if (code === 1) return false
  if (code !== 0) throw new Error(`git config --get ${key} failed with exit ${code}`)
  return text.trim() === "true"
}

async function gitConfig(gitDir: string, args: readonly string[], allowed: readonly number[] = [0]) {
  const child = Bun.spawn(["git", "--git-dir", gitDir, "config", ...args], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  const code = await child.exited
  if (allowed.includes(code)) return
  const detail = (await new Response(child.stderr).text()).trim()
  throw new Error(`git config ${args.join(" ")} failed with exit ${code}${detail ? `: ${detail}` : ""}`)
}
