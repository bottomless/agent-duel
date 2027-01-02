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
  unlink,
  writeFile,
} from "fs/promises"
import os from "os"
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
import { discardTree, removeTree } from "@/util/discard-tree"
import { renameRetrying } from "@/util/rename-retry"
import { localStatePath } from "@/worktree/layout"
import { criticalFreeMiB, freeBytes } from "./disk-space"

/**
 * Isolated two-lane dependency store under `<checkout>/.agent-duel/dependency-store/`.
 *
 * Hardlinking contestant worktrees directly to the user's `node_modules` or `.venv` lets in-place
 * lifecycle scripts (`electron-rebuild`, `npm rebuild`, `patch-package`, shell `>>`) overwrite the
 * user's files and the opponent side's files. Keeping two Arena-owned store lanes (`lane-0` for
 * side A and `lane-1` for side B) breaks every inode link to the user's checkout and separates the
 * two sides of every battle, while capping disk use across all warm pairs and spares at two copies
 * instead of one per worktree.
 */
export const DEPENDENCY_STORE_DIRNAME = "dependency-store"

export type DependencyLane = 0 | 1

export interface SourceRootStamp {
  readonly device?: number
  readonly inode?: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly mode: number
}

export interface PrepareDependencyLaneInput {
  readonly canonicalRoot: string
  readonly relativePath: string
  readonly targetRoot: string
  readonly forcedLane?: DependencyLane
  readonly canonicalKnownClean?: boolean
  readonly sourceStamp?: SourceRootStamp
  /** Nobody waits for this tree: a spare, or the next turn's pair. It gives way to a send. */
  readonly background?: boolean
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
  readonly staging?: string
  readonly trash?: string
  readonly targetVerifiedByScan?: boolean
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
  readonly dirs: readonly string[]
  readonly leafDirs: readonly string[]
  readonly files: Record<string, SerializedRecordedFile>
  readonly links: Record<string, SerializedRecordedLink>
}

interface LaneState {
  readonly generation: number
  readonly sourceStamp?: SourceRootStamp
  readonly dirs: readonly string[]
  readonly leafDirs: readonly string[]
  readonly dirModes: ReadonlyMap<string, number>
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

interface ScannedTree {
  readonly entries: Map<string, ScannedEntry>
  readonly dirs: readonly string[]
  readonly leafDirs: readonly string[]
  readonly dirModes: Map<string, number>
}

interface LinkFileSpec {
  readonly rel: string
  readonly copy: boolean
  readonly mode: number
  readonly mtimeMs: number
}

interface WorkerScanPayload {
  readonly ok: boolean
  readonly error?: string
  readonly dirs?: ReadonlyArray<readonly [string, bigint, bigint, bigint, bigint, bigint]>
  readonly files?: ReadonlyArray<readonly [string, bigint, bigint, bigint, bigint, bigint]>
  readonly links?: ReadonlyArray<readonly [string, bigint, bigint, bigint, bigint, bigint]>
}

interface WorkerVerifyPayload {
  readonly ok: boolean
  readonly error?: string
  readonly dirty?: readonly string[]
}

interface WorkerBasicPayload {
  readonly ok: boolean
  readonly error?: string
  readonly missing?: readonly string[]
}

/** Where one dependency root's lane lives, and the key its work is serialized under. */
interface LanePlace {
  readonly canonicalRoot: string
  readonly canonicalSource: string
  readonly normalizedRel: string
  readonly storeRoot: string
  readonly lane: DependencyLane
  readonly laneRoot: string
  readonly laneTree: string
  readonly stateFile: string
  readonly lockKey: string
}

/** A lane being linked back from the worktree that was handed the lane's only fresh copy. */
interface LinkBack {
  readonly canonicalRoot: string
  readonly treeKey: string
  readonly state: LaneState
  readonly stop: AbortController
  readonly done: Promise<void>
  /** Where the handed tree is now; the worktree around it can be renamed. */
  source: string
  holds: number
  linking: number
}

type SettledOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: unknown }

const WORKER_COUNT = Math.min(12, Math.max(4, os.availableParallelism()))
const IO_CONCURRENCY = 32
const STATE_VERSION = 2
const MAX_GENERATION_HISTORY = 64
/** Files linked between two looks at whether a send needs the disk; about a third of a second. */
const BACKGROUND_BATCH = 128
/** A send that takes longer than this to prepare is stuck, and background work stops waiting for it. */
const FOREGROUND_HOLD_MAX_MS = 60_000

const laneStates = new Map<string, LaneState>()
const laneLocks = new Map<string, Promise<void>>()
const parentLaneLocks = new Map<string, Promise<void>>()
const pairLaneLocks = new Map<string, Promise<void>>()
const sharedSourceScans = new Map<string, Promise<ScannedTree>>()
const targetDirectoryStates = new Map<string, TargetDirectoryState>()
const assignedSlotLanes = new Map<string, DependencyLane>()
const activeSlotSeeds = new Map<string, DependencyLane>()
const linkBacks = new Map<string, LinkBack>()
const foregroundHolds = new Set<{ readonly since: number }>()
const foregroundLaneWaits = new Map<string, number>()
const sweptStores = new Set<string>()
let treesInProgress = 0
const externalParentRoundRobin = new Map<string, DependencyLane>()

const STORE_WORKER_SCRIPT = String.raw`
  import { chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
  import { join } from "node:path";

  const IGNORED_CODES = new Set(["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EBUSY"]);

  function walkSlice(root, startEntries, skippedRoots, stop) {
    const dirs = [];
    const files = [];
    const links = [];

    const visitDir = (absDir, relDir) => {
      if (Atomics.load(stop, 0) !== 0) return false;
      let dirStats;
      try {
        dirStats = lstatSync(absDir, { bigint: true });
      } catch (err) {
        if (err && IGNORED_CODES.has(err.code)) return false;
        throw err;
      }
      if (!dirStats.isDirectory()) return false;
      let children;
      try {
        children = readdirSync(absDir, { withFileTypes: true });
      } catch (err) {
        if (err && IGNORED_CODES.has(err.code)) return false;
        throw err;
      }
      let hasChildDir = false;
      for (let i = 0; i < children.length; i++) {
        if ((i & 31) === 0 && Atomics.load(stop, 0) !== 0) return false;
        const child = children[i];
        const rel = relDir ? relDir + "/" + child.name : child.name;
        if (!relDir && skippedRoots.has(child.name)) continue;
        const full = join(absDir, child.name);
        let st;
        try {
          st = lstatSync(full, { bigint: true });
        } catch (err) {
          if (err && IGNORED_CODES.has(err.code)) continue;
          throw err;
        }
        if (st.isSymbolicLink()) {
          links.push([rel, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode]);
        } else if (st.isDirectory()) {
          if (visitDir(full, rel)) hasChildDir = true;
        } else if (st.isFile()) {
          files.push([rel, st.ino, st.size, st.atimeNs, st.mtimeNs, st.mode]);
        }
      }
      if (relDir) dirs.push([relDir, dirStats.ino, dirStats.size, dirStats.mtimeNs, dirStats.ctimeNs, dirStats.mode]);
      return true;
    };

    for (let i = 0; i < startEntries.length; i++) {
      if (Atomics.load(stop, 0) !== 0) break;
      const rel = startEntries[i];
      const full = join(root, rel);
      let st;
      try {
        st = lstatSync(full, { bigint: true });
      } catch (err) {
        if (err && IGNORED_CODES.has(err.code)) continue;
        throw err;
      }
      if (st.isSymbolicLink()) {
        links.push([rel, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode]);
      } else if (st.isDirectory()) {
        visitDir(full, rel);
      } else if (st.isFile()) {
        files.push([rel, st.ino, st.size, st.atimeNs, st.mtimeNs, st.mode]);
      }
    }
    return { dirs, files, links };
  }

  self.onmessage = (event) => {
    const msg = event.data;
    const stop = msg.stop;
    try {
      if (msg.op === "scan") {
        const skipped = new Set(msg.skipped);
        const result = walkSlice(msg.root, msg.entries, skipped, stop);
        self.postMessage({ ok: true, ...result });
        return;
      }
      if (msg.op === "verify") {
        const dirty = [];
        const items = msg.items;
        const root = msg.root;
        const checkMode = msg.checkMode;
        for (let i = 0; i < items.length; i++) {
          if ((i & 63) === 0 && Atomics.load(stop, 0) !== 0) break;
          const [rel, ino, size, mtimeNs, mode] = items[i];
          try {
            const st = lstatSync(join(root, rel), { bigint: true });
            if (!st.isFile() || st.ino !== ino || st.size !== size || st.mtimeNs !== mtimeNs) {
              dirty.push(rel);
            } else if (checkMode && (st.mode & 0o7777n) !== (mode & 0o7777n)) {
              dirty.push(rel);
            }
          } catch {
            dirty.push(rel);
          }
        }
        self.postMessage({ ok: true, dirty });
        return;
      }
      if (msg.op === "mkdirs") {
        const dst = msg.dst;
        const dirs = msg.dirs;
        for (let i = 0; i < dirs.length; i++) {
          if ((i & 31) === 0 && Atomics.load(stop, 0) !== 0) break;
          mkdirSync(join(dst, dirs[i]), { recursive: true });
        }
        self.postMessage({ ok: true });
        return;
      }
      if (msg.op === "linkFiles") {
        const src = msg.src;
        const dst = msg.dst;
        const rels = msg.rels;
        const missing = [];
        for (let i = 0; i < rels.length; i++) {
          if ((i & 31) === 0 && Atomics.load(stop, 0) !== 0) break;
          const rel = rels[i];
          const from = join(src, rel);
          const to = join(dst, rel);
          try {
            linkSync(from, to);
          } catch (err) {
            if (msg.skipFailed) {
              missing.push(rel);
              continue;
            }
            if (err && err.code === "EMLINK") {
              copyFileSync(from, to, constants.COPYFILE_EXCL);
              continue;
            }
            throw err;
          }
        }
        self.postMessage({ ok: true, missing });
        return;
      }
      if (msg.op === "chmodDirs") {
        const dst = msg.dst;
        const items = msg.items;
        for (let i = 0; i < items.length; i++) {
          if ((i & 63) === 0 && Atomics.load(stop, 0) !== 0) break;
          const [rel, mode] = items[i];
          try {
            chmodSync(join(dst, rel), mode);
          } catch {}
        }
        self.postMessage({ ok: true });
        return;
      }
      self.postMessage({ ok: false, error: "unknown op" });
    } catch (err) {
      self.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
`

interface WorkerSlot {
  worker: Worker
  busy: boolean
}

let workerScriptUrl: string | undefined
const workerPool: WorkerSlot[] = []
const workerWaiters: Array<(slot: WorkerSlot) => void> = []

function createWorkerSlot(): WorkerSlot {
  if (!workerScriptUrl) {
    workerScriptUrl = URL.createObjectURL(new Blob([STORE_WORKER_SCRIPT], { type: "text/javascript" }))
  }
  const worker: Worker & { unref?: () => void } = new Worker(workerScriptUrl)
  worker.unref?.()
  return { worker, busy: false }
}

async function acquireWorkerSlot(): Promise<WorkerSlot> {
  for (const slot of workerPool) {
    if (!slot.busy) {
      slot.busy = true
      return slot
    }
  }
  if (workerPool.length < WORKER_COUNT) {
    const slot = createWorkerSlot()
    slot.busy = true
    workerPool.push(slot)
    return slot
  }
  return await new Promise<WorkerSlot>((resolve) => {
    workerWaiters.push(resolve)
  })
}

function releaseWorkerSlot(slot: WorkerSlot, failed = false) {
  if (failed) {
    slot.worker.terminate()
    const replacement = createWorkerSlot()
    slot.worker = replacement.worker
  }
  const next = workerWaiters.shift()
  if (next) {
    next(slot)
    return
  }
  slot.busy = false
}

async function runOnWorker<Result>(message: Record<string, unknown>, stop: Int32Array): Promise<Result> {
  const slot = await acquireWorkerSlot()
  let failed = false
  try {
    return await new Promise<Result>((resolve, reject) => {
      slot.worker.onmessage = (event) => resolve(event.data)
      slot.worker.onerror = (err) => {
        failed = true
        reject(err)
      }
      slot.worker.postMessage({ ...message, stop })
    })
  } finally {
    releaseWorkerSlot(slot, failed)
  }
}

function makeAbortBuffer(signal?: AbortSignal): {
  readonly stop: Int32Array
  readonly detach: () => void
} {
  const stop = new Int32Array(new SharedArrayBuffer(4))
  const onAbort = () => Atomics.store(stop, 0, 1)
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return {
    stop,
    detach: () => signal?.removeEventListener("abort", onAbort),
  }
}

function splitChunks<Item>(items: readonly Item[], parts: number): Array<readonly Item[]> {
  if (items.length === 0) return []
  const count = Math.min(parts, items.length)
  const chunks: Array<readonly Item[]> = []
  for (let index = 0; index < count; index++) {
    const start = Math.floor((index * items.length) / count)
    const end = Math.floor(((index + 1) * items.length) / count)
    if (end > start) chunks.push(items.slice(start, end))
  }
  return chunks
}

/** Run `work` over `items` with one call in flight per worker, and stop handing out at the first failure. */
async function overWorkers<Item>(items: readonly Item[], work: (item: Item) => Promise<void>) {
  let next = 0
  let failure: { readonly reason: unknown } | undefined
  const drain = async () => {
    while (!failure && next < items.length) {
      await work(items[next++]!).catch((reason: unknown) => {
        failure ??= { reason }
      })
    }
  }
  await Promise.all(Array.from({ length: Math.min(WORKER_COUNT, items.length) }, drain))
  if (failure) throw failure.reason
}

async function makeDirsOnWorkers(destination: string, dirs: readonly string[], stop: Int32Array) {
  await overWorkers(splitChunks(dirs, WORKER_COUNT), async (slice) => {
    const made = await runOnWorker<WorkerBasicPayload>({ op: "mkdirs", dst: destination, dirs: slice }, stop)
    if (!made.ok) throw new Error(made.error ?? "dependency mkdir worker failed")
  })
}

/**
 * Background trees stand aside from here until the returned function is called. A disk serves one
 * queue, so a spare built while a send prepares its sides takes that much longer off the send.
 */
export function holdBackgroundTrees(): () => void {
  const hold = { since: performance.now() }
  foregroundHolds.add(hold)
  return () => void foregroundHolds.delete(hold)
}

function foregroundHeld() {
  const oldest = performance.now() - FOREGROUND_HOLD_MAX_MS
  for (const hold of foregroundHolds) if (hold.since > oldest) return true
  return false
}

const nextLook = () => new Promise<void>((resolve) => setTimeout(resolve, 25))

/** Wait for the sends being prepared, unless one of them waits for the lane this work holds. */
async function giveWayToForeground(signal?: AbortSignal, heldLane?: string) {
  while (foregroundHeld() && !signal?.aborted) {
    if (heldLane !== undefined && foregroundLaneWaits.has(heldLane)) return
    await nextLook()
  }
}

async function countTree<T>(work: () => Promise<T>): Promise<T> {
  treesInProgress++
  try {
    return await work()
  } finally {
    treesInProgress--
  }
}

export function dependencyStorePath(canonicalRoot: string): string {
  return path.join(localStatePath(path.resolve(canonicalRoot)), DEPENDENCY_STORE_DIRNAME)
}

export async function evictDependencyStore(canonicalRoot: string): Promise<void> {
  const resolved = path.resolve(canonicalRoot)
  await endLinkBacks((back) => back.canonicalRoot === resolved)
  const prefix = `${resolved}\0`
  for (const key of [...laneStates.keys()]) {
    if (key.startsWith(prefix)) laneStates.delete(key)
  }
  for (const [inodeKey, state] of [...targetDirectoryStates.entries()]) {
    if (state.canonicalRoot === resolved) targetDirectoryStates.delete(inodeKey)
  }
  const storeRoot = dependencyStorePath(resolved)
  const existsOnDisk = await lstat(storeRoot).then(
    () => true,
    () => false,
  )
  if (!existsOnDisk) return
  const grave = await discardTree(storeRoot).catch(() => undefined)
  await removeTree(grave ?? storeRoot).catch(() => undefined)
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sameSourceStamp(left: SourceRootStamp | undefined, right: SourceRootStamp | undefined): boolean {
  if (!left || !right) return false
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.mode === right.mode
  )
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

const OPPONENT_NAMES: Record<string, string> = { a: "b", b: "a", "0": "1", "1": "0", left: "right", right: "left" }

/** Where the other side of `targetRoot`'s pair stands: `generation-2-a` for `generation-2-b`. */
function opponentSlotPath(targetRoot: string): string | undefined {
  const match = /^(.*[-_])?(a|b|0|1|left|right)$/i.exec(path.basename(targetRoot))
  const opponent = match && OPPONENT_NAMES[match[2]!.toLowerCase()]
  return opponent ? path.join(path.dirname(targetRoot), `${match[1] ?? ""}${opponent}`) : undefined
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

export async function detectExistingTargetLane(
  canonicalRoot: string,
  relativePath: string,
  targetDir: string,
): Promise<DependencyLane | undefined> {
  const resolvedCanonical = path.resolve(canonicalRoot)
  const normalizedRel = normalizeRelative(relativePath)
  const targetStats = await lstat(targetDir, { bigint: true }).catch(() => undefined)
  if (!targetStats?.isDirectory()) return undefined
  const remembered = targetDirectoryStates.get(inodeIdentityKey(targetStats))
  if (remembered) return remembered.lane

  const patched =
    path.posix.basename(normalizedRel) === "node_modules"
      ? await patchedPackageNames(resolvedCanonical)
      : new Set<string>()
  const storeRoot = dependencyStorePath(resolvedCanonical)
  const key = rootStorageKey(normalizedRel)
  const candidates: readonly DependencyLane[] = [0, 1]
  for (const lane of candidates) {
    const laneTree = path.join(storeRoot, key, `lane-${lane}`, "tree")
    const state = laneStates.get(laneLockKey(resolvedCanonical, normalizedRel, lane))
    const probe = await firstProbeFileInLane(laneTree, state, patched)
    if (!probe) continue
    const existing = await lstat(path.join(targetDir, probe.relativePath), { bigint: true }).catch(() => undefined)
    if (existing?.isFile() && existing.ino === probe.ino) return lane
  }
  return undefined
}

/**
 * Determine which store lane (`0` or `1`) `targetRoot` must hold.
 *
 * A named side (`*-a`, `*-b`) keeps the lane an earlier seed put in the directory before a slot
 * rename (`spare-*` -> `generation-2-b`): spares are handed out without regard to their lane, and
 * moving a side to the lane its name suggests links every package again after the prompt is sent.
 * Only a side whose opponent already took that lane moves. The two sides of a pair decide one after
 * the other, and the second reads what the first decided, so they never end up sharing a lane. With
 * nothing to keep, `*-a` takes `0` and `*-b` takes `1`.
 */
export async function resolveDependencyLane(
  canonicalRoot: string,
  relativePath: string,
  targetRoot: string,
): Promise<DependencyLane> {
  const resolvedCanonical = path.resolve(canonicalRoot)
  const resolvedTarget = path.resolve(targetRoot)
  const normalizedRel = normalizeRelative(relativePath)

  const explicit = explicitLaneFromSlotName(resolvedTarget)
  if (explicit !== undefined) {
    const opponent = opponentSlotPath(resolvedTarget)
    const pairKey = [resolvedTarget, opponent ?? resolvedTarget].sort()[0]!
    return await withSerializedKey(pairLaneLocks, pairKey, async () => {
      const heldBy = (slotRoot: string) =>
        detectExistingTargetLane(resolvedCanonical, normalizedRel, path.join(slotRoot, relativePath))
      const otherThan = (lane: DependencyLane | undefined): DependencyLane | undefined =>
        lane === undefined ? undefined : lane === 0 ? 1 : 0
      // Decisions come before what is on disk: an opponent about to move still holds the lane it is
      // leaving, and a side with several dependency roots takes one lane for all of them.
      const lane =
        otherThan(opponent ? assignedSlotLanes.get(opponent) : undefined) ??
        assignedSlotLanes.get(resolvedTarget) ??
        otherThan(opponent ? await heldBy(opponent) : undefined) ??
        (await heldBy(resolvedTarget)) ??
        explicit
      assignedSlotLanes.set(resolvedTarget, lane)
      return lane
    })
  }

  const targetDir = path.join(resolvedTarget, relativePath)
  const detected = await detectExistingTargetLane(resolvedCanonical, normalizedRel, targetDir)
  if (detected !== undefined) {
    assignedSlotLanes.set(resolvedTarget, detected)
    return detected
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
        (await detectExistingTargetLane(resolvedCanonical, normalizedRel, path.join(siblingRoot, relativePath))) ??
        explicitLaneFromSlotName(siblingRoot)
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

export async function targetHoldsExpectedLane(
  canonicalRoot: string,
  relativePath: string,
  targetRoot: string,
): Promise<boolean> {
  const expected = await resolveDependencyLane(canonicalRoot, relativePath, targetRoot)
  const actual = await detectExistingTargetLane(canonicalRoot, relativePath, path.join(targetRoot, relativePath))
  return actual === undefined || actual === expected
}

async function registerTargetDirectory(
  targetDir: string,
  targetRoot: string,
  canonicalRoot: string,
  normalizedRel: string,
  lane: DependencyLane,
  generation: number,
) {
  const resolvedTargetRoot = path.resolve(targetRoot)
  activeSlotSeeds.delete(resolvedTargetRoot)
  assignedSlotLanes.set(resolvedTargetRoot, lane)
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

/**
 * Unlink a path in a lane, parking it in the store's `.trash` via `rename` when Windows refuses
 * `DeleteFileW` on a hardlink to a binary another slot still has running (`esbuild.exe --service`).
 */
async function unlinkOrParkLanePath(targetPath: string, storeTrashDir: string) {
  try {
    await rm(targetPath, { recursive: true, force: true })
    return
  } catch (error) {
    const code = errnoCode(error)
    const heldOnWindows = process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
    if (!heldOnWindows) throw error
  }
  await mkdir(storeTrashDir, { recursive: true })
  const parked = path.join(storeTrashDir, `held-${randomUUID()}`)
  await rename(targetPath, parked)
  void rm(parked, { recursive: true, force: true }).catch(() => undefined)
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

  const run = createLimiter(IO_CONCURRENCY, signal)
  const rootStats = await lstat(source)
  const walk = async (fromDir: string, toDir: string, relDir: string, dirStats: Awaited<ReturnType<typeof lstat>>) => {
    signal?.throwIfAborted()
    await mkdir(toDir, { recursive: true })
    const entries = await readdir(fromDir).catch((err: unknown) => {
      if (errnoCode(err) === "ENOENT") return [] as string[]
      throw err
    })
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
            const entryStats = await lstat(fromPath).catch((err: unknown) => {
              if (errnoCode(err) === "ENOENT") return undefined
              throw err
            })
            if (!entryStats) return
            if (entryStats.isDirectory()) {
              subdirs.push(captureRejection(walk(fromPath, toPath, rel, entryStats)))
              return
            }
            if (entryStats.isSymbolicLink()) {
              await copyVerbatimLink(fromPath, toPath).catch((err: unknown) => {
                if (errnoCode(err) === "ENOENT") return
                throw err
              })
              return
            }
            if (!entryStats.isFile()) return
            const copied = await copyFile(fromPath, toPath, constants.COPYFILE_EXCL).then(
              () => true,
              (err: unknown) => {
                if (errnoCode(err) === "ENOENT") return false
                throw err
              },
            )
            if (!copied) return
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

interface RawDirStat {
  readonly rel: string
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly mode: bigint
}

async function listPartitionRoots(root: string): Promise<{
  readonly startEntries: readonly string[]
  readonly scopeDirs: readonly RawDirStat[]
}> {
  const top = await readdir(root, { withFileTypes: true })
  const startEntries: string[] = []
  const scopeDirs: RawDirStat[] = []

  for (const entry of top) {
    if (DEPENDENCY_CACHE_ROOTS.has(entry.name)) continue
    if (entry.isDirectory() && (entry.name.startsWith("@") || entry.name === ".pnpm")) {
      const subPath = path.join(root, entry.name)
      const subStats = await lstat(subPath, { bigint: true }).catch(() => undefined)
      const children = await readdir(subPath).catch(() => [] as string[])
      if (!subStats?.isDirectory() || children.length === 0) {
        startEntries.push(entry.name)
        continue
      }
      scopeDirs.push({
        rel: entry.name,
        ino: subStats.ino,
        size: subStats.size,
        mtimeNs: subStats.mtimeNs,
        ctimeNs: subStats.ctimeNs,
        mode: subStats.mode,
      })
      for (const child of children) {
        startEntries.push(`${entry.name}/${child}`)
      }
      continue
    }
    startEntries.push(entry.name)
  }

  return { startEntries, scopeDirs }
}

export async function fastLinkedTreeDigest(root: string): Promise<string> {
  const { startEntries, scopeDirs } = await listPartitionRoots(root)
  const lines: string[] = []
  for (const d of scopeDirs) {
    lines.push([d.rel, d.mode, d.size, d.mtimeNs, d.ctimeNs, d.ino].join("\0"))
  }
  const chunks = splitChunks(startEntries, WORKER_COUNT)
  if (chunks.length > 0) {
    const { stop, detach } = makeAbortBuffer()
    try {
      const skipped = [...DEPENDENCY_CACHE_ROOTS]
      const results = await Promise.all(
        chunks.map((slice) => runOnWorker<WorkerScanPayload>({ op: "scan", root, entries: slice, skipped }, stop)),
      )
      for (const part of results) {
        if (!part.ok) throw new Error(part.error ?? "dependency digest worker failed")
        for (const [rel, ino, size, mtimeNs, ctimeNs, mode] of part.dirs ?? []) {
          lines.push([rel, mode, size, mtimeNs, ctimeNs, ino].join("\0"))
        }
        for (const [rel, ino, size, , mtimeNs, mode] of part.files ?? []) {
          lines.push([rel, mode, size, mtimeNs, "", ino].join("\0"))
        }
        for (const [rel, ino, size, mtimeNs, ctimeNs, mode] of part.links ?? []) {
          lines.push([rel, mode, size, mtimeNs, ctimeNs, ino].join("\0"))
        }
      }
    } finally {
      detach()
    }
  }
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex")
}

async function scanDependencyTreeParallel(root: string, signal?: AbortSignal): Promise<ScannedTree> {
  signal?.throwIfAborted()
  const { startEntries, scopeDirs } = await listPartitionRoots(root)
  const entries = new Map<string, ScannedEntry>()
  const dirModes = new Map<string, number>()

  for (const scope of scopeDirs) {
    entries.set(scope.rel, { kind: "dir", mode: scope.mode })
    dirModes.set(scope.rel, Number(scope.mode & 0o7777n))
  }

  const chunks = splitChunks(startEntries, WORKER_COUNT)
  if (chunks.length > 0) {
    const { stop, detach } = makeAbortBuffer(signal)
    try {
      const skipped = [...DEPENDENCY_CACHE_ROOTS]
      const results = await Promise.all(
        chunks.map((slice) => runOnWorker<WorkerScanPayload>({ op: "scan", root, entries: slice, skipped }, stop)),
      )
      signal?.throwIfAborted()
      for (const part of results) {
        if (!part.ok) throw new Error(part.error ?? "dependency scan worker failed")
        for (const [rel, , , , , mode] of part.dirs ?? []) {
          entries.set(rel, { kind: "dir", mode })
          dirModes.set(rel, Number(mode & 0o7777n))
        }
        for (const [rel, ino, size, atimeNs, mtimeNs, mode] of part.files ?? []) {
          entries.set(rel, { kind: "file", ino, size, atimeNs, mtimeNs, mode })
        }
        for (const [rel, ino, , mtimeNs] of part.links ?? []) {
          entries.set(rel, { kind: "link", ino, mtimeNs })
        }
      }
    } finally {
      detach()
    }
  }

  const dirs = [...dirModes.keys()].sort((left, right) => left.length - right.length)
  return {
    entries,
    dirs,
    leafDirs: computeLeafDirs(dirs),
    dirModes,
  }
}

function sharedScanSource(canonicalSource: string, signal?: AbortSignal): Promise<ScannedTree> {
  if (signal) return scanDependencyTreeParallel(canonicalSource, signal)
  const key = path.resolve(canonicalSource)
  const existing = sharedSourceScans.get(key)
  if (existing) return existing
  const running = scanDependencyTreeParallel(canonicalSource).finally(() => {
    sharedSourceScans.delete(key)
  })
  sharedSourceScans.set(key, running)
  return running
}

async function verifyLaneFilesParallel(
  laneTree: string,
  state: LaneState,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  signal?.throwIfAborted()
  const items: Array<readonly [string, bigint, bigint, bigint, bigint]> = []
  for (const [rel, record] of state.files) {
    items.push([rel, record.laneIno, record.laneSize, record.laneMtimeNs, record.laneMode])
  }
  const chunks = splitChunks(items, WORKER_COUNT)
  if (chunks.length === 0) return []
  const { stop, detach } = makeAbortBuffer(signal)
  try {
    const checkMode = process.platform !== "win32"
    const results = await Promise.all(
      chunks.map((slice) =>
        runOnWorker<WorkerVerifyPayload>({ op: "verify", root: laneTree, items: slice, checkMode }, stop),
      ),
    )
    signal?.throwIfAborted()
    const dirty: string[] = []
    for (const part of results) {
      if (!part.ok) throw new Error(part.error ?? "dependency verify worker failed")
      if (part.dirty) dirty.push(...part.dirty)
    }
    return dirty
  } finally {
    detach()
  }
}

const dirsToCreate = (state: LaneState) => (state.leafDirs.length > 0 ? state.leafDirs : state.dirs)

async function linkLaneFromState(input: {
  readonly laneTree: string
  readonly target: string
  readonly state: LaneState
  readonly canonicalRoot: string
  readonly targetRoot: string
  readonly staging?: string
  readonly background?: boolean
  readonly signal?: AbortSignal
}): Promise<boolean> {
  input.signal?.throwIfAborted()
  const targetParent = path.dirname(input.target)
  await mkdir(targetParent, { recursive: true })
  const parentStats = await stat(targetParent).catch(() => undefined)
  if (!parentStats) return false

  const isNodeModules = path.basename(input.target) === "node_modules"
  const patched = isNodeModules ? await patchedPackageNames(input.canonicalRoot) : new Set<string>()
  const isPosix = process.platform !== "win32"

  const buildAt = async (destination: string) => {
    input.signal?.throwIfAborted()
    await mkdir(destination, { recursive: true })
    const { stop, detach } = makeAbortBuffer(input.signal)
    try {
      if (input.background) await giveWayToForeground(input.signal)
      await makeDirsOnWorkers(destination, dirsToCreate(input.state), stop)
      input.signal?.throwIfAborted()

      const linkRels: string[] = []
      const copySpecs: LinkFileSpec[] = []
      for (const [rel, record] of input.state.files) {
        const copy = isMutableDependencyFile(rel) || isPatchedPackageEntry(rel, patched)
        if (copy) {
          copySpecs.push({
            rel,
            copy: true,
            mode: Number(record.laneMode & 0o7777n),
            mtimeMs: Number(record.laneMtimeNs / 1_000_000n),
          })
        } else {
          linkRels.push(rel)
        }
      }
      const parts = input.background ? Math.ceil(linkRels.length / BACKGROUND_BATCH) : WORKER_COUNT
      await overWorkers(splitChunks(linkRels, parts), async (slice) => {
        if (input.background) await giveWayToForeground(input.signal)
        input.signal?.throwIfAborted()
        const made = await runOnWorker<WorkerBasicPayload>(
          { op: "linkFiles", src: input.laneTree, dst: destination, rels: slice },
          stop,
        )
        if (!made.ok) throw new Error(made.error ?? "dependency link worker failed")
      })
      input.signal?.throwIfAborted()
      if (copySpecs.length > 0) {
        const run = createLimiter(IO_CONCURRENCY, input.signal)
        const copyJobs = copySpecs.map((spec) =>
          captureRejection(
            run(async () => {
              const from = path.join(input.laneTree, spec.rel)
              const to = path.join(destination, spec.rel)
              await copyFile(from, to, constants.COPYFILE_EXCL)
              if (isPosix) await chmod(to, spec.mode).catch(() => undefined)
              const stamp = new Date(spec.mtimeMs)
              await lutimes(to, stamp, stamp).catch(() => undefined)
            }),
          ),
        )
        await awaitSettled(copyJobs, [])
        input.signal?.throwIfAborted()
      }

      if (input.state.links.size > 0) {
        const run = createLimiter(IO_CONCURRENCY, input.signal)
        const linkJobs: Array<Promise<SettledOutcome>> = []
        for (const rel of input.state.links.keys()) {
          const fromLink = path.join(input.laneTree, rel)
          const toLink = path.join(destination, rel)
          linkJobs.push(
            captureRejection(
              run(async () => {
                await mkdir(path.dirname(toLink), { recursive: true })
                await copyDependencyLink(fromLink, toLink, {
                  sourceRoot: input.laneTree,
                  finalTargetRoot: input.target,
                  canonicalRoot: input.canonicalRoot,
                  targetRoot: input.targetRoot,
                })
              }),
            ),
          )
        }
        await awaitSettled(linkJobs, [])
        input.signal?.throwIfAborted()
      }

      if (isPosix && input.state.dirModes.size > 0) {
        const modeEntries: Array<readonly [string, number]> = []
        for (const [rel, mode] of input.state.dirModes) {
          if (mode !== 0o755 && mode !== 0o775) modeEntries.push([rel, mode])
        }
        const modeChunks = splitChunks(modeEntries, WORKER_COUNT)
        if (modeChunks.length > 0) {
          await Promise.all(
            modeChunks.map((slice) =>
              runOnWorker<WorkerBasicPayload>({ op: "chmodDirs", dst: destination, items: slice }, stop),
            ),
          )
        }
      }
    } finally {
      detach()
    }
  }

  if (input.staging) {
    await mkdir(input.staging, { recursive: true })
    const stagingStats = await stat(input.staging).catch(() => undefined)
    if (stagingStats?.dev === parentStats.dev) {
      const staged = path.join(input.staging, `${path.basename(input.target)}-${randomUUID()}`)
      try {
        await buildAt(staged)
        input.signal?.throwIfAborted()
      } catch (reason) {
        void rm(staged, { recursive: true, force: true }).catch(() => undefined)
        if (input.signal?.aborted) throw input.signal.reason ?? reason
        return false
      }
      const moved = await rename(staged, input.target).then(
        () => true,
        () => false,
      )
      if (moved) return true
      await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  try {
    await buildAt(input.target)
    input.signal?.throwIfAborted()
    return true
  } catch (reason) {
    await rm(input.target, { recursive: true, force: true }).catch(() => undefined)
    if (input.signal?.aborted) throw input.signal.reason ?? reason
    return false
  }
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

function computeLeafDirs(dirs: readonly string[]): string[] {
  const parents = new Set<string>()
  for (const dir of dirs) {
    const slash = dir.lastIndexOf("/")
    if (slash > 0) parents.add(dir.slice(0, slash))
  }
  return dirs.filter((dir) => !parents.has(dir))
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
    const { version, generation, dirs: rawDirs, leafDirs: rawLeafDirs, files: rawFiles, links: rawLinks } = parsed
    if (version !== STATE_VERSION || typeof generation !== "number") return undefined
    if (!Array.isArray(rawDirs) || !Array.isArray(rawLeafDirs) || !isRecord(rawFiles) || !isRecord(rawLinks)) {
      return undefined
    }
    const dirs = rawDirs.filter((item): item is string => typeof item === "string")
    const leafDirs = rawLeafDirs.filter((item): item is string => typeof item === "string")
    if (dirs.length !== rawDirs.length || leafDirs.length !== rawLeafDirs.length) return undefined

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
      dirs,
      leafDirs,
      dirModes: new Map(),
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
    dirs: state.dirs,
    leafDirs: state.leafDirs,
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

function persistLaneStateInBackground(stateFile: string, state: LaneState) {
  void writeLaneStateToDisk(stateFile, state).catch(() => undefined)
}

function dateFromNs(ns: bigint): Date {
  return new Date(Number(ns / 1_000_000n))
}

async function copyFreshFileIntoLane(
  canonicalSource: string,
  laneTree: string,
  storeTrashDir: string,
  rel: string,
  sourceEntry?: ScannedFileEntry,
): Promise<RecordedFile | undefined> {
  const fromPath = path.join(canonicalSource, rel)
  const toPath = path.join(laneTree, rel)
  const liveSource =
    sourceEntry ??
    (await lstat(fromPath, { bigint: true }).then(
      (st): ScannedFileEntry | undefined =>
        st.isFile()
          ? {
              kind: "file",
              ino: st.ino,
              size: st.size,
              atimeNs: st.atimeNs,
              mtimeNs: st.mtimeNs,
              mode: st.mode,
            }
          : undefined,
      (err: unknown) => {
        if (errnoCode(err) === "ENOENT") return undefined
        throw err
      },
    ))
  await unlinkOrParkLanePath(toPath, storeTrashDir)
  if (!liveSource) return undefined
  await mkdir(path.dirname(toPath), { recursive: true })
  const copied = await copyFile(fromPath, toPath, constants.COPYFILE_EXCL).then(
    () => true,
    (err: unknown) => {
      if (errnoCode(err) === "ENOENT") return false
      throw err
    },
  )
  if (!copied) return undefined
  if (process.platform !== "win32") await chmod(toPath, Number(liveSource.mode & 0o7777n)).catch(() => undefined)
  await lutimes(toPath, dateFromNs(liveSource.atimeNs), dateFromNs(liveSource.mtimeNs)).catch(() => undefined)
  const fresh = await lstat(toPath, { bigint: true })
  return {
    sourceSize: liveSource.size,
    sourceMtimeNs: liveSource.mtimeNs,
    sourceMode: liveSource.mode,
    laneIno: fresh.ino,
    laneSize: fresh.size,
    laneMtimeNs: fresh.mtimeNs,
    laneMode: fresh.mode,
  }
}

async function copyFreshLinkIntoLane(
  canonicalSource: string,
  laneTree: string,
  storeTrashDir: string,
  rel: string,
  sourceEntry: ScannedLinkEntry,
): Promise<RecordedLink | undefined> {
  const fromPath = path.join(canonicalSource, rel)
  const toPath = path.join(laneTree, rel)
  await unlinkOrParkLanePath(toPath, storeTrashDir)
  await mkdir(path.dirname(toPath), { recursive: true })
  const created = await copyVerbatimLink(fromPath, toPath).then(
    () => true,
    (err: unknown) => {
      if (errnoCode(err) === "ENOENT") return false
      throw err
    },
  )
  if (!created) return undefined
  const fresh = await lstat(toPath, { bigint: true })
  return {
    sourceIno: sourceEntry.ino,
    sourceMtimeNs: sourceEntry.mtimeNs,
    laneIno: fresh.ino,
    laneMtimeNs: fresh.mtimeNs,
  }
}

/** Staging directories are named for the process that fills them, so a later one can tell which were abandoned. */
function newStagingPath(storeRoot: string) {
  return path.join(storeRoot, ".staging", `${process.pid}-${randomUUID()}`)
}

/**
 * Delete what an engine that quit partway left in the store's staging. A half linked lane there
 * costs nothing until its worktree goes, and then holds a whole copy nobody can reach.
 */
async function sweepAbandonedStaging(storeRoot: string) {
  if (sweptStores.has(storeRoot)) return
  sweptStores.add(storeRoot)
  const stagingRoot = path.join(storeRoot, ".staging")
  for (const name of await readdir(stagingRoot).catch(() => [] as string[])) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1])
    if (!pid || pid === process.pid || processRuns(pid)) continue
    await giveWayToForeground()
    await removeTree(path.join(stagingRoot, name)).catch(() => undefined)
  }
}

function processRuns(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoCode(error) !== "ESRCH"
  }
}

/** Copy the checkout's tree into the store's staging, with a record of every file in it. */
async function copyFreshTree(
  place: LanePlace,
  input: PrepareDependencyLaneInput,
): Promise<{ readonly staged: string; readonly state: LaneState } | undefined> {
  const { canonicalSource, storeRoot } = place
  const { signal, sourceStamp } = input
  if (input.background) await giveWayToForeground(signal, place.lockKey)
  const free = await freeBytes(place.canonicalRoot)
  if (free !== undefined && free < criticalFreeMiB * 1024 * 1024) return undefined

  const storeTrashDir = path.join(storeRoot, ".trash")
  const staged = newStagingPath(storeRoot)
  await mkdir(path.dirname(staged), { recursive: true })
  void sweepAbandonedStaging(storeRoot)

  const [sourceScan] = await Promise.all([
    sharedScanSource(canonicalSource, signal),
    copyDependencySourceToStaging(canonicalSource, staged, signal),
  ])

  try {
    const stagedScan = await scanDependencyTreeParallel(staged, signal)

    const stale: string[] = []
    for (const [rel, item] of stagedScan.entries) {
      const wanted = sourceScan.entries.get(rel)
      if (!wanted || wanted.kind !== item.kind) stale.push(rel)
    }
    for (const rel of outermostPaths(stale)) {
      await unlinkOrParkLanePath(path.join(staged, rel), storeTrashDir)
    }

    for (const rel of sourceScan.dirs) {
      if (stagedScan.entries.get(rel)?.kind !== "dir") {
        await mkdir(path.join(staged, rel), { recursive: true })
      }
    }

    const files = new Map<string, RecordedFile>()
    const links = new Map<string, RecordedLink>()
    const run = createLimiter(IO_CONCURRENCY, signal)
    const jobs: Array<Promise<SettledOutcome>> = []

    for (const [rel, item] of sourceScan.entries) {
      if (item.kind === "dir") continue
      const stagedItem = stagedScan.entries.get(rel)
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
              const copied = await copyFreshFileIntoLane(canonicalSource, staged, storeTrashDir, rel, item)
              if (copied) files.set(rel, copied)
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
            const copied = await copyFreshLinkIntoLane(canonicalSource, staged, storeTrashDir, rel, item)
            if (copied) links.set(rel, copied)
          }),
        ),
      )
    }

    await awaitSettled(jobs, [])
    signal?.throwIfAborted()

    const state: LaneState = {
      generation: 1,
      ...(sourceStamp ? { sourceStamp } : {}),
      dirs: sourceScan.dirs,
      leafDirs: sourceScan.leafDirs,
      dirModes: sourceScan.dirModes,
      files,
      links,
      healedByGeneration: new Map(),
    }
    return { staged, state }
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function putLaneInPlace(place: LanePlace, staged: string, state: LaneState) {
  try {
    await mkdir(place.laneRoot, { recursive: true })
    await unlinkOrParkLanePath(place.laneTree, path.join(place.storeRoot, ".trash"))
    await renameRetrying(staged, place.laneTree)
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  laneStates.set(place.lockKey, state)
  persistLaneStateInBackground(place.stateFile, state)
}

async function buildInitialLane(place: LanePlace, input: PrepareDependencyLaneInput): Promise<LaneState | undefined> {
  const fresh = await countTree(() => copyFreshTree(place, input))
  if (!fresh) return undefined
  await putLaneInPlace(place, fresh.staged, fresh.state)
  return fresh.state
}

async function verifyAndHealLaneOnly(
  canonicalSource: string,
  laneTree: string,
  storeTrashDir: string,
  stateFile: string,
  lockKey: string,
  existingState: LaneState,
  signal?: AbortSignal,
): Promise<LaneState> {
  const dirtyFiles = await verifyLaneFilesParallel(laneTree, existingState, signal)
  if (dirtyFiles.length === 0) return existingState

  const nextFiles = new Map(existingState.files)
  const changedPaths = new Set<string>()
  const run = createLimiter(IO_CONCURRENCY, signal)
  const jobs: Array<Promise<SettledOutcome>> = []

  for (const rel of dirtyFiles) {
    changedPaths.add(rel)
    jobs.push(
      captureRejection(
        run(async () => {
          const fresh = await copyFreshFileIntoLane(canonicalSource, laneTree, storeTrashDir, rel)
          if (fresh) nextFiles.set(rel, fresh)
          else nextFiles.delete(rel)
        }),
      ),
    )
  }
  await awaitSettled(jobs, [])
  signal?.throwIfAborted()

  const nextGeneration = existingState.generation + 1
  const history = new Map<number, ReadonlySet<string>>()
  for (const [gen, paths] of existingState.healedByGeneration) {
    if (gen > nextGeneration - MAX_GENERATION_HISTORY) history.set(gen, paths)
  }
  history.set(nextGeneration, changedPaths)

  const updated: LaneState = {
    ...existingState,
    generation: nextGeneration,
    files: nextFiles,
    healedByGeneration: history,
  }
  laneStates.set(lockKey, updated)
  persistLaneStateInBackground(stateFile, updated)
  return updated
}

async function syncAndHealExistingLane(
  canonicalRoot: string,
  canonicalSource: string,
  laneTree: string,
  stateFile: string,
  lockKey: string,
  options: {
    readonly canonicalKnownClean?: boolean
    readonly sourceStamp?: SourceRootStamp
    readonly signal?: AbortSignal
  },
): Promise<LaneState> {
  const storeTrashDir = path.join(dependencyStorePath(canonicalRoot), ".trash")
  const existingState = laneStates.get(lockKey) ?? (await readLaneStateFromDisk(stateFile))

  const canSkipCanonicalWalk =
    existingState !== undefined &&
    options.canonicalKnownClean === true &&
    (!options.sourceStamp ||
      !existingState.sourceStamp ||
      sameSourceStamp(options.sourceStamp, existingState.sourceStamp))

  if (canSkipCanonicalWalk && existingState) {
    return await verifyAndHealLaneOnly(
      canonicalSource,
      laneTree,
      storeTrashDir,
      stateFile,
      lockKey,
      existingState,
      options.signal,
    )
  }

  if (existingState) {
    const [sourceScan, dirtyInLane] = await Promise.all([
      sharedScanSource(canonicalSource, options.signal),
      verifyLaneFilesParallel(laneTree, existingState, options.signal),
    ])
    const dirtySet = new Set(dirtyInLane)
    const changedPaths = new Set<string>()
    let structuralChange = false

    const stalePaths: string[] = []
    for (const dir of existingState.dirs) {
      if (sourceScan.entries.get(dir)?.kind !== "dir") {
        stalePaths.push(dir)
        structuralChange = true
      }
    }
    for (const rel of existingState.files.keys()) {
      if (sourceScan.entries.get(rel)?.kind !== "file") {
        stalePaths.push(rel)
        changedPaths.add(rel)
      }
    }
    for (const rel of existingState.links.keys()) {
      if (sourceScan.entries.get(rel)?.kind !== "link") {
        stalePaths.push(rel)
        changedPaths.add(rel)
      }
    }
    for (const rel of outermostPaths(stalePaths)) {
      options.signal?.throwIfAborted()
      await unlinkOrParkLanePath(path.join(laneTree, rel), storeTrashDir)
      structuralChange = true
    }

    const existingDirSet = new Set(existingState.dirs)
    for (const rel of sourceScan.dirs) {
      if (!existingDirSet.has(rel)) {
        options.signal?.throwIfAborted()
        await mkdir(path.join(laneTree, rel), { recursive: true })
        structuralChange = true
      }
    }

    const nextFiles = new Map<string, RecordedFile>()
    const nextLinks = new Map<string, RecordedLink>()
    const run = createLimiter(IO_CONCURRENCY, options.signal)
    const jobs: Array<Promise<SettledOutcome>> = []

    for (const [rel, sourceItem] of sourceScan.entries) {
      if (sourceItem.kind === "dir") continue
      if (sourceItem.kind === "file") {
        const recorded = existingState.files.get(rel)
        const sameSource =
          recorded !== undefined &&
          sourceItem.size === recorded.sourceSize &&
          sourceItem.mtimeNs === recorded.sourceMtimeNs &&
          (process.platform === "win32" || (sourceItem.mode & 0o7777n) === (recorded.sourceMode & 0o7777n))
        if (sameSource && !dirtySet.has(rel) && recorded) {
          nextFiles.set(rel, recorded)
          continue
        }
        changedPaths.add(rel)
        jobs.push(
          captureRejection(
            run(async () => {
              const fresh = await copyFreshFileIntoLane(canonicalSource, laneTree, storeTrashDir, rel, sourceItem)
              if (fresh) nextFiles.set(rel, fresh)
            }),
          ),
        )
        continue
      }
      const recorded = existingState.links.get(rel)
      const sameSourceLink =
        recorded !== undefined && sourceItem.ino === recorded.sourceIno && sourceItem.mtimeNs === recorded.sourceMtimeNs
      if (sameSourceLink && recorded) {
        nextLinks.set(rel, recorded)
        continue
      }
      changedPaths.add(rel)
      jobs.push(
        captureRejection(
          run(async () => {
            const fresh = await copyFreshLinkIntoLane(canonicalSource, laneTree, storeTrashDir, rel, sourceItem)
            if (fresh) nextLinks.set(rel, fresh)
          }),
        ),
      )
    }

    await awaitSettled(jobs, [])
    options.signal?.throwIfAborted()

    const nextStamp = options.sourceStamp ?? existingState.sourceStamp
    if (changedPaths.size === 0 && !structuralChange) {
      const withUpdatedMeta: LaneState = {
        ...existingState,
        ...(nextStamp ? { sourceStamp: nextStamp } : {}),
        dirs: sourceScan.dirs,
        leafDirs: sourceScan.leafDirs,
        dirModes: sourceScan.dirModes,
      }
      laneStates.set(lockKey, withUpdatedMeta)
      return withUpdatedMeta
    }

    const nextGeneration = existingState.generation + 1
    const history = new Map<number, ReadonlySet<string>>()
    for (const [gen, paths] of existingState.healedByGeneration) {
      if (gen > nextGeneration - MAX_GENERATION_HISTORY) history.set(gen, paths)
    }
    if (changedPaths.size > 0) history.set(nextGeneration, changedPaths)
    const updated: LaneState = {
      generation: nextGeneration,
      ...(nextStamp ? { sourceStamp: nextStamp } : {}),
      dirs: sourceScan.dirs,
      leafDirs: sourceScan.leafDirs,
      dirModes: sourceScan.dirModes,
      files: nextFiles,
      links: nextLinks,
      healedByGeneration: history,
    }
    laneStates.set(lockKey, updated)
    persistLaneStateInBackground(stateFile, updated)
    return updated
  }

  const [sourceScan, laneScan] = await Promise.all([
    sharedScanSource(canonicalSource, options.signal),
    scanDependencyTreeParallel(laneTree, options.signal),
  ])

  const stalePaths: string[] = []
  for (const [rel, laneItem] of laneScan.entries) {
    const sourceItem = sourceScan.entries.get(rel)
    if (!sourceItem || sourceItem.kind !== laneItem.kind) {
      stalePaths.push(rel)
    }
  }
  for (const rel of outermostPaths(stalePaths)) {
    options.signal?.throwIfAborted()
    await unlinkOrParkLanePath(path.join(laneTree, rel), storeTrashDir)
  }

  for (const rel of sourceScan.dirs) {
    if (laneScan.entries.get(rel)?.kind !== "dir") {
      options.signal?.throwIfAborted()
      await mkdir(path.join(laneTree, rel), { recursive: true })
    }
  }

  const nextFiles = new Map<string, RecordedFile>()
  const nextLinks = new Map<string, RecordedLink>()
  const run = createLimiter(IO_CONCURRENCY, options.signal)
  const jobs: Array<Promise<SettledOutcome>> = []

  for (const [rel, sourceItem] of sourceScan.entries) {
    if (sourceItem.kind === "dir") continue
    if (sourceItem.kind === "file") {
      jobs.push(
        captureRejection(
          run(async () => {
            const fresh = await copyFreshFileIntoLane(canonicalSource, laneTree, storeTrashDir, rel, sourceItem)
            if (fresh) nextFiles.set(rel, fresh)
          }),
        ),
      )
      continue
    }
    jobs.push(
      captureRejection(
        run(async () => {
          const fresh = await copyFreshLinkIntoLane(canonicalSource, laneTree, storeTrashDir, rel, sourceItem)
          if (fresh) nextLinks.set(rel, fresh)
        }),
      ),
    )
  }

  await awaitSettled(jobs, [])
  options.signal?.throwIfAborted()

  const rebuilt: LaneState = {
    generation: 1,
    ...(options.sourceStamp ? { sourceStamp: options.sourceStamp } : {}),
    dirs: sourceScan.dirs,
    leafDirs: sourceScan.leafDirs.length > 0 ? sourceScan.leafDirs : computeLeafDirs(sourceScan.dirs),
    dirModes: sourceScan.dirModes,
    files: nextFiles,
    links: nextLinks,
    healedByGeneration: new Map(),
  }
  laneStates.set(lockKey, rebuilt)
  persistLaneStateInBackground(stateFile, rebuilt)
  return rebuilt
}

async function laneFor(input: PrepareDependencyLaneInput): Promise<LanePlace | undefined> {
  input.signal?.throwIfAborted()
  const canonicalRoot = path.resolve(input.canonicalRoot)
  const normalizedRel = normalizeRelative(input.relativePath)
  if (!normalizedRel) return undefined

  const canonicalSource = path.join(canonicalRoot, input.relativePath)
  const sourceStats = await lstat(canonicalSource).catch(() => undefined)
  if (!sourceStats?.isDirectory()) return undefined

  const storeRoot = dependencyStorePath(canonicalRoot)
  await mkdir(storeRoot, { recursive: true })
  const storeStats = await stat(storeRoot).catch(() => undefined)
  if (!storeStats || storeStats.dev !== sourceStats.dev) return undefined
  if (!(await canHardlinkDirectory(storeRoot))) return undefined

  const lane =
    input.forcedLane !== undefined
      ? input.forcedLane
      : await resolveDependencyLane(canonicalRoot, normalizedRel, input.targetRoot)
  assignedSlotLanes.set(path.resolve(input.targetRoot), lane)

  const laneRoot = path.join(storeRoot, rootStorageKey(normalizedRel), `lane-${lane}`)
  return {
    canonicalRoot,
    canonicalSource,
    normalizedRel,
    storeRoot,
    lane,
    laneRoot,
    laneTree: path.join(laneRoot, "tree"),
    stateFile: path.join(laneRoot, "state.json"),
    lockKey: laneLockKey(canonicalRoot, normalizedRel, lane),
  }
}

const isPlainDirectory = (directory: string) =>
  lstat(directory).then(
    (stats) => stats.isDirectory(),
    () => false,
  )

/** Work on one lane at a time. A lane somebody waits for is not held up by background work on it. */
async function withLane<T>(place: LanePlace, background: boolean | undefined, work: () => Promise<T>): Promise<T> {
  if (background) return await withSerializedKey(laneLocks, place.lockKey, work)
  const wait = (by: number) => {
    const waiting = (foregroundLaneWaits.get(place.lockKey) ?? 0) + by
    if (waiting > 0) foregroundLaneWaits.set(place.lockKey, waiting)
    else foregroundLaneWaits.delete(place.lockKey)
  }
  wait(1)
  return await withSerializedKey(laneLocks, place.lockKey, async () => {
    wait(-1)
    return await work()
  })
}

/** The store's answer, or undefined when a file it may not touch means a plain copy has to do. */
async function unlessRefused<T>(input: PrepareDependencyLaneInput, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work()
  } catch (error) {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
    if (input.signal?.aborted) throw input.signal.reason ?? error
    const code = errnoCode(error)
    if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "EBUSY") return undefined
    throw error
  }
}

async function prepareLaneAt(
  place: LanePlace,
  input: PrepareDependencyLaneInput,
): Promise<PreparedDependencyLane | undefined> {
  return await unlessRefused(input, () =>
    withLane(place, input.background, async () => {
      input.signal?.throwIfAborted()
      const state = (await isPlainDirectory(place.laneTree))
        ? await syncAndHealExistingLane(
            place.canonicalRoot,
            place.canonicalSource,
            place.laneTree,
            place.stateFile,
            place.lockKey,
            {
              ...(input.canonicalKnownClean !== undefined ? { canonicalKnownClean: input.canonicalKnownClean } : {}),
              ...(input.sourceStamp ? { sourceStamp: input.sourceStamp } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
            },
          )
        : await buildInitialLane(place, input)
      if (!state) return undefined
      return { lane: place.lane, laneTree: place.laneTree, generation: state.generation }
    }),
  )
}

export async function prepareDependencyLane(
  input: PrepareDependencyLaneInput,
): Promise<PreparedDependencyLane | undefined> {
  const place = await laneFor(input)
  return place && (await prepareLaneAt(place, input))
}

/**
 * Give a worktree the lane's first copy whole, and link the lane back from it afterwards.
 *
 * On NTFS a hard link costs as much as a copied file, so building the lane and then linking the
 * worktree from it took a first battle twice as long as a plain copy. The record is taken before the
 * worktree can be written to, so what a contestant changes before its file is linked back shows
 * up as any in-place write to a lane does, and is healed before the lane is used again. Returns false
 * when the lane already exists and the worktree should be linked from it.
 */
async function handOverFreshTree(place: LanePlace, input: SeedDependencyFromStoreInput): Promise<boolean> {
  if (await isPlainDirectory(place.laneTree)) return false
  const handed = Promise.withResolvers<boolean>()
  const lane = withLane(place, input.background, async () => {
    input.signal?.throwIfAborted()
    if (await isPlainDirectory(place.laneTree)) return handed.resolve(false)
    const parent = path.dirname(input.target)
    await mkdir(parent, { recursive: true })
    if ((await stat(parent)).dev !== (await stat(place.storeRoot)).dev) return handed.resolve(false)
    const fresh = await countTree(() => copyFreshTree(place, input))
    if (!fresh) return handed.resolve(false)
    try {
      await retargetFreshLinks(place, input, fresh)
      input.signal?.throwIfAborted()
      await renameRetrying(fresh.staged, input.target)
    } catch (error) {
      await rm(fresh.staged, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    await registerTargetDirectory(
      input.target,
      input.targetRoot,
      place.canonicalRoot,
      place.normalizedRel,
      place.lane,
      fresh.state.generation,
    )
    const stats = await lstat(input.target, { bigint: true })
    const done = Promise.withResolvers<void>()
    const back: LinkBack = {
      canonicalRoot: place.canonicalRoot,
      treeKey: inodeIdentityKey(stats),
      state: fresh.state,
      stop: new AbortController(),
      done: done.promise,
      source: input.target,
      holds: 0,
      linking: 0,
    }
    linkBacks.set(place.lockKey, back)
    handed.resolve(true)
    try {
      await linkLaneBack(place, back)
    } catch (error) {
      // The next worktree that needs this lane makes a fresh copy of its own.
      if (!back.stop.signal.aborted)
        console.warn("[arena] could not link a dependency lane back", place.laneRoot, error)
    } finally {
      linkBacks.delete(place.lockKey)
      done.resolve()
    }
  })
  lane.catch(handed.reject)
  return await handed.promise
}

/** A fresh tree's absolute links name the checkout; in a worktree they name the worktree. */
async function retargetFreshLinks(
  place: LanePlace,
  input: SeedDependencyFromStoreInput,
  fresh: { readonly staged: string; readonly state: LaneState },
) {
  const run = createLimiter(IO_CONCURRENCY, input.signal)
  const jobs = [...fresh.state.links.keys()].map((rel) =>
    captureRejection(
      run(async () => {
        const at = path.join(fresh.staged, rel)
        if (!path.isAbsolute(await readlink(at))) return
        const source = path.join(place.canonicalSource, rel)
        await unlink(at)
        await copyDependencyLink(source, at, {
          sourceRoot: place.laneTree,
          finalTargetRoot: input.target,
          canonicalRoot: place.canonicalRoot,
          targetRoot: input.targetRoot,
        })
      }),
    ),
  )
  await awaitSettled(jobs, [])
}

const HANDED_TREE_GONE = "the worktree no longer has the tree it was handed"

async function linkLaneBack(place: LanePlace, back: LinkBack) {
  const signal = back.stop.signal
  const staged = newStagingPath(place.storeRoot)
  const storeTrashDir = path.join(place.storeRoot, ".trash")
  const { stop, detach } = makeAbortBuffer(signal)
  // Last in line: behind a send, and behind any tree being built, unless someone waits for this lane.
  const step = async <T>(work: () => Promise<T>) => {
    for (;;) {
      signal.throwIfAborted()
      const wanted = foregroundLaneWaits.has(place.lockKey)
      if (back.holds === 0 && (wanted || (!foregroundHeld() && treesInProgress === 0))) break
      await nextLook()
    }
    back.linking++
    try {
      return await work()
    } finally {
      back.linking--
    }
  }
  try {
    await mkdir(staged, { recursive: true })
    await makeDirsOnWorkers(staged, dirsToCreate(back.state), stop)

    const patched =
      path.posix.basename(place.normalizedRel) === "node_modules"
        ? await patchedPackageNames(place.canonicalRoot)
        : new Set<string>()
    const copied: string[] = []
    const shared: string[] = []
    for (const rel of back.state.files.keys()) {
      if (isMutableDependencyFile(rel) || isPatchedPackageEntry(rel, patched)) copied.push(rel)
      else shared.push(rel)
    }
    await overWorkers(splitChunks(shared, Math.ceil(shared.length / BACKGROUND_BATCH)), async (slice) => {
      const made = await step(() =>
        runOnWorker<WorkerBasicPayload>(
          { op: "linkFiles", src: back.source, dst: staged, rels: slice, skipFailed: true },
          stop,
        ),
      )
      if (!made.ok) throw new Error(made.error ?? "dependency link worker failed")
      // The contestant deleted or moved these; the lane takes them from the checkout.
      const missing = made.missing ?? []
      if (missing.length === slice.length && !(await stillHanded(back))) throw new Error(HANDED_TREE_GONE)
      copied.push(...missing)
    })
    signal.throwIfAborted()
    if (!(await stillHanded(back))) throw new Error(HANDED_TREE_GONE)

    const files = new Map(back.state.files)
    const links = new Map(back.state.links)
    const run = createLimiter(IO_CONCURRENCY, signal)
    await awaitSettled(
      [
        ...copied.map((rel) =>
          captureRejection(
            run(async () => {
              const fresh = await step(() => copyFreshFileIntoLane(place.canonicalSource, staged, storeTrashDir, rel))
              if (fresh) files.set(rel, fresh)
              else files.delete(rel)
            }),
          ),
        ),
        ...[...back.state.links].map(([rel, link]) =>
          captureRejection(
            run(async () => {
              const fresh = await copyFreshLinkIntoLane(place.canonicalSource, staged, storeTrashDir, rel, {
                kind: "link",
                ino: link.sourceIno,
                mtimeNs: link.sourceMtimeNs,
              })
              if (fresh) links.set(rel, fresh)
              else links.delete(rel)
            }),
          ),
        ),
      ],
      [],
    )
    signal.throwIfAborted()
    await putLaneInPlace(place, staged, { ...back.state, files, links })
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined)
    throw error
  } finally {
    detach()
  }
}

async function stillHanded(back: LinkBack) {
  const stats = await lstat(back.source, { bigint: true }).catch(() => undefined)
  return stats !== undefined && inodeIdentityKey(stats) === back.treeKey
}

function insideDirectory(directory: string, target: string) {
  const relative = path.relative(path.resolve(directory), path.resolve(target))
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Hold the linking back from a worktree that is about to be renamed. Windows refuses to move a
 * directory while a file in it is open, which each link is for a moment. The returned function lets
 * it go on, from `movedTo` when the worktree moved.
 */
export async function holdLinkedBackTrees(directory: string): Promise<(movedTo?: string) => void> {
  const held = [...linkBacks.values()].filter((back) => insideDirectory(directory, back.source))
  for (const back of held) back.holds++
  while (held.some((back) => back.linking > 0)) await nextLook()
  return (movedTo) => {
    for (const back of held.splice(0)) {
      if (movedTo !== undefined) back.source = path.join(movedTo, path.relative(directory, back.source))
      back.holds--
    }
  }
}

async function endLinkBacks(which: (back: LinkBack) => boolean) {
  const ending = [...linkBacks.values()].filter(which)
  for (const back of ending) back.stop.abort()
  await Promise.all(ending.map((back) => back.done))
}

/** Stop linking lanes back from a worktree that is about to be deleted. */
export async function abandonLinkedBackTrees(directory: string): Promise<void> {
  await endLinkBacks((back) => insideDirectory(directory, back.source))
}

/** Wait until every lane of a checkout that was handed over is back in its store. */
export async function settleLinkedBackTrees(canonicalRoot: string): Promise<void> {
  const resolved = path.resolve(canonicalRoot)
  await Promise.all([...linkBacks.values()].filter((back) => back.canonicalRoot === resolved).map((back) => back.done))
}

export async function seedDependencyFromStore(input: SeedDependencyFromStoreInput): Promise<boolean> {
  const place = await laneFor(input)
  if (place && (await unlessRefused(input, () => handOverFreshTree(place, input)))) return true
  const prepared = place && (await prepareLaneAt(place, input))
  if (!place || !prepared) {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
    return false
  }
  const state = laneStates.get(place.lockKey)

  const linked = await countTree(() =>
    state
      ? linkLaneFromState({
          laneTree: prepared.laneTree,
          target: input.target,
          state,
          canonicalRoot: input.canonicalRoot,
          targetRoot: input.targetRoot,
          ...(input.staging ? { staging: input.staging } : {}),
          ...(input.background ? { background: true } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
      : linkDependencyTree(prepared.laneTree, input.target, {
          ...(input.staging ? { staging: input.staging } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          canonicalRoot: input.canonicalRoot,
          targetRoot: input.targetRoot,
        }),
  ).finally(() => {
    activeSlotSeeds.delete(path.resolve(input.targetRoot))
  })
  if (!linked) return false
  await registerTargetDirectory(
    input.target,
    input.targetRoot,
    place.canonicalRoot,
    place.normalizedRel,
    prepared.lane,
    prepared.generation,
  )
  return true
}

async function replaceTargetWithLane(
  input: SeedDependencyFromStoreInput & { readonly trash?: string },
): Promise<boolean> {
  const stagingRoot = input.staging ?? path.join(dependencyStorePath(input.canonicalRoot), ".staging")
  await mkdir(stagingRoot, { recursive: true })
  const stagedTarget = path.join(stagingRoot, `reseed-${randomUUID()}`)
  const seeded = await seedDependencyFromStore({
    ...input,
    target: stagedTarget,
    staging: undefined,
  })
  if (!seeded) {
    await rm(stagedTarget, { recursive: true, force: true }).catch(() => undefined)
    return false
  }
  const trashDir = input.trash ?? path.join(dependencyStorePath(input.canonicalRoot), ".trash")
  const grave = await discardTree(input.target, trashDir).catch(() => undefined)
  if (grave) void rm(grave, { recursive: true, force: true }).catch(() => undefined)
  else await rm(input.target, { recursive: true, force: true }).catch(() => undefined)

  const release = await holdLinkedBackTrees(stagedTarget)
  await renameRetrying(stagedTarget, input.target).then(
    () => release(input.target),
    (error: unknown) => {
      release()
      throw error
    },
  )
  const resolvedCanonical = path.resolve(input.canonicalRoot)
  const normalizedRel = normalizeRelative(input.relativePath)
  const lane =
    input.forcedLane !== undefined
      ? input.forcedLane
      : await resolveDependencyLane(resolvedCanonical, normalizedRel, input.targetRoot)
  const state = laneStates.get(laneLockKey(resolvedCanonical, normalizedRel, lane))
  await registerTargetDirectory(
    input.target,
    input.targetRoot,
    resolvedCanonical,
    normalizedRel,
    lane,
    state?.generation ?? 1,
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
 * Verify a kept worktree's dependency root against its expected store lane: switch lanes if a slot
 * rename (`spare-*` -> `generation-2-b`) placed the directory on its opponent's lane, and heal any
 * files an earlier battle on the same lane mutated in place.
 */
export async function healKeptDependencyTarget(input: HealKeptDependencyInput): Promise<boolean> {
  const resolvedCanonical = path.resolve(input.canonicalRoot)
  const normalizedRel = normalizeRelative(input.relativePath)
  const expectedLane =
    input.forcedLane !== undefined
      ? input.forcedLane
      : await resolveDependencyLane(resolvedCanonical, normalizedRel, input.targetRoot)

  const targetStats = await lstat(input.target, { bigint: true }).catch(() => undefined)
  if (!targetStats?.isDirectory()) return false
  const actualLane = await detectExistingTargetLane(resolvedCanonical, normalizedRel, input.target)

  if (actualLane !== undefined && actualLane !== expectedLane) {
    return await replaceTargetWithLane({
      canonicalRoot: resolvedCanonical,
      relativePath: input.relativePath,
      targetRoot: input.targetRoot,
      target: input.target,
      forcedLane: expectedLane,
      canonicalKnownClean: false,
      ...(input.sourceStamp ? { sourceStamp: input.sourceStamp } : {}),
      ...(input.staging ? { staging: input.staging } : {}),
      ...(input.trash ? { trash: input.trash } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  const previous = targetDirectoryStates.get(inodeIdentityKey(targetStats))
  const lockKey = laneLockKey(resolvedCanonical, normalizedRel, expectedLane)
  const inMemoryState = laneStates.get(lockKey)

  // The lane is still being linked back from this very tree, so no other worktree shares a file with
  // it that a battle could have written through, and there is nothing to wait for.
  const back = linkBacks.get(lockKey)
  if (
    back?.treeKey === inodeIdentityKey(targetStats) &&
    input.canonicalKnownClean !== false &&
    (!input.sourceStamp || !back.state.sourceStamp || sameSourceStamp(input.sourceStamp, back.state.sourceStamp))
  ) {
    back.source = input.target
    return false
  }

  if (
    input.targetVerifiedByScan === true &&
    previous &&
    previous.lane === expectedLane &&
    inMemoryState &&
    previous.generation === inMemoryState.generation
  ) {
    return false
  }

  const prepared = await prepareDependencyLane({
    ...input,
    forcedLane: expectedLane,
    canonicalKnownClean: input.canonicalKnownClean ?? true,
  })
  if (!prepared) return false
  const laneState = laneStates.get(lockKey)
  if (!laneState) return false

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
    const dirty = await verifyLaneFilesParallel(input.target, laneState, input.signal)
    const dirtyFiltered = dirty.filter((rel) => !isMutableDependencyFile(rel) && !isPatchedPackageEntry(rel, patched))
    for (const rel of outermostPaths(dirtyFiltered)) {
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

/**
 * Guarantee the two worktrees of a synced pair sit on distinct store lanes before a battle starts,
 * even when both slots have anonymous names. Returns `true` when side 1 was moved to the opposite lane.
 */
export async function ensureDisjointPairLanes(input: {
  readonly canonicalRoot: string
  readonly relativePath: string
  readonly leftWorktree: string
  readonly rightWorktree: string
  readonly staging?: string
  readonly trash?: string
  readonly signal?: AbortSignal
}): Promise<boolean> {
  const leftTarget = path.join(input.leftWorktree, input.relativePath)
  const rightTarget = path.join(input.rightWorktree, input.relativePath)
  const [leftLane, rightLane] = await Promise.all([
    detectExistingTargetLane(input.canonicalRoot, input.relativePath, leftTarget),
    detectExistingTargetLane(input.canonicalRoot, input.relativePath, rightTarget),
  ])
  if (leftLane === undefined || rightLane === undefined || leftLane !== rightLane) return false
  const opposite: DependencyLane = leftLane === 0 ? 1 : 0
  return await replaceTargetWithLane({
    canonicalRoot: input.canonicalRoot,
    relativePath: input.relativePath,
    targetRoot: input.rightWorktree,
    target: rightTarget,
    forcedLane: opposite,
    canonicalKnownClean: false,
    ...(input.staging ? { staging: input.staging } : {}),
    ...(input.trash ? { trash: input.trash } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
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
