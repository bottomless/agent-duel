import { lstat, readdir, readFile, rm, stat, writeFile } from "fs/promises"
import path from "path"
import { CHECKOUT_RECORD, forgetFallback } from "./fallback"
import { keptEntries, LOCAL_STATE_DIRNAME, rebuildableEntries } from "./migration"

/**
 * Fallback state whose checkout is gone. A `.agent-duel` inside a checkout goes when the checkout
 * does (`layout.ts`); one under `%LOCALAPPDATA%` stays after the project is deleted or moved, with
 * its worktrees' copies of `node_modules`. This deletes it once the checkout has been missing for
 * `ORPHAN_GRACE_MS`, which spares a folder renamed and back, or a project restored from the
 * Recycle Bin, a rebuild of every chat's worktrees.
 *
 * Only what Arena rebuilds goes. A worktree the user made with New worktree, or anything else
 * Agent Duel did not put there, stays, and so does the folder around it.
 */
export const ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/** When the sweep first found the checkout missing, in ms since the epoch. */
const MISSING_SINCE = "missing-since"

export type OrphanOutcome =
  | "present"
  /** The checkout's drive is not there, so whether the checkout is gone is unknown. */
  | "unmounted"
  | "waiting"
  /** Gone long enough, but a chat in it is still working. */
  | "busy"
  | "deleted"
  /** Arena's entries deleted; the user's own entries and the folder stay. */
  | "kept-user-entries"
  /** Its contents could not be listed, so nothing was deleted; the next start tries again. */
  | "unreadable"

export type OrphanSweepOptions = {
  readonly now?: () => number
  readonly graceMs?: number
  /** Whether a chat in this checkout is still working; its state is left alone if so. */
  readonly busy?: (checkout: string) => Promise<boolean>
}

export async function sweepOrphans(root: string, options: OrphanSweepOptions = {}) {
  const outcomes: Array<{ readonly checkout: string; readonly outcome: OrphanOutcome }> = []
  const names = await readdir(root).catch(() => [] as string[])
  for (const name of names) {
    const directory = path.join(root, name)
    const stats = await lstat(directory).catch(() => undefined)
    if (!stats?.isDirectory() || stats.isSymbolicLink()) continue
    const checkout = await readFile(path.join(directory, CHECKOUT_RECORD), "utf8").then(
      (text) => text.trim(),
      () => "",
    )
    if (!checkout) continue
    outcomes.push({ checkout, outcome: await sweepProject(directory, checkout, options) })
  }
  return outcomes
}

async function sweepProject(directory: string, checkout: string, options: OrphanSweepOptions): Promise<OrphanOutcome> {
  const marker = path.join(directory, MISSING_SINCE)
  const presence = await pathPresence(checkout)
  if (presence !== "missing") {
    // Anything but a clear "not there", such as a permission error, counts as there.
    await rm(marker, { force: true })
    return "present"
  }
  if ((await pathPresence(path.parse(checkout).root)) !== "present") return "unmounted"
  const now = (options.now ?? Date.now)()
  const since = Number(await readFile(marker, "utf8").catch(() => ""))
  if (!Number.isFinite(since) || since <= 0) {
    await writeFile(marker, `${now}\n`, "utf8")
    return "waiting"
  }
  if (now - since < (options.graceMs ?? ORPHAN_GRACE_MS)) return "waiting"
  if (await options.busy?.(checkout)) return "busy"

  const state = path.join(directory, LOCAL_STATE_DIRNAME)
  // Listed first: a folder that cannot be read could hold the user's New worktrees.
  const listed = await Promise.all([keptEntries(state), rebuildableEntries(state)]).catch(() => undefined)
  if (!listed) return "unreadable"
  const [kept, rebuildable] = listed
  forgetFallback(checkout)
  if (kept.length === 0) {
    await removeTree(directory)
    return "deleted"
  }
  for (const entry of rebuildable) await removeTree(path.join(state, entry))
  return "kept-user-entries"
}

async function pathPresence(target: string) {
  return stat(target).then(
    () => "present" as const,
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : "unknown"),
  )
}

/** As the worktree service deletes a worktree: outside OneDrive, at full speed. */
function removeTree(target: string) {
  return rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
