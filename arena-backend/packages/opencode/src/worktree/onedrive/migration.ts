import { appendFile, lstat, mkdir, readdir, readFile, rm, rmdir } from "fs/promises"
import path from "path"
import { renameRetrying } from "@/util/rename-retry"
import {
  isExcludedAttributes,
  waitForExclusion,
  waitForRenameProcessed,
  waitForTreeSettled,
  type Poll,
  realPoll,
} from "./exclusion"
import { FILE_ATTRIBUTE_READONLY, type PlaceholderState } from "./native"
import { LOCAL_STATE_DIRNAME, OLD_LOCAL_STATE_PREFIX } from "../layout"

/**
 * Moving a checkout's `.agent-duel` that OneDrive already syncs out of sync, with no prompt.
 *
 * The ignore rule only catches folders created after it loads; a synced `.agent-duel` stays synced,
 * and so does a synced folder renamed to that name. Tested by hand (2026-12-02): rename the synced
 * folder away, wait until OneDrive has taken the rename in, create a new `.agent-duel` (excluded),
 * then delete the renamed copy a little at a time. Created before the rename was processed, the new
 * folder synced; deleted all at once, the old copy brings up OneDrive's mass-delete prompt.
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

export type SwapOutcome =
  | { readonly kind: "swapped"; readonly old: string }
  /** The new folder synced: the rule does not take here. `old` still holds the previous state. */
  | { readonly kind: "not-excluded"; readonly old: string }
  /** Nothing changed on disk. */
  | { readonly kind: "postponed"; readonly reason: string }

export type SwapOptions = {
  readonly files: Win32Files
  readonly poll?: Poll
  readonly now?: () => number
  readonly settleTimeoutMs?: number
  readonly renameTimeoutMs?: number
  readonly exclusionTimeoutMs?: number
}

/**
 * Rename the synced `.agent-duel` away and create an excluded one in its place. The caller has
 * already released everything Arena kept there and holds the repository's lock.
 */
export async function swapLocalState(checkout: string, options: SwapOptions): Promise<SwapOutcome> {
  const current = path.join(checkout, LOCAL_STATE_DIRNAME)
  const now = options.now ?? Date.now
  if (!(await lstat(current).catch(() => undefined))) return { kind: "postponed", reason: `${current} is missing` }
  const settled = await waitForTreeSettled(current, options.files.placeholder, {
    poll: options.poll,
    timeoutMs: options.settleTimeoutMs,
  })
  if (!settled) return { kind: "postponed", reason: "OneDrive is still syncing changes in it" }
  const old = path.join(checkout, `${OLD_COPY_PREFIX}${now()}`)
  try {
    await renameRetrying(current, old)
  } catch (error) {
    // A process working inside the folder holds it on Windows.
    return { kind: "postponed", reason: `could not rename ${current}: ${message(error)}` }
  }
  const processed = await waitForRenameProcessed(old, options.files.placeholder, {
    poll: options.poll,
    timeoutMs: options.renameTimeoutMs,
  })
  if (!processed) {
    await renameRetrying(old, current).catch(() => undefined)
    return { kind: "postponed", reason: "OneDrive did not process the rename" }
  }
  for (let attempt = 1; !(await createFolder(current)); attempt++) {
    // OneDrive put the old name back: folders it had not caught up with return, empty.
    if (isExcludedAttributes(options.files.attributes(current))) {
      await emptyExcluded(current)
      return { kind: "swapped", old }
    }
    if (attempt > 2) return { kind: "not-excluded", old }
    // Synced again, so it goes the way of the first copy. Old copies are found by their prefix.
    const again = path.join(checkout, `${OLD_COPY_PREFIX}${now()}-${attempt}`)
    await renameRetrying(current, again)
    await waitForRenameProcessed(again, options.files.placeholder, {
      poll: options.poll,
      timeoutMs: options.renameTimeoutMs,
    })
  }
  const excluded = await waitForExclusion(current, options.files.attributes, {
    poll: options.poll,
    timeoutMs: options.exclusionTimeoutMs,
  })
  if (!excluded) {
    await rmdir(current).catch(() => undefined)
    return { kind: "not-excluded", old }
  }
  // Whatever OneDrive brought back into the new folder before marking it is excluded with it.
  await emptyExcluded(current)
  return { kind: "swapped", old }
}

/** False when something already has the name. */
async function createFolder(directory: string) {
  return mkdir(directory).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return false
      throw error
    },
  )
}

/** Empty a folder OneDrive excludes; the caller holds the repository's lock, so it is all leftovers. */
async function emptyExcluded(directory: string) {
  for (const entry of await readdir(directory)) await removeExcludedTree(path.join(directory, entry))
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
 * Links are removed, never followed. Stopping halfway loses nothing: what is left is deleted by
 * the next call on the same tree, after a restart too.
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
    await rm(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined)
    removedFiles++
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

/** Every file and link under `root`, and every folder deepest first, `root` last. */
async function walk(root: string) {
  const files: string[] = []
  const folders: string[] = []
  const visit = async (directory: string) => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
    if (!entries) return
    for (const entry of entries) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(target)
      else files.push(target)
    }
    folders.push(directory)
  }
  await visit(root)
  return { files, folders }
}

const REMOVE_ATTEMPTS = 20
const REMOVE_RETRY_MS = 250

/**
 * Delete a tree OneDrive does not sync, at full speed: nothing of it reaches the cloud.
 *
 * Repeated until the tree is gone. Bun's recursive `rm` resolves with most of the tree still there
 * when another delete runs in it at the same time, as a retired spare's background delete does
 * while an Undo empties the pool, and it throws on a busy file at once, ignoring `maxRetries`. An
 * Undo that took the early return for done removed the rule with the rest still in the checkout.
 */
export async function removeExcludedTree(target: string) {
  for (let attempt = 1; ; attempt++) {
    const failure = await rm(target, { recursive: true, force: true }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    const left = await lstat(target).then(
      () => true,
      () => false,
    )
    if (!left) return
    if (attempt >= REMOVE_ATTEMPTS) throw failure ?? new Error(`Could not delete ${target}`)
    await realPoll.sleep(REMOVE_RETRY_MS)
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
