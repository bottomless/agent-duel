import { statfs } from "fs/promises"

/**
 * Disk space around a battle.
 *
 * A battle that runs out of disk used to lose the side whose result it was saving: the write
 * failed, the side ended in error, and nothing could retry it. The engine now waits for space and
 * saves the side once there is room, and it says before a battle starts when the disk is short.
 *
 * A nearly full volume can also prevent Windows starting processes before a write returns ENOSPC.
 */

/**
 * What stays free after a battle's estimated writes: the daemon's low-disk line (`LOW_DISK_BYTES`).
 * It covers what the contestants write themselves, which nothing can estimate. Tests raise it.
 */
export const diskHeadroomBytes = () => Number(process.env.OPENCODE_ARENA_DISK_HEADROOM_BYTES) || 10_000_000_000

/** How often a save waiting for disk space tries again. Tests shorten it. */
export const diskRetryMs = () => Number(process.env.OPENCODE_ARENA_DISK_RETRY_MS) || 15_000

/** A failure that more disk space would fix, from any layer: Node, git, SQLite, Windows. */
export function isDiskFull(cause: unknown): boolean {
  const seen = new Set<unknown>()
  const visit = (value: unknown, depth: number): boolean => {
    if (value === undefined || value === null || depth > 6 || seen.has(value)) return false
    seen.add(value)
    if (typeof value === "string") return DISK_FULL.test(value)
    if (typeof value !== "object") return false
    const record = value as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown; stderr?: unknown }
    if (record.code === "ENOSPC" || record.code === "SQLITE_FULL") return true
    if (typeof record.message === "string" && DISK_FULL.test(record.message)) return true
    if (typeof record.stderr === "string" && DISK_FULL.test(record.stderr)) return true
    if (Array.isArray(record.errors) && record.errors.some((error) => visit(error, depth + 1))) return true
    return visit(record.cause, depth + 1)
  }
  return visit(cause, 0)
}

const DISK_FULL =
  /ENOSPC|out of disk ?space\b|no space left on device|SQLITE_FULL|database or disk is full|not enough space on the disk|disk quota exceeded|EDQUOT/i

/** The bytes a git object listing (`ls-tree -r -l -z`) says the tracked files hold. */
export function trackedBytesFromListing(listing: string) {
  let total = 0
  for (const entry of listing.split("\0")) {
    // `<mode> <type> <object> <size>\t<path>`; a submodule's size is `-`.
    const size = Number(entry.split("\t", 1)[0]?.trim().split(/\s+/)[3])
    if (Number.isFinite(size)) total += size
  }
  return total
}

/** The bytes `git count-objects -v` reports the object store holds, loose and packed. */
export function objectBytesFromCount(text: string) {
  const field = (name: string) => Number(text.match(new RegExp(`^${name}: (\\d+)`, "m"))?.[1] ?? 0)
  return (field("size") + field("size-pack") + field("size-garbage")) * 1024
}

/**
 * What a battle's new contestant worktrees will write before either model runs. A tracked file is
 * written fresh in every worktree. Where the checkout clones, its ignored content and the host
 * repository cost nothing until written; where it copies, both are real bytes per worktree. What
 * the contestants then write themselves, a build or an install, nothing can know in advance, which
 * is what `diskHeadroomBytes` is for.
 */
export function battleWriteEstimate(input: {
  /** Worktrees this send creates or rewrites in full; 0 when a prepared pair is reused. */
  readonly worktrees: number
  readonly cloned: boolean
  /** True when host `.git/objects` shares blocks or hardlinks rather than copying bytes. */
  readonly objectsShared?: boolean
  readonly trackedBytes: number
  readonly objectBytes: number
  readonly copiedIgnoredBytes: number
}) {
  const objects = input.cloned || input.objectsShared ? 0 : input.objectBytes
  const ignored = input.cloned ? 0 : input.copiedIgnoredBytes
  const perWorktree = input.trackedBytes + objects + ignored
  return input.worktrees * perWorktree
}

/** Free bytes on the volume a path is on, or undefined when the platform cannot say. */
export async function freeBytes(path: string) {
  return statfs(path).then(
    (stats) => Number(stats.bavail) * Number(stats.bsize),
    () => undefined,
  )
}

// Leave room for Git, SQLite and the OS before starting more processes or making copies.
export const criticalFreeMiB = 512

export async function criticalVolume(
  checkout: string,
  data: string,
  { system = process.platform === "win32" ? process.env.SystemRoot : undefined, measure = freeBytes } = {},
) {
  const volumes = [
    { name: "project", path: checkout },
    { name: "Agent Duel data", path: data },
    ...(system ? [{ name: "Windows system", path: system }] : []),
  ]
  const readings = await Promise.all(volumes.map(async (volume) => ({ ...volume, free: await measure(volume.path) })))
  return readings.find((volume) => volume.free !== undefined && volume.free < criticalFreeMiB * 1024 ** 2)?.name
}

export * as ArenaDiskSpace from "./disk-space"
