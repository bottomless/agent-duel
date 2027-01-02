import { randomUUID } from "crypto"
import { constants } from "fs"
import {
  chmod,
  copyFile,
  link,
  lstat,
  lutimes,
  mkdir,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "fs/promises"
import path from "path"

export type CopyMethod = "clonefile" | "reflink" | "hardlink" | "copy"

/** A copy that shares blocks with its source without sharing an inode. */
export type CloneMethod = Exclude<CopyMethod, "hardlink" | "copy">

/**
 * Clone a file or a directory tree copy-on-write, or report that this filesystem cannot.
 *
 * The trees this moves are dependency directories: hundreds of megabytes across tens of
 * thousands of small files. Cloning shares blocks with the source, so the copy costs disk
 * only where the two later diverge — but on a tree this shape, *time* is dominated by the
 * per-file syscall count, not by bytes. macOS `clonefile(2)` clones a whole directory in
 * one call and is roughly ten times faster than walking the tree with `cp -Rc`
 * (3s against 29s on a 90k-file `node_modules`), so it is worth reaching for directly.
 *
 * Each volume is probed once and remembered by device ID, so filesystems without copy-on-write
 * (`ext4`, `NTFS`) return `undefined` without walking the tree or spawning `cp`.
 */
export interface CloneOptions {
  /**
   * Where a directory is built before it moves to `target` in one rename. It must be on the
   * target's volume and outside anything watched: a tree cloned child by child reports every
   * child as created, and a watch begun just after would count that as a write. Moved in whole,
   * the tree reports only its root, as a single `clonefile(2)` does.
   */
  readonly staging?: string
  /**
   * Stops a clone between two entries, removes what it built, and rejects with the
   * signal's reason. A stopped battle need not wait for the rest of its dependency copy.
   */
  readonly signal?: AbortSignal
}

export interface LinkDependencyOptions extends CloneOptions {
  /** Canonical checkout root, used to retarget absolute workspace junctions into `targetRoot`. */
  readonly canonicalRoot?: string
  /** Contestant worktree root receiving the dependency tree. */
  readonly targetRoot?: string
}

const CLONE_NOFOLLOW = 0x0001
const FILE_CONCURRENCY = 32

const LINKABLE_DEPENDENCY_ROOTS = new Set(["node_modules", ".venv", "venv", "__pypackages__", ".pixi", "Pods"])
export const DEPENDENCY_CACHE_ROOTS = new Set([".cache", ".tmp", ".vite", ".vite-temp", ".parcel-cache", ".turbo"])
const DEPENDENCY_MUTABLE_ROOT_FILES = new Set([
  ".package-lock.json",
  ".modules.yaml",
  ".yarn-integrity",
  ".yarn-state.yml",
  ".bun-tag",
  ".pnp.cjs",
  ".pnp.loader.mjs",
  "pyvenv.cfg",
])

/** Package-manager dependency directories whose immutable package files can be hardlinked safely. */
export function isLinkableDependencyRoot(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/\/+$/, "")
  if (!normalized) return false
  const base = path.posix.basename(normalized)
  return LINKABLE_DEPENDENCY_ROOTS.has(base)
}

/**
 * Top-level bundler and test-runner caches inside a dependency root. They hold absolute paths
 * to the checkout and are rewritten in place, so a hardlinked dependency copy leaves them out.
 */
export function isSkippedDependencyEntry(relativeInsideRoot: string): boolean {
  const normalized = relativeInsideRoot.replaceAll("\\", "/").replace(/^\/+/, "")
  if (!normalized) return false
  const first = normalized.split("/", 1)[0]!
  return DEPENDENCY_CACHE_ROOTS.has(first)
}

/**
 * Metadata, native addons and generated files inside a dependency root that package managers,
 * native rebuilders (`electron-rebuild`, `node-gyp`) or codegen tools rewrite in place (`O_TRUNC`)
 * instead of unlinking first: root lock manifests, pnpm's virtual-store lockfile, Prisma's
 * generated `.prisma` client (both hoisted and inside `.pnpm`), compiled `.node` addons and
 * `.forge-meta` stamps, and Python `.pth` path hooks.
 */
export function isMutableDependencyFile(relativeInsideRoot: string): boolean {
  const normalized = relativeInsideRoot.replaceAll("\\", "/").replace(/^\/+/, "")
  if (!normalized) return false
  if (normalized === ".pnpm/lock.yaml") return true
  if (normalized.startsWith(".prisma/") || normalized.includes("/.prisma/")) return true
  if (normalized.endsWith(".pth") || normalized.endsWith(".node")) return true
  if (path.posix.basename(normalized) === ".forge-meta") return true
  if (normalized.includes("/")) return false
  return DEPENDENCY_MUTABLE_ROOT_FILES.has(normalized) || normalized.startsWith(".pnpm-workspace-state")
}

export async function patchedPackageNames(projectRoot: string): Promise<Set<string>> {
  const result = new Set<string>()
  const files = await readdir(path.join(projectRoot, "patches")).catch(() => [])
  for (const file of files) {
    if (!file.endsWith(".patch")) continue
    const parts = file.slice(0, -".patch".length).split("+")
    if (file.startsWith("@") && parts.length >= 3) {
      result.add(`${parts[0]}/${parts[1]}`)
    } else if (!file.startsWith("@") && parts.length >= 2 && parts[0]) {
      result.add(parts[0])
    }
  }
  return result
}

export function isPatchedPackageEntry(relativeInsideRoot: string, patchedPackages: ReadonlySet<string>): boolean {
  if (patchedPackages.size === 0) return false
  const normalized = relativeInsideRoot.replaceAll("\\", "/")
  for (const pkg of patchedPackages) {
    if (normalized.startsWith(`${pkg}/`) || normalized.includes(`/node_modules/${pkg}/`)) return true
  }
  return false
}

const volumeCloneCache = new Map<number, Promise<CloneMethod | null>>()
const volumeHardlinkCache = new Map<number, Promise<boolean>>()

let darwinClonefile: ((source: string, target: string) => boolean) | null | undefined

async function loadDarwinClonefile() {
  if (process.platform !== "darwin") return null
  if (darwinClonefile !== undefined) return darwinClonefile
  darwinClonefile = null
  try {
    const { dlopen, FFIType, suffix } = await import("bun:ffi")
    const lib = dlopen(`libSystem.B.${suffix}`, {
      clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    })
    darwinClonefile = (from, to) =>
      lib.symbols.clonefile(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`), CLONE_NOFOLLOW) === 0
  } catch {
    darwinClonefile = null
  }
  return darwinClonefile
}

async function probeVolumeClone(directory: string): Promise<CloneMethod | null> {
  if (process.platform !== "darwin" && process.platform !== "linux") return null
  const info = await stat(directory).catch(() => undefined)
  if (!info) return null
  const cached = volumeCloneCache.get(info.dev)
  if (cached) return await cached

  let writable = false
  const probe = (async (): Promise<CloneMethod | null> => {
    const stem = path.join(directory, `.clone-probe-${process.pid}-${randomUUID()}`)
    const copy = `${stem}.clone`
    try {
      await writeFile(stem, "")
      writable = true
      if (process.platform === "darwin") {
        const syscall = await loadDarwinClonefile()
        if (syscall && syscall(stem, copy)) return "clonefile"
        const spawned = await spawnClone(["cp", "-Rc"])(stem, copy)
        return spawned ? "clonefile" : null
      }
      const reflinked = await copyFile(stem, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE).then(
        () => true,
        () => false,
      )
      return reflinked ? "reflink" : null
    } catch {
      return null
    } finally {
      await rm(stem, { force: true }).catch(() => undefined)
      await rm(copy, { recursive: true, force: true }).catch(() => undefined)
    }
  })()

  volumeCloneCache.set(info.dev, probe)
  const method = await probe
  if (!writable) volumeCloneCache.delete(info.dev)
  return method
}

/** Whether `directory` sits on a volume that supports copy-on-write cloning. */
export async function canCloneDirectory(directory: string): Promise<boolean> {
  if (process.platform !== "darwin" && process.platform !== "linux") return false
  await mkdir(directory, { recursive: true }).catch(() => undefined)
  return (await probeVolumeClone(directory)) !== null
}

/** Whether `directory` sits on a volume that supports hardlinks (`link(2)` / `CreateHardLinkW`). */
export async function canHardlinkDirectory(directory: string): Promise<boolean> {
  await mkdir(directory, { recursive: true }).catch(() => undefined)
  const info = await stat(directory).catch(() => undefined)
  if (!info) return false
  const cached = volumeHardlinkCache.get(info.dev)
  if (cached) return await cached

  let writable = false
  const probe = (async () => {
    const stem = path.join(directory, `.link-probe-${process.pid}-${randomUUID()}`)
    const linked = `${stem}.link`
    try {
      await writeFile(stem, "")
      writable = true
      await link(stem, linked)
      return true
    } catch {
      return false
    } finally {
      await rm(linked, { force: true }).catch(() => undefined)
      await rm(stem, { force: true }).catch(() => undefined)
    }
  })()

  volumeHardlinkCache.set(info.dev, probe)
  const supported = await probe
  if (!writable) volumeHardlinkCache.delete(info.dev)
  return supported
}

export async function cloneTree(
  source: string,
  target: string,
  options: CloneOptions = {},
): Promise<CloneMethod | undefined> {
  options.signal?.throwIfAborted()
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined
  const sourceStats = await lstat(source).catch(() => undefined)
  if (!sourceStats) return undefined
  const targetParent = path.dirname(target)
  await mkdir(targetParent, { recursive: true })
  const parentStats = await stat(targetParent).catch(() => undefined)
  if (!parentStats || sourceStats.dev !== parentStats.dev) return undefined
  if ((await probeVolumeClone(targetParent)) === null) return undefined

  if (options.staging && sourceStats.isDirectory()) {
    await mkdir(options.staging, { recursive: true })
    const stagingStats = await stat(options.staging).catch(() => undefined)
    if (stagingStats?.dev === parentStats.dev) {
      const staged = path.join(options.staging, `${path.basename(target)}-${randomUUID()}`)
      const method = await cloneWithStrategies(source, staged, options.signal).catch((reason: unknown) => {
        // A stopped clone can leave most of a dependency tree behind. Nothing else uses its unique
        // staging name, so it is removed in the background rather than holding up the stop.
        void rm(staged, { recursive: true, force: true }).catch(() => undefined)
        throw reason
      })
      if (method === undefined) {
        await rm(staged, { recursive: true, force: true })
        return undefined
      }
      const moved = await rename(staged, target).then(
        () => true,
        () => false,
      )
      if (moved) return method
      await rm(staged, { recursive: true, force: true })
    }
  }
  return await cloneWithStrategies(source, target, options.signal).catch(async (reason: unknown) => {
    await rm(target, { recursive: true, force: true })
    throw reason
  })
}

/** Rejects, leaving the partial tree for the caller to remove, when the signal stops the clone. */
async function cloneWithStrategies(source: string, target: string, signal?: AbortSignal) {
  for (const strategy of cloneStrategies()) {
    const cloned = await strategy.attempt(source, target, signal)
    signal?.throwIfAborted()
    if (cloned) return strategy.method
    await rm(target, { recursive: true, force: true })
  }
  return undefined
}

/**
 * Clone one regular file copy-on-write, keeping its mode, times and extended attributes as a
 * tree clone does. Runs in-process without spawning a worker or `cp`.
 */
export async function cloneFile(source: string, target: string): Promise<CloneMethod | undefined> {
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined
  const stats = await lstat(source).catch(() => undefined)
  if (!stats) return undefined
  if (!stats.isFile()) return await cloneTree(source, target)
  const parent = path.dirname(target)
  await mkdir(parent, { recursive: true })
  const parentStats = await stat(parent).catch(() => undefined)
  if (!parentStats || stats.dev !== parentStats.dev) return undefined
  const volumeMethod = await probeVolumeClone(parent)
  if (!volumeMethod) return undefined

  if (process.platform === "darwin") {
    const syscall = await loadDarwinClonefile()
    if (!syscall) return await cloneTree(source, target)
    return syscall(source, target) ? "clonefile" : undefined
  }

  const cloned = await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE).then(
    () => true,
    () => false,
  )
  if (!cloned) return undefined
  await chmod(target, stats.mode & 0o7777).catch(() => undefined)
  await lutimes(target, stats.atime, stats.mtime).catch(() => undefined)
  return "reflink"
}

/**
 * Copy a directory tree, preferring a copy-on-write clone.
 *
 * An existing target is left alone. Callers copy into a freshly checked out worktree, so
 * anything already at the target came from the base tree and must not be replaced.
 */
export async function copyTree(source: string, target: string): Promise<"cloned" | "copied" | "skipped"> {
  if (await exists(target)) return "skipped"
  if (await cloneTree(source, target)) return "cloned"
  await copyDirectory(source, target)
  return "copied"
}

/**
 * Copy a file or directory tree in full, for when it cannot be cloned. Links are copied as links,
 * as `cp` with `verbatimSymlinks` does. Files keep their modification times, as a clone's do: the
 * two sides of a battle are told apart by them (`matchCopiedContent`), and `signal` stops the copy
 * mid-tree on every platform.
 *
 * Windows has no clone to reach for, and a sequential copy triggers an antivirus scan on each new
 * file: a 9,600-file `node_modules` took 7s, while Robocopy's threads copy that tree in 1.8s.
 * Anything robocopy could not copy is retried through the concurrent copier so callers see the
 * underlying filesystem error.
 */
export async function copyDirectory(source: string, target: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const sourceStats = await lstat(source)
  if (process.platform === "win32" && sourceStats.isDirectory()) {
    try {
      const robocopy = Bun.spawn(
        [
          path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "robocopy.exe"),
          source,
          target,
          // Subdirectories, empty ones too; data, attributes and times; links as links.
          ...["/E", "/COPY:DAT", "/DCOPY:T", "/SL", "/SJ", "/MT:16", "/R:0", "/W:0"],
          ...["/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", ...(signal ? { signal } : {}) },
      )
      const code = await robocopy.exited
      if (signal?.aborted) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
        signal.throwIfAborted()
      }
      // Below 8 every file was copied.
      if (code < 8) return
    } catch (error) {
      if (signal?.aborted) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
        signal.throwIfAborted()
      }
      throw error
    }
    await rm(target, { recursive: true, force: true })
  }
  try {
    await copyTreeConcurrent(source, target, signal)
  } catch (error) {
    if (signal?.aborted) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined)
      signal.throwIfAborted()
    }
    throw error
  }
}

/**
 * Hardlink a package-manager dependency directory (`node_modules`, `.venv`, etc.) into a worktree
 * when copy-on-write is unavailable.
 *
 * Every directory is created anew and every symlink or workspace junction resolves inside the
 * contestant's worktree, so module resolution stays isolated. Package files share inodes with
 * the source (zero extra disk blocks), while top-level mutable package-manager state files are
 * plain-copied and transient bundler caches (`.cache`, `.vite`, `.turbo`) are omitted.
 */
type SettledOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: unknown }

function captureRejection(promise: Promise<unknown>): Promise<SettledOutcome> {
  return promise.then(
    () => ({ ok: true }),
    (reason: unknown) => ({ ok: false, reason }),
  )
}

async function awaitCaptured(
  jobs: readonly Promise<SettledOutcome>[],
  subdirectories: readonly Promise<SettledOutcome>[],
) {
  const jobResults = await Promise.all(jobs)
  const subResults = await Promise.all(subdirectories)
  for (const result of jobResults) {
    if (!result.ok) throw result.reason
  }
  for (const result of subResults) {
    if (!result.ok) throw result.reason
  }
}

export async function linkDependencyTree(
  source: string,
  target: string,
  options: LinkDependencyOptions = {},
): Promise<boolean> {
  options.signal?.throwIfAborted()
  const sourceStats = await lstat(source).catch(() => undefined)
  if (!sourceStats?.isDirectory()) return false
  const targetParent = path.dirname(target)
  await mkdir(targetParent, { recursive: true })
  const parentStats = await stat(targetParent).catch(() => undefined)
  if (!parentStats || sourceStats.dev !== parentStats.dev) return false
  if (!(await canHardlinkDirectory(targetParent))) return false

  const isNodeModules = path.basename(source) === "node_modules" || path.basename(target) === "node_modules"
  const patchedPackages = isNodeModules
    ? await patchedPackageNames(options.canonicalRoot ?? path.dirname(source))
    : new Set<string>()

  const build = async (destination: string) => {
    const run = createLimiter(FILE_CONCURRENCY, options.signal)
    const walk = async (
      fromDir: string,
      toDir: string,
      relativeDir: string,
      dirStats: Awaited<ReturnType<typeof lstat>>,
    ) => {
      options.signal?.throwIfAborted()
      await mkdir(toDir, { recursive: true })
      const entries = await readdir(fromDir)
      const subdirectories: Array<Promise<SettledOutcome>> = []
      const fileJobs: Array<Promise<SettledOutcome>> = []

      for (const name of entries) {
        if (options.signal?.aborted) break
        const relativeEntry = relativeDir ? `${relativeDir}/${name}` : name
        if (isSkippedDependencyEntry(relativeEntry)) continue
        const fromPath = path.join(fromDir, name)
        const toPath = path.join(toDir, name)
        fileJobs.push(
          captureRejection(
            run(async () => {
              const entryStats = await lstat(fromPath)
              if (entryStats.isDirectory()) {
                subdirectories.push(captureRejection(walk(fromPath, toPath, relativeEntry, entryStats)))
                return
              }
              if (entryStats.isSymbolicLink()) {
                await copyLink(fromPath, toPath, {
                  sourceRoot: source,
                  finalTargetRoot: target,
                  ...(options.canonicalRoot ? { canonicalRoot: options.canonicalRoot } : {}),
                  ...(options.targetRoot ? { targetRoot: options.targetRoot } : {}),
                })
                return
              }
              if (!entryStats.isFile()) return
              if (isMutableDependencyFile(relativeEntry) || isPatchedPackageEntry(relativeEntry, patchedPackages)) {
                await copyFile(fromPath, toPath, constants.COPYFILE_EXCL)
                await lutimes(toPath, entryStats.atime, entryStats.mtime).catch(() => undefined)
                return
              }
              try {
                await link(fromPath, toPath)
              } catch (error) {
                const code = (error as NodeJS.ErrnoException | null)?.code
                // NTFS caps a single MFT record at 1,024 hardlinks; copy the individual file past it.
                if (code === "EMLINK") {
                  await copyFile(fromPath, toPath, constants.COPYFILE_EXCL)
                  await lutimes(toPath, entryStats.atime, entryStats.mtime).catch(() => undefined)
                  return
                }
                throw error
              }
            }),
          ),
        )
      }

      await awaitCaptured(fileJobs, subdirectories)
      options.signal?.throwIfAborted()
      if (process.platform !== "win32") await chmod(toDir, Number(dirStats.mode) & 0o7777).catch(() => undefined)
    }

    await walk(source, destination, "", sourceStats)
  }

  if (options.staging) {
    await mkdir(options.staging, { recursive: true })
    const stagingStats = await stat(options.staging).catch(() => undefined)
    if (stagingStats?.dev === parentStats.dev) {
      const staged = path.join(options.staging, `${path.basename(target)}-${randomUUID()}`)
      try {
        await build(staged)
        options.signal?.throwIfAborted()
      } catch (reason) {
        void rm(staged, { recursive: true, force: true }).catch(() => undefined)
        if (options.signal?.aborted) throw options.signal.reason ?? reason
        return false
      }
      const moved = await rename(staged, target).then(
        () => true,
        () => false,
      )
      if (moved) return true
      await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  try {
    await build(target)
    options.signal?.throwIfAborted()
    return true
  } catch (reason) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined)
    if (options.signal?.aborted) throw options.signal.reason ?? reason
    return false
  }
}

function createLimiter(concurrency: number, signal?: AbortSignal) {
  let active = 0
  const queue: Array<() => void> = []
  const next = () => {
    while (active < concurrency && queue.length > 0) {
      const resume = queue.shift()!
      resume()
    }
  }
  return async <T>(task: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted()
    if (active >= concurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = queue.indexOf(resume)
          if (index >= 0) queue.splice(index, 1)
          reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"))
        }
        const resume = () => {
          signal?.removeEventListener("abort", onAbort)
          resolve()
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        if (signal?.aborted) {
          onAbort()
          return
        }
        queue.push(resume)
      })
    }
    signal?.throwIfAborted()
    active++
    try {
      return await task()
    } finally {
      active--
      next()
    }
  }
}

function stripVerbatimPrefix(value: string) {
  return process.platform === "win32" && value.startsWith("\\\\?\\") ? value.slice(4) : value
}

function isInside(root: string, candidate: string) {
  const rel = path.relative(root, candidate)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Retarget absolute workspace symlinks or Windows junctions inside a kept `node_modules` directory
 * after its slot was moved by rename (for example `_spares/spare-*` → `<chat>/generation-1-a` or
 * `generation-1-a` → `generation-2-a`).
 *
 * POSIX package managers emit relative symlinks (`../../packages/app`), which follow a slot rename
 * on their own. Windows junctions always store an absolute kernel path, so after a slot rename
 * they still name the old slot path until retargeted here. Returns `true` when any link changed.
 */
export async function retargetMovedWorkspaceLinks(
  dependencyRoot: string,
  canonicalRoot: string,
  targetRoot: string,
): Promise<boolean> {
  const resolvedCanonical = path.resolve(canonicalRoot)
  const resolvedTarget = path.resolve(targetRoot)
  const worktreesRoot = path.join(resolvedCanonical, ".agent-duel", "worktrees")
  let changed = false

  const resolveSubpath = async (absoluteLinkTarget: string): Promise<string | undefined> => {
    const resolved = path.resolve(absoluteLinkTarget)
    if (isInside(resolvedTarget, resolved)) return undefined
    if (isInside(worktreesRoot, resolved)) {
      const rel = path.relative(worktreesRoot, resolved)
      const parts = rel.split(path.sep).filter(Boolean)
      for (const prefixLen of [2, 1]) {
        if (parts.length > prefixLen) {
          const candidate = path.join(resolvedTarget, ...parts.slice(prefixLen))
          if (await exists(candidate)) return candidate
        }
      }
    }
    if (isInside(resolvedCanonical, resolved) && !isInside(worktreesRoot, resolved)) {
      const candidate = path.join(resolvedTarget, path.relative(resolvedCanonical, resolved))
      if (await exists(candidate)) return candidate
    }
    return undefined
  }

  const scanPackageDir = async (dir: string) => {
    const names = await readdir(dir).catch(() => [] as string[])
    for (const name of names) {
      if (name === ".bin" || name === ".cache" || name === ".pnpm") continue
      const full = path.join(dir, name)
      const info = await lstat(full).catch(() => undefined)
      if (!info) continue
      if (info.isSymbolicLink()) {
        const raw = await readlink(full).catch(() => undefined)
        if (!raw) continue
        const clean = stripVerbatimPrefix(raw)
        if (!path.isAbsolute(clean)) continue
        const nextTarget = await resolveSubpath(clean)
        if (!nextTarget) continue
        await rm(full, { recursive: true, force: true })
        await createPlatformLink(nextTarget, full)
        changed = true
      } else if (name.startsWith("@") && info.isDirectory()) {
        await scanPackageDir(full)
      }
    }
  }

  await scanPackageDir(dependencyRoot)

  const pnpmDir = path.join(dependencyRoot, ".pnpm")
  if ((await lstat(pnpmDir).catch(() => undefined))?.isDirectory()) {
    await scanPackageDir(path.join(pnpmDir, "node_modules"))
    const entries = await readdir(pnpmDir).catch(() => [] as string[])
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "lock.yaml") continue
      const nestedNm = path.join(pnpmDir, entry, "node_modules")
      if ((await lstat(nestedNm).catch(() => undefined))?.isDirectory()) {
        await scanPackageDir(nestedNm)
      }
    }
  }

  return changed
}

async function createPlatformLink(destination: string, targetPath: string) {
  if (process.platform !== "win32") {
    await symlink(destination, targetPath)
    return
  }
  try {
    await symlink(destination, targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "EPERM") throw error
    const targetStats = await stat(destination).catch(() => undefined)
    if (targetStats?.isDirectory()) {
      await symlink(path.resolve(destination), targetPath, "junction")
      return
    }
    throw error
  }
}

export interface CopyDependencyLinkRoots {
  readonly sourceRoot: string
  readonly finalTargetRoot: string
  readonly canonicalRoot?: string
  readonly targetRoot?: string
}

export async function copyDependencyLink(sourcePath: string, targetPath: string, roots: CopyDependencyLinkRoots) {
  return await copyLink(sourcePath, targetPath, roots)
}

async function copyLink(sourcePath: string, targetPath: string, roots: CopyDependencyLinkRoots) {
  const raw = await readlink(sourcePath)
  const clean = stripVerbatimPrefix(raw)
  let destination = raw
  if (path.isAbsolute(clean)) {
    const resolved = path.resolve(clean)
    const sourceRoot = path.resolve(roots.sourceRoot)
    const finalTargetRoot = path.resolve(roots.finalTargetRoot)
    const canonicalRoot = roots.canonicalRoot ? path.resolve(roots.canonicalRoot) : undefined
    const targetRoot = roots.targetRoot ? path.resolve(roots.targetRoot) : undefined
    if (isInside(sourceRoot, resolved)) {
      destination = path.join(finalTargetRoot, path.relative(sourceRoot, resolved))
    } else if (canonicalRoot && targetRoot && isInside(canonicalRoot, resolved)) {
      destination = path.join(targetRoot, path.relative(canonicalRoot, resolved))
    } else {
      destination = clean
    }
  }

  if (process.platform !== "win32") {
    await symlink(destination, targetPath)
    return
  }

  try {
    await symlink(destination, targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "EPERM") throw error
    const directoryTarget = path.isAbsolute(destination)
      ? destination
      : path.resolve(path.dirname(sourcePath), destination)
    const targetStats = await stat(sourcePath).catch(() => stat(directoryTarget).catch(() => undefined))
    if (!targetStats?.isDirectory()) throw error
    await symlink(destination, targetPath, "junction")
  }
}

async function copyTreeConcurrent(source: string, target: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const rootStats = await lstat(source)
  await mkdir(path.dirname(target), { recursive: true })
  if (rootStats.isSymbolicLink()) {
    await copyLink(source, target, { sourceRoot: source, finalTargetRoot: target })
    return
  }
  if (rootStats.isFile()) {
    await copyFile(source, target)
    if (process.platform !== "win32") await chmod(target, rootStats.mode & 0o7777).catch(() => undefined)
    await lutimes(target, rootStats.atime, rootStats.mtime).catch(() => undefined)
    return
  }
  if (!rootStats.isDirectory()) return

  const run = createLimiter(FILE_CONCURRENCY, signal)
  const walk = async (fromDir: string, toDir: string, dirStats: Awaited<ReturnType<typeof lstat>>) => {
    signal?.throwIfAborted()
    await mkdir(toDir, { recursive: true })
    const entries = await readdir(fromDir)
    const subdirectories: Array<Promise<SettledOutcome>> = []
    const jobs: Array<Promise<SettledOutcome>> = []
    for (const name of entries) {
      if (signal?.aborted) break
      jobs.push(
        captureRejection(
          run(async () => {
            const fromPath = path.join(fromDir, name)
            const toPath = path.join(toDir, name)
            const entryStats = await lstat(fromPath)
            if (entryStats.isDirectory()) {
              subdirectories.push(captureRejection(walk(fromPath, toPath, entryStats)))
              return
            }
            if (entryStats.isSymbolicLink()) {
              await copyLink(fromPath, toPath, { sourceRoot: source, finalTargetRoot: target })
              return
            }
            if (!entryStats.isFile()) return
            await copyFile(fromPath, toPath)
            if (process.platform !== "win32") await chmod(toPath, entryStats.mode & 0o7777).catch(() => undefined)
            await lutimes(toPath, entryStats.atime, entryStats.mtime).catch(() => undefined)
          }),
        ),
      )
    }
    await awaitCaptured(jobs, subdirectories)
    signal?.throwIfAborted()
    if (process.platform !== "win32") await chmod(toDir, Number(dirStats.mode) & 0o7777).catch(() => undefined)
    await lutimes(toDir, dirStats.atime, dirStats.mtime).catch(() => undefined)
  }

  await walk(source, target, rootStats)
}

interface CloneStrategy {
  readonly method: CloneMethod
  readonly attempt: (source: string, target: string, signal?: AbortSignal) => Promise<boolean>
}

// Concurrent whole-tree clones contend badly on dependency trees. Keep the engine responsive,
// but admit only one clone worker job at a time across Arena sessions.
let cloneWorkerTail = Promise.resolve()

function cloneStrategies(): readonly CloneStrategy[] {
  if (process.platform === "darwin") {
    const syscall = workerClone(CLONEFILE_WORKER)
    const spawned = { method: "clonefile", attempt: spawnClone(["cp", "-Rc"]) } as const
    return [{ method: "clonefile", attempt: syscall }, spawned]
  }
  if (process.platform === "linux") {
    const syscall = workerClone(REFLINK_WORKER)
    const spawned = { method: "reflink", attempt: spawnClone(["cp", "-a", "--reflink=always"]) } as const
    return [{ method: "reflink", attempt: syscall }, spawned]
  }
  return []
}

function spawnClone(command: readonly string[]) {
  return async (source: string, target: string, signal?: AbortSignal) => {
    const child = Bun.spawn([...command, source, target], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(signal ? { signal } : {}),
    })
    return (await child.exited) === 0
  }
}

const CLONEFILE_WORKER = String.raw`
  import { dlopen, FFIType, suffix } from "bun:ffi";
  import { chmodSync, lstatSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
  import { basename, join } from "node:path";
  const lib = dlopen("libSystem.B." + suffix, {
    clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
  });
  const clone = (source, target) =>
    lib.symbols.clonefile(Buffer.from(source + "\0"), Buffer.from(target + "\0"), 0x0001) === 0;
  let stop;
  const split = (source, target, depth) => {
    if (Atomics.load(stop, 0) !== 0) return false;
    const stats = lstatSync(source);
    if (!stats.isDirectory()) return clone(source, target);
    if (depth > 0 && !basename(source).startsWith("@")) return clone(source, target);
    mkdirSync(target);
    for (const entry of readdirSync(source)) {
      if (!split(join(source, entry), join(target, entry), depth + 1)) return false;
    }
    chmodSync(target, stats.mode & 0o7777);
    utimesSync(target, stats.atime, stats.mtime);
    return true;
  };
  self.onmessage = (event) => {
    const { source, target } = event.data;
    stop = event.data.stop;
    let cloned = false;
    try {
      cloned = split(source, target, 0);
    } catch {}
    self.postMessage(cloned);
  };
`

const REFLINK_WORKER = String.raw`
  import { chmodSync, constants, copyFileSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, utimesSync } from "node:fs";
  import { join } from "node:path";
  const FLAGS = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE;
  let stop;
  const walk = (source, target) => {
    if (Atomics.load(stop, 0) !== 0) return false;
    const stats = lstatSync(source);
    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
      return true;
    }
    if (stats.isFile()) {
      copyFileSync(source, target, FLAGS);
      chmodSync(target, stats.mode & 0o7777);
      lutimesSync(target, stats.atime, stats.mtime);
      return true;
    }
    if (!stats.isDirectory()) return false;
    mkdirSync(target);
    for (const entry of readdirSync(source)) {
      if (!walk(join(source, entry), join(target, entry))) return false;
    }
    chmodSync(target, stats.mode & 0o7777);
    utimesSync(target, stats.atime, stats.mtime);
    return true;
  };
  self.onmessage = (event) => {
    const { source, target } = event.data;
    stop = event.data.stop;
    let cloned = false;
    try {
      cloned = walk(source, target);
    } catch {}
    self.postMessage(cloned);
  };
`

/**
 * One worker for every clone. Starting a worker costs a few milliseconds, more than cloning a
 * small tree, and a resync can clone a few hundred small trees in a row. The clones are one at a
 * time anyway, so one worker serves them all. Unreferenced so it never keeps the process alive,
 * and replaced after any error.
 */
let activeCloneWorker: { readonly worker: Worker; readonly url: string; readonly script: string } | undefined

function dropCloneWorker() {
  const current = activeCloneWorker
  activeCloneWorker = undefined
  if (!current) return
  current.worker.terminate()
  URL.revokeObjectURL(current.url)
}

/**
 * Run copy-on-write cloning in a Bun worker. Syscalls are fast but synchronous, and large
 * dependency trees would otherwise block Arena sessions and the HTTP server.
 *
 * On macOS a directory is cloned one child at a time rather than in one call: a whole-tree clone
 * blocks every `rename(2)` on the volume until it returns (0.9-1.3 s for one `node_modules`).
 * On Linux `COPYFILE_FICLONE_FORCE` clones each regular file with `ioctl(FICLONE)` while checking
 * the shared stop flag between entries so Stop aborts immediately.
 */
function workerClone(script: string): CloneStrategy["attempt"] {
  return async (source, target, signal) => {
    const previous = cloneWorkerTail
    let release = () => {}
    cloneWorkerTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    const stop = new Int32Array(new SharedArrayBuffer(4))
    const abort = () => Atomics.store(stop, 0, 1)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    try {
      if (activeCloneWorker && activeCloneWorker.script !== script) dropCloneWorker()
      if (!activeCloneWorker) {
        const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
        // Bun's worker has Node's `unref`; the DOM type it is declared with does not.
        const worker: Worker & { unref?: () => void } = new Worker(url)
        worker.unref?.()
        activeCloneWorker = { worker, url, script }
      }
      const { worker } = activeCloneWorker
      return await new Promise<boolean>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data === true)
        worker.onerror = reject
        worker.postMessage({ source, target, stop })
      })
    } catch {
      dropCloneWorker()
      return false
    } finally {
      signal?.removeEventListener("abort", abort)
      release()
    }
  }
}

async function exists(target: string) {
  return await stat(target).then(
    () => true,
    () => false,
  )
}
