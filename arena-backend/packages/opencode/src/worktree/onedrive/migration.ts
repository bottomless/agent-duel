import { appendFile, lstat, mkdir, readdir, readFile, rmdir, unlink } from "fs/promises"
import path from "path"
import { renameRetrying } from "@/util/rename-retry"
import { enableFallback } from "./fallback"
import { FILE_ATTRIBUTE_READONLY, type PlaceholderState } from "./native"
import { realPoll, waitForTreeSettled, type Poll } from "./settle"
import { LOCAL_STATE_DIRNAME, OLD_LOCAL_STATE_PREFIX } from "../layout"

/**
 * Moving a checkout's `.agent-duel` that OneDrive already syncs to the fallback, with no prompt.
 *
 * The synced folder is renamed aside once OneDrive has caught up with it, and the renamed copy is
 * deleted a little at a time: deleted all at once, it brings up OneDrive's mass-delete prompt.
 */
export { LOCAL_STATE_DIRNAME }
export const OLD_COPY_PREFIX = OLD_LOCAL_STATE_PREFIX
/** The `info/exclude` line that keeps git, and so every battle's base, blind to old copies. */
export const OLD_COPY_EXCLUDE = `/${OLD_LOCAL_STATE_PREFIX}*/`

/** What lives directly under `.agent-duel/worktrees` and can be built again. */
const REBUILDABLE_POOL_ENTRY = /^(?:[0-9a-f]{16}|_spares|\.trash|\.staging)$/
/** What lives directly under `.agent-duel` and can be built again. */
const REBUILDABLE_STATE_ENTRY = /^(?:worktrees|\.eslintrc\.json|clone-probe-.*)$/

export type Win32Files = {
  readonly attributes: (path: string) => number | undefined
  readonly setAttributes: (path: string, attributes: number) => boolean
  readonly placeholder: (path: string) => PlaceholderState | undefined
}

/**
 * Entries in a checkout's local state that are not Arena's to rebuild: worktrees the user made with
 * New worktree (`worktrees/<id>`), and anything Agent Duel did not put there. Relative to the
 * state directory.
 */
export async function keptEntries(state: string) {
  const top = await readdir(state).catch(() => [] as string[])
  const kept = top.filter((name) => !REBUILDABLE_STATE_ENTRY.test(name))
  const pool = await readdir(path.join(state, "worktrees")).catch(() => [] as string[])
  kept.push(...pool.filter((name) => !REBUILDABLE_POOL_ENTRY.test(name)).map((name) => `worktrees/${name}`))
  return kept
}

/**
 * What `keptEntries` leaves out, relative to the state directory: Arena's own entries, each of
 * which can go. `worktrees` itself stays, since the user's worktrees live in it.
 */
export async function rebuildableEntries(state: string) {
  const top = await readdir(state).catch(() => [] as string[])
  const entries = top.filter((name) => name !== "worktrees" && REBUILDABLE_STATE_ENTRY.test(name))
  const pool = await readdir(path.join(state, "worktrees")).catch(() => [] as string[])
  entries.push(...pool.filter((name) => REBUILDABLE_POOL_ENTRY.test(name)).map((name) => path.join("worktrees", name)))
  return entries
}

export type MoveOutcome =
  /** The checkout reads its state from the fallback now; `old`, if any, is the synced copy to drain. */
  | { readonly kind: "moved"; readonly old: string | undefined; readonly kept: number }
  /** Nothing changed on disk. */
  | { readonly kind: "postponed"; readonly reason: string }

export type MoveOptions = {
  readonly files: Win32Files
  /** The checkout's git directory, whose `info/exclude` gets `OLD_COPY_EXCLUDE`. */
  readonly commonGitDir: string
  readonly fallbackRoot?: string
  readonly poll?: Poll
  readonly now?: () => number
  readonly settleTimeoutMs?: number
}

/**
 * Point the checkout at the fallback and rename what Arena kept in its `.agent-duel` aside, to be
 * drained. With nothing else there the whole folder goes; worktrees the user made with New worktree
 * stay where they are, and only Arena's entries move, one at a time. The caller has already
 * released everything Arena kept there and holds the repository's lock.
 */
export async function moveToFallback(checkout: string, options: MoveOptions): Promise<MoveOutcome> {
  const state = path.join(checkout, LOCAL_STATE_DIRNAME)
  const now = options.now ?? Date.now
  const settled = await waitForTreeSettled(state, options.files.placeholder, {
    poll: options.poll,
    timeoutMs: options.settleTimeoutMs,
  })
  if (!settled) return { kind: "postponed", reason: "OneDrive is still syncing changes in it" }
  const kept = await keptEntries(state)
  const rebuildable = await rebuildableEntries(state)
  // First, so a move cut short below leaves a checkout that reads its state from the fallback and
  // finds the rest here as leftovers.
  await enableFallback(checkout, options.fallbackRoot)
  if (kept.length > 0 && rebuildable.length === 0) return { kind: "moved", old: undefined, kept: kept.length }
  const old = path.join(checkout, `${OLD_COPY_PREFIX}${now()}`)
  await excludeOldCopies(options.commonGitDir)
  if (kept.length === 0) {
    await renameRetrying(state, old)
    return { kind: "moved", old, kept: 0 }
  }
  for (const entry of rebuildable) {
    await mkdir(path.dirname(path.join(old, entry)), { recursive: true })
    await renameRetrying(path.join(state, entry), path.join(old, entry))
  }
  return { kind: "moved", old, kept: kept.length }
}

/**
 * Add `OLD_COPY_EXCLUDE` to the repository's `info/exclude` before an old copy appears in the
 * checkout. Untracked, it would show in `git status` and go into the next battle's base.
 */
export async function excludeOldCopies(commonGitDir: string) {
  const file = path.join(commonGitDir, "info", "exclude")
  const current = await readFile(file, "utf8").catch(() => "")
  if (current.split(/\r?\n/).some((line) => line.trim() === OLD_COPY_EXCLUDE)) return
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${OLD_COPY_EXCLUDE}\n`)
}

/** Old copies a migration left in the checkout, still to be deleted. */
export async function oldCopies(checkout: string) {
  const entries = await readdir(checkout).catch(() => [] as string[])
  return entries.filter((name) => name.startsWith(OLD_COPY_PREFIX)).map((name) => path.join(checkout, name))
}

/**
 * How fast a synced tree may be deleted without OneDrive asking the user to confirm. Its
 * personal-account thresholds are `MassDeleteMinFileCount=100` and `MassDeleteMinFolderCount=2`,
 * over a window it does not publish. 50 files every 30 s and one folder every 8 s brought no
 * prompt in testing.
 */
export type DrainPace = {
  readonly filesPerBatch: number
  readonly batchIntervalMs: number
  readonly folderIntervalMs: number
}

export const SYNCED_DRAIN_PACE: DrainPace = { filesPerBatch: 50, batchIntervalMs: 30_000, folderIntervalMs: 8_000 }

export type DrainOptions = {
  readonly pace?: DrainPace
  readonly files: Pick<Win32Files, "attributes" | "setAttributes">
  readonly poll?: Poll
  readonly signal?: AbortSignal
}

export type DrainOutcome = { readonly files: number; readonly folders: number; readonly complete: boolean }

/**
 * Delete a tree OneDrive syncs, a batch at a time: files first, then folders deepest first, each
 * with its ReadOnly bit cleared (OneDrive sets it on folders it tracks, and `rmdir` refuses those).
 * Links are removed, never followed. Nothing is deleted recursively: a folder taken for a file is
 * left in place, where it stops the drain, rather than deleted whole at full speed. Stopping
 * halfway loses nothing: what is left is deleted by the next call on the same tree, after a
 * restart too.
 */
export async function drainTree(root: string, options: DrainOptions): Promise<DrainOutcome> {
  const pace = options.pace ?? SYNCED_DRAIN_PACE
  const poll = options.poll ?? realPoll
  const { files: leaves, folders } = await walk(root)
  let removedFiles = 0
  let removedFolders = 0
  let inBatch = 0
  for (const file of leaves) {
    if (options.signal?.aborted) return { files: removedFiles, folders: removedFolders, complete: false }
    if (inBatch >= pace.filesPerBatch) {
      await poll.sleep(pace.batchIntervalMs)
      inBatch = 0
      if (options.signal?.aborted) return { files: removedFiles, folders: removedFolders, complete: false }
    }
    clearReadOnly(options.files, file)
    // `rmdir` for a link to a folder, which `unlink` refuses; it removes the link, not the target.
    const removed = await unlink(file).then(
      () => true,
      () =>
        rmdir(file).then(
          () => true,
          () => false,
        ),
    )
    if (removed) removedFiles++
    inBatch++
  }
  for (const [index, folder] of folders.entries()) {
    if (options.signal?.aborted) return { files: removedFiles, folders: removedFolders, complete: false }
    if (index > 0 || removedFiles > 0) await poll.sleep(pace.folderIntervalMs)
    if (options.signal?.aborted) return { files: removedFiles, folders: removedFolders, complete: false }
    clearReadOnly(options.files, folder)
    const removed = await rmdir(folder).then(
      () => true,
      () => false,
    )
    if (removed) removedFolders++
  }
  const complete = !(await readdir(root).then(
    () => true,
    () => false,
  ))
  return { files: removedFiles, folders: removedFolders, complete }
}

function clearReadOnly(files: Pick<Win32Files, "attributes" | "setAttributes">, target: string) {
  const attributes = files.attributes(target)
  if (attributes !== undefined && attributes & FILE_ATTRIBUTE_READONLY) {
    files.setAttributes(target, attributes & ~FILE_ATTRIBUTE_READONLY)
  }
}

/**
 * Every file and link under `root`, and every folder deepest first, `root` last. Sorted by `lstat`,
 * not by the entry types `readdir` reports: Bun reports a folder that carries a reparse point as a
 * link, and a synced folder moved into a folder OneDrive has not taken up yet shows its cloud
 * reparse point (a per-entry `moveToFallback`). Taken for links, those were deleted whole.
 */
async function walk(root: string) {
  const files: string[] = []
  const folders: string[] = []
  const visit = async (directory: string) => {
    const names = await readdir(directory).catch(() => undefined)
    if (!names) return
    for (const name of names) {
      const target = path.join(directory, name)
      const stats = await lstat(target).catch(() => undefined)
      if (stats?.isDirectory() && !stats.isSymbolicLink()) await visit(target)
      else files.push(target)
    }
    folders.push(directory)
  }
  await visit(root)
  return { files, folders }
}
