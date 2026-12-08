import { readdir } from "fs/promises"
import path from "path"
import type { PlaceholderState } from "./native"

export type Poll = {
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
}

export const realPoll: Poll = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
}

/**
 * Wait until OneDrive has caught up with a tree it tracks: every folder in it in sync, and staying
 * so for `quietMs`. Renaming the tree while OneDrive still works through folders Arena just made
 * or deleted there brings them back, empty, under the old name (seen 2026-12-02). A deleted folder
 * leaves nothing to look at and does not take its parent out of sync, so the quiet time is what
 * covers deletes. Folders only: a battle's worktrees hold too many files to read on every poll.
 *
 * A walk stops at the first folder not in sync, and the next waits at least as long as the last
 * walk took: a `.agent-duel` with a few chats' `node_modules` holds tens of thousands of folders.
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
    const started = poll.now()
    const inSync = await treeInSync(root, placeholder)
    const now = poll.now()
    if (inSync) {
      quietSince ??= now
      if (now - quietSince >= quietMs) return true
    } else quietSince = undefined
    if (now >= deadline) return false
    await poll.sleep(Math.max(options.pollMs ?? 1_000, now - started))
  }
}

/** Whether `root` and every folder below it are in sync. Links are not followed. */
async function treeInSync(root: string, placeholder: (path: string) => PlaceholderState | undefined) {
  const pending = [root]
  for (let index = 0; index < pending.length; index++) {
    const directory = pending[index]!
    if (placeholder(directory)?.inSync !== 1) return false
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path.join(directory, entry.name))
    }
  }
  return true
}
