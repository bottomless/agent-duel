import { appendFile, mkdir, readdir, readFile } from "fs/promises"
import path from "path"
import { renameRetrying } from "@/util/rename-retry"
import { enableFallback } from "./fallback"
import { type PlaceholderState } from "./native"
import { waitForTreeSettled, type Poll } from "./settle"
import { LOCAL_STATE_DIRNAME, OLD_LOCAL_STATE_PREFIX } from "../layout"

/**
 * Moving a checkout's `.agent-duel` that OneDrive already syncs to the fallback, with no prompt.
 *
 * The synced folder is renamed aside once OneDrive has caught up with it, and the renamed copy is
 * left for the user to delete. Agent Duel deleting it brings up OneDrive's mass-delete prompt, at
 * any speed short of one that takes the better part of a day for a copy with `node_modules`.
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
  /** The checkout reads its state from the fallback now; `old`, if any, is the synced copy left behind. */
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
 * Point the checkout at the fallback and rename what Arena kept in its `.agent-duel` aside. With nothing else there the whole folder goes; worktrees the user made with New worktree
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
