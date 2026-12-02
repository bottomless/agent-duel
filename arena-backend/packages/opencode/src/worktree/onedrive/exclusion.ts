import { readdir } from "fs/promises"
import path from "path"
import { FILE_ATTRIBUTE_PINNED, FILE_ATTRIBUTE_UNPINNED, type PlaceholderState } from "./native"

/**
 * How OneDrive marks an item its ignore rules exclude: both `FILE_ATTRIBUTE_PINNED` and
 * `FILE_ATTRIBUTE_UNPINNED`, which no user action sets together (Explorer shows state 9, "excluded
 * from sync"). An excluded folder read `0x180010`, and every file created in it later `0x180020`.
 */
export const EXCLUDED_ATTRIBUTES = FILE_ATTRIBUTE_PINNED | FILE_ATTRIBUTE_UNPINNED

export function isExcludedAttributes(attributes: number | undefined) {
  return attributes !== undefined && (attributes & EXCLUDED_ATTRIBUTES) === EXCLUDED_ATTRIBUTES
}

export type Poll = {
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
}

export const realPoll: Poll = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
}

/**
 * Wait for OneDrive to mark a folder created a moment ago as excluded. True once it does; false
 * when the time runs out, which means the rule did not take for this folder.
 */
export async function waitForExclusion(
  directory: string,
  attributes: (path: string) => number | undefined,
  options: { readonly timeoutMs?: number; readonly pollMs?: number; readonly poll?: Poll } = {},
) {
  const poll = options.poll ?? realPoll
  const deadline = poll.now() + (options.timeoutMs ?? 15_000)
  for (;;) {
    if (isExcludedAttributes(attributes(directory))) return true
    if (poll.now() >= deadline) return false
    await poll.sleep(options.pollMs ?? 250)
  }
}

/**
 * Wait until OneDrive has processed a rename of a folder it tracks.
 *
 * The renamed folder's `InSyncState` drops to 0 while OneDrive takes the rename in and returns to 1
 * once it has (1.3 to 2 s in testing). A new folder created before that, under the old name, is
 * taken for the renamed one and synced despite the rule. The drop can be missed between two polls,
 * so seeing in-sync after `settleMs` counts as done as well.
 */
export async function waitForRenameProcessed(
  directory: string,
  placeholder: (path: string) => PlaceholderState | undefined,
  options: {
    readonly timeoutMs?: number
    readonly pollMs?: number
    readonly settleMs?: number
    readonly poll?: Poll
  } = {},
) {
  const poll = options.poll ?? realPoll
  const started = poll.now()
  const deadline = started + (options.timeoutMs ?? 30_000)
  const settleMs = options.settleMs ?? 5_000
  let dropped = false
  for (;;) {
    const state = placeholder(directory)
    if (state && state.inSync !== 1) dropped = true
    if (state?.inSync === 1 && (dropped || poll.now() - started >= settleMs)) return true
    if (poll.now() >= deadline) return false
    await poll.sleep(options.pollMs ?? 50)
  }
}

/**
 * Wait until OneDrive has caught up with a tree it tracks: every folder in it in sync, and staying
 * so for `quietMs`. Renaming the tree while OneDrive still works through folders Arena just made
 * or deleted there brings them back, empty, under the old name (seen 2026-12-02). A deleted folder
 * leaves nothing to look at and does not take its parent out of sync, so the quiet time is what
 * covers deletes. Folders only: a battle's worktrees hold too many files to read on every poll.
 */
export async function waitForTreeSettled(
  root: string,
  placeholder: (path: string) => PlaceholderState | undefined,
  options: {
    readonly timeoutMs?: number
    readonly quietMs?: number
    readonly pollMs?: number
    readonly poll?: Poll
  } = {},
) {
  const poll = options.poll ?? realPoll
  const deadline = poll.now() + (options.timeoutMs ?? 60_000)
  const quietMs = options.quietMs ?? 5_000
  let quietSince: number | undefined
  for (;;) {
    const folders = await foldersIn(root)
    const now = poll.now()
    if (folders.every((folder) => placeholder(folder)?.inSync === 1)) {
      quietSince ??= now
      if (now - quietSince >= quietMs) return true
    } else quietSince = undefined
    if (now >= deadline) return false
    await poll.sleep(options.pollMs ?? 1_000)
  }
}

/** `root` and every folder below it. Links are not followed. */
async function foldersIn(root: string) {
  const found = [root]
  for (let index = 0; index < found.length; index++) {
    const directory = found[index]!
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) found.push(path.join(directory, entry.name))
    }
  }
  return found
}
