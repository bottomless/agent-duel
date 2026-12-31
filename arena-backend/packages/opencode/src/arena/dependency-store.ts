import { createHash, randomUUID } from "crypto"
import { type BigIntStats, constants } from "fs"
import {
  chmod,
  copyFile,
  link,
  lstat,
  lutimes,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "fs/promises"
import path from "path"
import {
  canHardlinkDirectory,
  copyDependencyLink,
  DEPENDENCY_CACHE_ROOTS,
  isMutableDependencyFile,
  isPatchedPackageEntry,
  isSkippedDependencyEntry,
  linkDependencyTree,
  patchedPackageNames,
} from "@/util/copy-tree"
import { localStatePath } from "@/worktree/layout"
import { criticalFreeMiB, freeBytes } from "./disk-space"

/**
 * Isolated two-lane dependency store under `<checkout>/.agent-duel/dependency-store/`.
 *
 * Hardlinking contestant worktrees directly to the user's `node_modules` or `.venv` lets in-place
 * lifecycle scripts (`electron-rebuild`, `npm rebuild`, `patch-package`, shell `>>`) overwrite the
 * user's files and the opponent side's files. Keeping two Arena-owned store lanes (`lane-0` and
 * `lane-1`) breaks every inode link to the user's checkout and separates the two sides of every
 * battle, while capping disk use across all warm pairs and spares at two copies instead of one per
 * worktree. Before each seed, patch or kept-slot reuse, the lane is scanned against both the
 * checkout and its own recorded inode/timestamp index; any file the user changed or a previous
 * contestant mutated in place is unlinked first and replaced from the checkout.
 */
export const DEPENDENCY_STORE_DIRNAME = "dependency-store"

export type DependencyLane = 0 | 1

export interface PrepareDependencyLaneInput {
  readonly canonicalRoot: string
  readonly relativePath: string
  readonly targetRoot: string
  readonly signal?: AbortSignal
}

export interface PreparedDependencyLane {
  readonly lane: DependencyLane
  readonly laneTree: string
  readonly generation: number
}

export interface SeedDependencyFromStoreInput extends PrepareDependencyLaneInput {
  readonly target: string
  readonly staging?: string
}

export interface HealKeptDependencyInput extends PrepareDependencyLaneInput {
  readonly target: string
}

interface RecordedFile {
  readonly sourceSize: bigint
  readonly sourceMtimeNs: bigint
  readonly sourceMode: bigint
  readonly laneIno: bigint
  readonly laneSize: bigint
  readonly laneMtimeNs: bigint
  readonly laneMode: bigint
}

interface RecordedLink {
  readonly sourceIno: bigint
  readonly sourceMtimeNs: bigint
  readonly laneIno: bigint
  readonly laneMtimeNs: bigint
}

interface SerializedRecordedFile {
  readonly sourceSize: string
  readonly sourceMtimeNs: string
  readonly sourceMode: string
  readonly laneIno: string
  readonly laneSize: string
  readonly laneMtimeNs: string
  readonly laneMode: string
}

interface SerializedRecordedLink {
  readonly sourceIno: string
  readonly sourceMtimeNs: string
  readonly laneIno: string
  readonly laneMtimeNs: string
}

interface SerializedLaneState {
  readonly version: number
  readonly generation: number
  readonly files: Record<string, SerializedRecordedFile>
  readonly links: Record<string, SerializedRecordedLink>
}

interface LaneState {
  readonly generation: number
  readonly files: ReadonlyMap<string, RecordedFile>
  readonly links: ReadonlyMap<string, RecordedLink>
  readonly healedByGeneration: ReadonlyMap<number, ReadonlySet<string>>
}

interface TargetDirectoryState {
  readonly canonicalRoot: string
  readonly relativePath: string
  readonly lane: DependencyLane
  readonly generation: number
}

interface ProbeFile {
  readonly relativePath: string
  readonly ino: bigint
}

interface ScannedFileEntry {
  readonly kind: "file"
  readonly ino: bigint
  readonly size: bigint
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly mode: bigint
}

interface ScannedDirEntry {
  readonly kind: "dir"
  readonly mode: bigint
}

interface ScannedLinkEntry {
  readonly kind: "link"
  readonly ino: bigint
  readonly mtimeNs: bigint
}

type ScannedEntry = ScannedFileEntry | ScannedDirEntry | ScannedLinkEntry

type SettledOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: unknown }

const SCAN_CONCURRENCY = 32
const STATE_VERSION = 1
const MAX_GENERATION_HISTORY = 64

const laneStates = new Map<string, LaneState>()
const laneLocks = new Map<string, Promise<void>>()
const parentLaneLocks = new Map<string, Promise<void>>()
const targetDirectoryStates = new Map<string, TargetDirectoryState>()
const assignedSlotLanes = new Map<string, DependencyLane>()
const activeSlotSeeds = new Map<string, DependencyLane>()
const externalParentRoundRobin = new Map<string, DependencyLane>()

export function dependencyStorePath(canonicalRoot: string): string {
  return path.join(localStatePath(path.resolve(canonicalRoot)), DEPENDENCY_STORE_DIRNAME)
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeRelative(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
}

function rootStorageKey(relativePath: string): string {
  const normalized = normalizeRelative(relativePath)
  const slug = path.posix.basename(normalized).replace(/[^a-zA-Z0-9._-]/g, "_") || "dep"
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12)
  return `${slug}-${digest}`
}

function laneLockKey(canonicalRoot: string, normalizedRel: string, lane: DependencyLane): string {
  return `${path.resolve(canonicalRoot)}\0${normalizedRel}\0${lane}`
}

function inodeIdentityKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`
}

function isInsidePath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function withSerializedKey<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => gate)
  locks.set(key, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

function explicitLaneFromSlotName(targetRoot: string): DependencyLane | undefined {
  const slotName = path.basename(path.resolve(targetRoot)).toLowerCase()
  if (/(?:^|[-_])(a|0|left)$/.test(slotName)) return 0
  if (/(?:^|[-_])(b|1|right)$/.test(slotName)) return 1
  return undefined
}

async function firstProbeFileInLane(
  laneTree: string,
  state: LaneState | undefined,
  patchedPackages: ReadonlySet<string>,
): Promise<ProbeFile | null> {
  if (state) {
    for (const [relativePath, record] of state.files) {
      if (!isMutableDependencyFile(relativePath) && !isPatchedPackageEntry(relativePath, patchedPackages)) {
        return { relativePath, ino: record.laneIno }
      }
    }
  }
  const walk = async (dir: string, relDir: string): Promise<ProbeFile | null> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (isSkippedDependencyEntry(rel)) continue
      if (entry.isFile() && !isMutableDependencyFile(rel) && !isPatchedPackageEntry(rel, patchedPackages)) {
        const stats = await lstat(path.join(dir, entry.name), { bigint: true }).catch(() => undefined)
        if (stats?.isFile()) return { relativePath: rel, ino: stats.ino }
      }
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (isSkippedDependencyEntry(rel) || !entry.isDirectory()) continue
      const found = await walk(path.join(dir, entry.name), rel)
      if (found) return found
    }
    return null
  }
  return await walk(laneTree, "")
}

async function detectExistingTargetLane(
  canonicalRoot: string,
  normalizedRel: string,
  targetDir: string,
): Promise<DependencyLane | undefined> {
  const targetStats = await lstat(targetDir, { bigint: true }).catch(() => undefined)
  if (!targetStats?.isDirectory()) return undefined
  const remembered = targetDirectoryStates.get(inodeIdentityKey(targetStats))
  if (remembered) return remembered.lane

  const patched =
    path.posix.basename(normalizedRel) === "node_modules" ? await patchedPackageNames(canonicalRoot) : new Set<string>()
  const storeRoot = dependencyStorePath(canonicalRoot)
  const key = rootStorageKey(normalizedRel)
  const candidates: readonly DependencyLane[] = [0, 1]
  for (const lane of candidates) {
    const laneTree = path.join(storeRoot, key, `lane-${lane}`, "tree")
    const state = laneStates.get(laneLockKey(canonicalRoot, normalizedRel, lane))
    const probe = await firstProbeFileInLane(laneTree, state, patched)
    if (!probe) continue
    const existing = await lstat(path.join(targetDir, probe.relativePath), { bigint: true }).catch(() => undefined)
    if (existing?.isFile() && existing.ino === probe.ino) return lane
  }
  return undefined
}

export async function resolveDependencyLane(
  canonicalRoot: string,
  relativePath: string,
  targetRoot: string,
): Promise<DependencyLane> {
  const resolvedCanonical = path.resolve(canonicalRoot)
  const resolvedTarget = path.resolve(targetRoot)
  const normalizedRel = normalizeRelative(relativePath)
  const targetDir = path.join(resolvedTarget, relativePath)

  const detected = await detectExistingTargetLane(resolvedCanonical, normalizedRel, targetDir)
  if (detected !== undefined) {
    assignedSlotLanes.set(resolvedTarget, detected)
    return detected
  }

  const explicit = explicitLaneFromSlotName(resolvedTarget)
  if (explicit !== undefined) {
    assignedSlotLanes.set(resolvedTarget, explicit)
    return explicit
  }

  const existingAssignment = assignedSlotLanes.get(resolvedTarget)
  if (existingAssignment !== undefined) return existingAssignment

  const parentDir = path.dirname(resolvedTarget)
  const stateDir = path.resolve(localStatePath(resolvedCanonical))
  const lockKey = `${resolvedCanonical}\0${parentDir}`

  return await withSerializedKey(parentLaneLocks, lockKey, async () => {
    const cached = assignedSlotLanes.get(resolvedTarget)
    if (cached !== undefined) return cached

    if (!isInsidePath(stateDir, resolvedTarget)) {
      const next: DependencyLane = externalParentRoundRobin.get(lockKey) ?? 0
      const following: DependencyLane = next === 0 ? 1 : 0
      externalParentRoundRobin.set(lockKey, following)
      assignedSlotLanes.set(resolvedTarget, next)
      activeSlotSeeds.set(resolvedTarget, next)
      return next
    }

    let count0 = 0
    let count1 = 0
    const seen = new Set<string>()
    const siblings = await readdir(parentDir, { withFileTypes: true }).catch(() => [])
    for (const entry of siblings) {
      const skipEntry =
        !entry.isDirectory() ||
        entry.name.startsWith(".") ||
        entry.name.endsWith(".git") ||
        entry.name.endsWith(".partial")
      if (skipEntry) continue
      const siblingRoot = path.resolve(parentDir, entry.name)
      if (siblingRoot === resolvedTarget) continue
      seen.add(siblingRoot)
      const assigned =
        assignedSlotLanes.get(siblingRoot) ??
        (await detectExistingTargetLane(resolvedCanonical, normalizedRel, path.join(siblingRoot, relativePath)))
      if (assigned === 0) count0++
      else if (assigned === 1) count1++
    }
    for (const [slotPath, lane] of activeSlotSeeds) {
      if (slotPath === resolvedTarget || seen.has(slotPath) || path.dirname(slotPath) !== parentDir) continue
      if (lane === 0) count0++
      else count1++
    }

    const chosen: DependencyLane = count0 <= count1 ? 0 : 1
    assignedSlotLanes.set(resolvedTarget, chosen)
    activeSlotSeeds.set(resolvedTarget, chosen)
    return chosen
  })
}

async function registerTargetDirectory(
  targetDir: string,
  targetRoot: string,
  canonicalRoot: string,
  normalizedRel: string,
  lane: DependencyLane,
  generation: number,
) {
  activeSlotSeeds.delete(path.resolve(targetRoot))
  const stats = await lstat(targetDir, { bigint: true }).catch(() => undefined)
  if (!stats?.isDirectory()) return
  targetDirectoryStates.set(inodeIdentityKey(stats), {
    canonicalRoot: path.resolve(canonicalRoot),
    relativePath: normalizedRel,
    lane,
    generation,
  })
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

function captureRejection(promise: Promise<unknown>): Promise<SettledOutcome> {
  return promise.then(
    () => ({ ok: true }),
    (reason: unknown) => ({ ok: false, reason }),
  )
}

async function awaitSettled(jobs: readonly Promise<SettledOutcome>[], subdirs: readonly Promise<SettledOutcome>[]) {
  const jobOutcomes = await Promise.all(jobs)
  const subdirOutcomes = await Promise.all(subdirs)
  for (const outcome of jobOutcomes) {
    if (!outcome.ok) throw outcome.reason
  }
  for (const outcome of subdirOutcomes) {
    if (!outcome.ok) throw outcome.reason
  }
}

async function copyVerbatimLink(sourcePath: string, targetPath: string) {
  const raw = await readlink(sourcePath)
  const hasVerbatimPrefix = process.platform === "win32" && raw.startsWith("\\\\?\\")
  const clean = hasVerbatimPrefix ? raw.slice(4) : raw
  if (process.platform !== "win32") {
    await symlink(raw, targetPath)
    return
  }
  try {
    await symlink(clean, targetPath)
  } catch (error) {
    if (errnoCode(error) !== "EPERM") throw error
    const destination = path.isAbsolute(clean) ? clean : path.resolve(path.dirname(sourcePath), clean)
    const targetStats = await stat(sourcePath).catch(() => stat(destination).catch(() => undefined))
    if (!targetStats?.isDirectory()) throw error
    await symlink(destination, targetPath, "junction")
  }
}

async function copyDependencySourceToStaging(source: string, staged: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await mkdir(path.dirname(staged), { recursive: true })

  if (process.platform === "win32") {
    const excludedDirs = [...DEPENDENCY_CACHE_ROOTS].map((cacheName) => path.join(source, cacheName))
    const robocopy = Bun.spawn(
      [
        path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "robocopy.exe"),
        source,
        staged,
        ...["/E", "/COPY:DAT", "/DCOPY:T", "/SL", "/SJ", "/MT:16", "/R:0", "/W:0"],
        ...["/XD", ...excludedDirs],
        ...["/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", ...(signal ? { signal } : {}) },
    )
    const code = await robocopy.exited
    if (signal?.aborted) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined)
      signal.throwIfAborted()
    }
    if (code < 8) return
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
  }

  const run = createLimiter(SCAN_CONCURRENCY, signal)
  const rootStats = await lstat(source)
  const walk = async (fromDir: string, toDir: string, relDir: string, dirStats: Awaited<ReturnType<typeof lstat>>) => {
    signal?.throwIfAborted()
    await mkdir(toDir, { recursive: true })
    const entries = await readdir(fromDir)
    const subdirs: Array<Promise<SettledOutcome>> = []
    const jobs: Array<Promise<SettledOutcome>> = []
    for (const name of entries) {
      if (signal?.aborted) break
      const rel = relDir ? `${relDir}/${name}` : name
      if (isSkippedDependencyEntry(rel)) continue
      const fromPath = path.join(fromDir, name)
      const toPath = path.join(toDir, name)
      jobs.push(
        captureRejection(
          run(async () => {
            const entryStats = await lstat(fromPath)
            if (entryStats.isDirectory()) {
              subdirs.push(captureRejection(walk(fromPath, toPath, rel, entryStats)))
              return
            }
            if (entryStats.isSymbolicLink()) {
              await copyVerbatimLink(fromPath, toPath)
              return
            }
            if (!entryStats.isFile()) return
            await copyFile(fromPath, toPath, constants.COPYFILE_EXCL)
            if (process.platform !== "win32") await chmod(toPath, entryStats.mode & 0o7777).catch(() => undefined)
            await lutimes(toPath, entryStats.atime, entryStats.mtime).catch(() => undefined)
          }),
        ),
      )
    }
    await awaitSettled(jobs, subdirs)
    signal?.throwIfAborted()
    if (process.platform !== "win32") await chmod(toDir, Number(dirStats.mode) & 0o7777).catch(() => undefined)
  }

  try {
    await walk(source, staged, "", rootStats)
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function scanDependencyTree(root: string, signal?: AbortSignal): Promise<Map<string, ScannedEntry>> {
  const entries = new Map<string, ScannedEntry>()
  const run = createLimiter(SCAN_CONCURRENCY, signal)

  const walk = async (dir: string, relDir: string) => {
    signal?.throwIfAborted()
    const names = await readdir(dir)
    const subdirs: Array<Promise<SettledOutcome>> = []
    const jobs: Array<Promise<SettledOutcome>> = []
    for (const name of names) {
      if (signal?.aborted) break
      const rel = relDir ? `${relDir}/${name}` : name
      if (isSkippedDependencyEntry(rel)) continue
      const full = path.join(dir, name)
      jobs.push(
        captureRejection(
          run(async () => {
            const stats = await lstat(full, { bigint: true })
            if (stats.isDirectory()) {
              entries.set(rel, { kind: "dir", mode: stats.mode })
              subdirs.push(captureRejection(walk(full, rel)))
              return
            }
            if (stats.isSymbolicLink()) {
              entries.set(rel, { kind: "link", ino: stats.ino, mtimeNs: stats.mtimeNs })
              return
            }
            if (stats.isFile()) {
              entries.set(rel, {
                kind: "file",
                ino: stats.ino,
                size: stats.size,
                atimeNs: stats.atimeNs,
                mtimeNs: stats.mtimeNs,
                mode: stats.mode,
              })
            }
          }),
        ),
      )
    }
    await awaitSettled(jobs, subdirs)
  }

  await walk(root, "")
  return entries
}

function outermostPaths(paths: Iterable<string>): string[] {
  const sorted = [...paths].sort((left, right) => left.length - right.length)
  const kept = new Set<string>()
  for (const candidate of sorted) {
    let covered = false
    for (let cut = candidate.lastIndexOf("/"); cut > 0; cut = candidate.lastIndexOf("/", cut - 1)) {
      if (kept.has(candidate.slice(0, cut))) {
        covered = true
        break
      }
    }
    if (!covered) kept.add(candidate)
  }
  return [...kept]
}

function parseRecordedFile(value: unknown): RecordedFile | undefined {
  if (!isRecord(value)) return undefined
  const { sourceSize, sourceMtimeNs, sourceMode, laneIno, laneSize, laneMtimeNs, laneMode } = value
  const allStrings =
    typeof sourceSize === "string" &&
    typeof sourceMtimeNs === "string" &&
    typeof sourceMode === "string" &&
    typeof laneIno === "string" &&
    typeof laneSize === "string" &&
    typeof laneMtimeNs === "string" &&
    typeof laneMode === "string"
  if (!allStrings) return undefined
  return {
    sourceSize: BigInt(sourceSize),
    sourceMtimeNs: BigInt(sourceMtimeNs),
    sourceMode: BigInt(sourceMode),
    laneIno: BigInt(laneIno),
    laneSize: BigInt(laneSize),
    laneMtimeNs: BigInt(laneMtimeNs),
    laneMode: BigInt(laneMode),
  }
}

function parseRecordedLink(value: unknown): RecordedLink | undefined {
  if (!isRecord(value)) return undefined
  const { sourceIno, sourceMtimeNs, laneIno, laneMtimeNs } = value
  const allStrings =
    typeof sourceIno === "string" &&
    typeof sourceMtimeNs === "string" &&
    typeof laneIno === "string" &&
    typeof laneMtimeNs === "string"
  if (!allStrings) return undefined
  return {
    sourceIno: BigInt(sourceIno),
    sourceMtimeNs: BigInt(sourceMtimeNs),
    laneIno: BigInt(laneIno),
    laneMtimeNs: BigInt(laneMtimeNs),
  }
}

async function readLaneStateFromDisk(stateFile: string): Promise<LaneState | undefined> {
  const text = await readFile(stateFile, "utf8").catch(() => undefined)
  if (!text) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return undefined
    const { version, generation, files: rawFiles, links: rawLinks } = parsed
    if (version !== STATE_VERSION || typeof generation !== "number") return undefined
    if (!isRecord(rawFiles) || !isRecord(rawLinks)) return undefined

    const files = new Map<string, RecordedFile>()
    for (const [rel, rawFile] of Object.entries(rawFiles)) {
      const item = parseRecordedFile(rawFile)
      if (!item) return undefined
      files.set(rel, item)
    }
    const links = new Map<string, RecordedLink>()
    for (const [rel, rawLink] of Object.entries(rawLinks)) {
      const item = parseRecordedLink(rawLink)
      if (!item) return undefined
      links.set(rel, item)
    }
    return {
      generation,
      files,
      links,
      healedByGeneration: new Map(),
    }
  } catch {
    return undefined
  }
}

async function writeLaneStateToDisk(stateFile: string, state: LaneState) {
  const files: Record<string, SerializedRecordedFile> = {}
  for (const [rel, item] of state.files) {
    files[rel] = {
      sourceSize: String(item.sourceSize),
      sourceMtimeNs: String(item.sourceMtimeNs),
      sourceMode: String(item.sourceMode),
      laneIno: String(item.laneIno),
      laneSize: String(item.laneSize),
      laneMtimeNs: String(item.laneMtimeNs),
      laneMode: String(item.laneMode),
    }
  }
  const links: Record<string, SerializedRecordedLink> = {}
  for (const [rel, item] of state.links) {
    links[rel] = {
      sourceIno: String(item.sourceIno),
      sourceMtimeNs: String(item.sourceMtimeNs),
      laneIno: String(item.laneIno),
      laneMtimeNs: String(item.laneMtimeNs),
    }
  }
  const payload: SerializedLaneState = {
    version: STATE_VERSION,
    generation: state.generation,
    files,
    links,
  }
  const temporary = `${stateFile}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(payload))
  await rename(temporary, stateFile).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
}

function dateFromNs(ns: bigint): Date {
  return new Date(Number(ns / 1_000_000n))
}

function isCleanRecordedFile(
  source: ScannedFileEntry,
  lane: ScannedEntry | undefined,
  recorded: RecordedFile | undefined,
): boolean {
  if (!recorded || lane?.kind !== "file") return false
  const sameSource = source.size === recorded.sourceSize && source.mtimeNs === recorded.sourceMtimeNs
  const sameLane =
    lane.ino === recorded.laneIno && lane.size === recorded.laneSize && lane.mtimeNs === recorded.laneMtimeNs
  if (!sameSource || !sameLane) return false
  if (process.platform === "win32") return true
  const sameSourceMode = (source.mode & 0o7777n) === (recorded.sourceMode & 0o7777n)
  const sameLaneMode = (lane.mode & 0o7777n) === (recorded.laneMode & 0o7777n)
  return sameSourceMode && sameLaneMode
}

function isCleanRecordedLink(
  source: ScannedLinkEntry,
  lane: ScannedEntry | undefined,
  recorded: RecordedLink | undefined,
): boolean {
  if (!recorded || lane?.kind !== "link") return false
  const sameSource = source.ino === recorded.sourceIno && source.mtimeNs === recorded.sourceMtimeNs
  const sameLane = lane.ino === recorded.laneIno && lane.mtimeNs === recorded.laneMtimeNs
  return sameSource && sameLane
}

async function copyFreshFileIntoLane(
  canonicalSource: string,
  laneTree: string,
  rel: string,
  sourceEntry: ScannedFileEntry,
): Promise<RecordedFile> {
  const fromPath = path.join(canonicalSource, rel)
  const toPath = path.join(laneTree, rel)
  await rm(toPath, { recursive: true, force: true })
  await mkdir(path.dirname(toPath), { recursive: true })
  await copyFile(fromPath, toPath, constants.COPYFILE_EXCL)
  if (process.platform !== "win32") await chmod(toPath, Number(sourceEntry.mode & 0o7777n)).catch(() => undefined)
  await lutimes(toPath, dateFromNs(sourceEntry.atimeNs), dateFromNs(sourceEntry.mtimeNs)).catch(() => undefined)
  const fresh = await lstat(toPath, { bigint: true })
  return {
    sourceSize: sourceEntry.size,
    sourceMtimeNs: sourceEntry.mtimeNs,
    sourceMode: sourceEntry.mode,
    laneIno: fresh.ino,
    laneSize: fresh.size,
    laneMtimeNs: fresh.mtimeNs,
    laneMode: fresh.mode,
  }
}

async function copyFreshLinkIntoLane(
  canonicalSource: string,
  laneTree: string,
  rel: string,
  sourceEntry: ScannedLinkEntry,
): Promise<RecordedLink> {
  const fromPath = path.join(canonicalSource, rel)
  const toPath = path.join(laneTree, rel)
  await rm(toPath, { recursive: true, force: true })
  await mkdir(path.dirname(toPath), { recursive: true })
  await copyVerbatimLink(fromPath, toPath)
  const fresh = await lstat(toPath, { bigint: true })
  return {
    sourceIno: sourceEntry.ino,
    sourceMtimeNs: sourceEntry.mtimeNs,
    laneIno: fresh.ino,
    laneMtimeNs: fresh.mtimeNs,
  }
}

async function buildInitialLane(
  canonicalRoot: string,
  canonicalSource: string,
  laneRoot: string,
  laneTree: string,
  stateFile: string,
  lockKey: string,
  signal?: AbortSignal,
): Promise<LaneState | undefined> {
  const free = await freeBytes(canonicalRoot)
  if (free !== undefined && free < criticalFreeMiB * 1024 * 1024) return undefined

  const storeRoot = dependencyStorePath(canonicalRoot)
  const stagingRoot = path.join(storeRoot, ".staging")
  await mkdir(stagingRoot, { recursive: true })
  const staged = path.join(stagingRoot, `${path.basename(laneRoot)}-${randomUUID()}`)

  await copyDependencySourceToStaging(canonicalSource, staged, signal)
  try {
    const [sourceScan, stagedScan] = await Promise.all([
      scanDependencyTree(canonicalSource, signal),
      scanDependencyTree(staged, signal),
    ])

    const stale: string[] = []
    for (const [rel, item] of stagedScan) {
      const wanted = sourceScan.get(rel)
      if (!wanted || wanted.kind !== item.kind) stale.push(rel)
    }
    for (const rel of outermostPaths(stale)) {
      await rm(path.join(staged, rel), { recursive: true, force: true })
    }

    const missingDirs: string[] = []
    for (const [rel, item] of sourceScan) {
      if (item.kind === "dir" && stagedScan.get(rel)?.kind !== "dir") missingDirs.push(rel)
    }
    missingDirs.sort((left, right) => left.length - right.length)
    for (const rel of missingDirs) await mkdir(path.join(staged, rel), { recursive: true })

    const files = new Map<string, RecordedFile>()
    const links = new Map<string, RecordedLink>()
    const run = createLimiter(SCAN_CONCURRENCY, signal)
    const jobs: Array<Promise<SettledOutcome>> = []

    for (const [rel, item] of sourceScan) {
      if (item.kind === "dir") continue
      const stagedItem = stagedScan.get(rel)
      if (item.kind === "file") {
        if (stagedItem?.kind === "file" && stagedItem.size === item.size) {
          files.set(rel, {
            sourceSize: item.size,
            sourceMtimeNs: item.mtimeNs,
            sourceMode: item.mode,
            laneIno: stagedItem.ino,
            laneSize: stagedItem.size,
            laneMtimeNs: stagedItem.mtimeNs,
            laneMode: stagedItem.mode,
          })
          continue
        }
        jobs.push(
          captureRejection(
            run(async () => {
              files.set(rel, await copyFreshFileIntoLane(canonicalSource, staged, rel, item))
            }),
          ),
        )
        continue
      }
      if (stagedItem?.kind === "link") {
        links.set(rel, {
          sourceIno: item.ino,
          sourceMtimeNs: item.mtimeNs,
          laneIno: stagedItem.ino,
          laneMtimeNs: stagedItem.mtimeNs,
        })
        continue
      }
      jobs.push(
        captureRejection(
          run(async () => {
            links.set(rel, await copyFreshLinkIntoLane(canonicalSource, staged, rel, item))
          }),
        ),
      )
    }

    await awaitSettled(jobs, [])
    signal?.throwIfAborted()

    await mkdir(laneRoot, { recursive: true })
    await rm(laneTree, { recursive: true, force: true })
    await rename(staged, laneTree)

    const initial: LaneState = {
      generation: 1,
      files,
      links,
      healedByGeneration: new Map(),
    }
    laneStates.set(lockKey, initial)
    await writeLaneStateToDisk(stateFile, initial)
    return initial
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function syncAndHealExistingLane(
  canonicalSource: string,
  laneTree: string,
  stateFile: string,
  lockKey: string,
  signal?: AbortSignal,
): Promise<LaneState> {
  const existingState = laneStates.get(lockKey) ?? (await readLaneStateFromDisk(stateFile))
  const [sourceScan, laneScan] = await Promise.all([
    scanDependencyTree(canonicalSource, signal),
    scanDependencyTree(laneTree, signal),
  ])

  const changedPaths = new Set<string>()
  let structuralChange = false

  const stalePaths: string[] = []
  for (const [rel, laneItem] of laneScan) {
    const sourceItem = sourceScan.get(rel)
    if (!sourceItem || sourceItem.kind !== laneItem.kind) {
      stalePaths.push(rel)
      changedPaths.add(rel)
    }
  }
  for (const rel of outermostPaths(stalePaths)) {
    signal?.throwIfAborted()
    await rm(path.join(laneTree, rel), { recursive: true, force: true })
    structuralChange = true
  }

  const missingDirs: string[] = []
  for (const [rel, sourceItem] of sourceScan) {
    if (sourceItem.kind === "dir" && laneScan.get(rel)?.kind !== "dir") {
      missingDirs.push(rel)
      structuralChange = true
    }
  }
  missingDirs.sort((left, right) => left.length - right.length)
  for (const rel of missingDirs) {
    signal?.throwIfAborted()
    await mkdir(path.join(laneTree, rel), { recursive: true })
  }

  const nextFiles = new Map<string, RecordedFile>()
  const nextLinks = new Map<string, RecordedLink>()
  const run = createLimiter(SCAN_CONCURRENCY, signal)
  const jobs: Array<Promise<SettledOutcome>> = []

  for (const [rel, sourceItem] of sourceScan) {
    if (sourceItem.kind === "dir") continue
    const laneItem = laneScan.get(rel)
    if (sourceItem.kind === "file") {
      const recorded = existingState?.files.get(rel)
      if (isCleanRecordedFile(sourceItem, laneItem, recorded) && recorded) {
        nextFiles.set(rel, recorded)
        continue
      }
      changedPaths.add(rel)
      jobs.push(
        captureRejection(
          run(async () => {
            nextFiles.set(rel, await copyFreshFileIntoLane(canonicalSource, laneTree, rel, sourceItem))
          }),
        ),
      )
      continue
    }
    const recorded = existingState?.links.get(rel)
    if (isCleanRecordedLink(sourceItem, laneItem, recorded) && recorded) {
      nextLinks.set(rel, recorded)
      continue
    }
    changedPaths.add(rel)
    jobs.push(
      captureRejection(
        run(async () => {
          nextLinks.set(rel, await copyFreshLinkIntoLane(canonicalSource, laneTree, rel, sourceItem))
        }),
      ),
    )
  }

  await awaitSettled(jobs, [])
  signal?.throwIfAborted()

  const needsUpdate = !existingState || changedPaths.size > 0 || structuralChange
  if (!needsUpdate) {
    laneStates.set(lockKey, existingState)
    return existingState
  }

  const nextGeneration = existingState ? existingState.generation + 1 : 1
  const history = new Map<number, ReadonlySet<string>>()
  if (existingState) {
    for (const [gen, paths] of existingState.healedByGeneration) {
      if (gen > nextGeneration - MAX_GENERATION_HISTORY) history.set(gen, paths)
    }
    if (changedPaths.size > 0) history.set(nextGeneration, changedPaths)
  }
  const updated: LaneState = {
    generation: nextGeneration,
    files: nextFiles,
    links: nextLinks,
    healedByGeneration: history,
  }
  laneStates.set(lockKey, updated)
  await writeLaneStateToDisk(stateFile, updated)
  return updated
}

export async function prepareDependencyLane(
  input: PrepareDependencyLaneInput,
): Promise<PreparedDependencyLane | undefined> {
  input.signal?.throwIfAborted()
  const resolvedCanonical = path.resolve(input.canonicalRoot)
  const normalizedRel = normalizeRelative(input.relativePath)
  if (!normalizedRel) return undefined

  const canonicalSource = path.join(resolvedCanonical, input.relativePath)
  const sourceStats = await lstat(canonicalSource).catch(() => undefined)
  if (!sourceStats?.isDirectory()) return undefined

  const storeRoot = dependencyStorePath(resolvedCanonical)
  await mkdir(storeRoot, { recursive: true })
  const storeStats = await stat(storeRoot).catch(() => undefined)
  if (!storeStats || storeStats.dev !== sourceStats.dev) return undefined
  if (!(await canHardlinkDirectory(storeRoot))) return undefined

  const lane = await resolveDependencyLane(resolvedCanonical, normalizedRel, input.targetRoot)
  const key = rootStorageKey(normalizedRel)
  const laneRoot = path.join(storeRoot, key, `lane-${lane}`)
  const laneTree = path.join(laneRoot, "tree")
  const stateFile = path.join(laneRoot, "state.json")
  const lockKey = laneLockKey(resolvedCanonical, normalizedRel, lane)

  try {
    return await withSerializedKey(laneLocks, lockKey, async () => {
      input.signal?.throwIfAborted()
      const treeStats = await lstat(laneTree).catch(() => undefined)
      const state = treeStats?.isDirectory()
        ? await syncAndHealExistingLane(canonicalSource, laneTree, stateFile, lockKey, input.signal)
        : await buildInitialLane(
            resolvedCanonical,
            canonicalSource,
            laneRoot,
            laneTree,
            stateFile,
            lockKey,
            input.signal,
          )
      if (!state) return undefined
      return { lane, laneTree, generation: state.generation }
    })
  } catch (error) {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
    if (input.signal?.aborted) throw input.signal.reason ?? error
    const code = errnoCode(error)
    if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "EBUSY") return undefined
    throw error
  }
}

export async function seedDependencyFromStore(input: SeedDependencyFromStoreInput): Promise<boolean> {
  const prepared = await prepareDependencyLane(input)
  if (!prepared) {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
    return false
  }
  const linked = await linkDependencyTree(prepared.laneTree, input.target, {
    ...(input.staging ? { staging: input.staging } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    canonicalRoot: input.canonicalRoot,
    targetRoot: input.targetRoot,
  }).finally(() => {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
  })
  if (!linked) return false
  await registerTargetDirectory(
    input.target,
    input.targetRoot,
    input.canonicalRoot,
    normalizeRelative(input.relativePath),
    prepared.lane,
    prepared.generation,
  )
  return true
}

async function refreshTargetPathFromLane(
  laneTree: string,
  targetDir: string,
  rel: string,
  canonicalRoot: string,
  targetRoot: string,
  patchedPackages: ReadonlySet<string>,
) {
  const sourcePath = path.join(laneTree, rel)
  const targetPath = path.join(targetDir, rel)
  const sourceStats = await lstat(sourcePath, { bigint: true }).catch(() => undefined)
  await rm(targetPath, { recursive: true, force: true })
  if (!sourceStats) return
  await mkdir(path.dirname(targetPath), { recursive: true })
  if (sourceStats.isDirectory()) {
    await linkDependencyTree(sourcePath, targetPath, { canonicalRoot, targetRoot })
    return
  }
  if (sourceStats.isSymbolicLink()) {
    await copyDependencyLink(sourcePath, targetPath, {
      sourceRoot: laneTree,
      finalTargetRoot: targetDir,
      canonicalRoot,
      targetRoot,
    })
    return
  }
  if (!sourceStats.isFile()) return
  const mustCopy = isMutableDependencyFile(rel) || isPatchedPackageEntry(rel, patchedPackages)
  if (mustCopy) {
    await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL)
    await lutimes(targetPath, dateFromNs(sourceStats.atimeNs), dateFromNs(sourceStats.mtimeNs)).catch(() => undefined)
    return
  }
  try {
    await link(sourcePath, targetPath)
  } catch (error) {
    if (errnoCode(error) !== "EMLINK") throw error
    await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL)
    await lutimes(targetPath, dateFromNs(sourceStats.atimeNs), dateFromNs(sourceStats.mtimeNs)).catch(() => undefined)
  }
}

/**
 * Verify a kept worktree's dependency root against its store lane and replace any files that an
 * earlier battle on the same lane mutated in place. Returns `true` when any entry in `target`
 * changed so callers refresh their sync record.
 */
export async function healKeptDependencyTarget(input: HealKeptDependencyInput): Promise<boolean> {
  const prepared = await prepareDependencyLane(input)
  if (!prepared) return false
  const resolvedCanonical = path.resolve(input.canonicalRoot)
  const normalizedRel = normalizeRelative(input.relativePath)
  const lockKey = laneLockKey(resolvedCanonical, normalizedRel, prepared.lane)
  const laneState = laneStates.get(lockKey)
  if (!laneState) return false

  const targetStats = await lstat(input.target, { bigint: true }).catch(() => undefined)
  if (!targetStats?.isDirectory()) return false
  const previous = targetDirectoryStates.get(inodeIdentityKey(targetStats))

  if (previous && previous.lane === prepared.lane && previous.generation === prepared.generation) {
    return false
  }

  const patched =
    path.posix.basename(normalizedRel) === "node_modules"
      ? await patchedPackageNames(resolvedCanonical)
      : new Set<string>()
  const incrementalPaths = new Set<string>()
  const withinHistory =
    previous !== undefined &&
    previous.lane === prepared.lane &&
    previous.generation < prepared.generation &&
    prepared.generation - previous.generation <= MAX_GENERATION_HISTORY
  let canHealIncrementally = withinHistory

  if (canHealIncrementally && previous) {
    for (let gen = previous.generation + 1; gen <= prepared.generation; gen++) {
      const healed = laneState.healedByGeneration.get(gen)
      if (!healed) {
        canHealIncrementally = false
        break
      }
      for (const rel of healed) incrementalPaths.add(rel)
    }
  }

  let changed = false
  if (canHealIncrementally) {
    for (const rel of outermostPaths(incrementalPaths)) {
      input.signal?.throwIfAborted()
      await refreshTargetPathFromLane(
        prepared.laneTree,
        input.target,
        rel,
        resolvedCanonical,
        input.targetRoot,
        patched,
      )
      changed = true
    }
  } else {
    const run = createLimiter(SCAN_CONCURRENCY, input.signal)
    const jobs: Array<Promise<SettledOutcome>> = []
    for (const [rel, record] of laneState.files) {
      if (isMutableDependencyFile(rel) || isPatchedPackageEntry(rel, patched)) continue
      jobs.push(
        captureRejection(
          run(async () => {
            const current = await lstat(path.join(input.target, rel), { bigint: true }).catch(() => undefined)
            if (current?.isFile() && current.ino === record.laneIno) return
            await refreshTargetPathFromLane(
              prepared.laneTree,
              input.target,
              rel,
              resolvedCanonical,
              input.targetRoot,
              patched,
            )
            changed = true
          }),
        ),
      )
    }
    await awaitSettled(jobs, [])
  }

  await registerTargetDirectory(
    input.target,
    input.targetRoot,
    resolvedCanonical,
    normalizedRel,
    prepared.lane,
    prepared.generation,
  )
  return changed
}

export async function recordPatchedDependencyTarget(
  targetDir: string,
  targetRoot: string,
  canonicalRoot: string,
  relativePath: string,
  lane: DependencyLane,
  generation: number,
) {
  await registerTargetDirectory(targetDir, targetRoot, canonicalRoot, normalizeRelative(relativePath), lane, generation)
}
