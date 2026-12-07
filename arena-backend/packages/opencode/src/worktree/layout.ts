/**
 * Where an isolated worktree and the repository that owns it sit on disk.
 *
 * Its own module because both the worktree service that builds this layout and the Arena
 * code that has to keep the checkout blind to it need the same answer, and neither should
 * have to import the other's service to get it.
 */

import { fallbackStatePath } from "./onedrive/fallback"

/** The directory a checkout keeps Agent Duel's state in. Excluded from the checkout. */
export const LOCAL_STATE_DIRNAME = ".agent-duel"

/**
 * A `.agent-duel` OneDrive synced, renamed away when its state moved to the fallback
 * (`onedrive/migration.ts`), as `.agent-duel-old-<ms>`. It sits in the checkout until the user
 * deletes it, so git and the ignored-content copy have to skip it like the state itself, and
 * contestants must not reach it: it holds earlier battles' worktrees, the losers' included. The
 * daemon lists only the copies the move recorded (`OLD_COPIES_RECORD` in `onedrive/fallback.ts`),
 * never a folder by its name.
 */
export const OLD_LOCAL_STATE_PREFIX = ".agent-duel-old-"
const OLD_LOCAL_STATE_NAME = /^\.agent-duel-old-\d+$/

/** Whether a checkout-relative path (`/`-separated) is Agent Duel's state or an old copy of it. */
export function isLocalStateEntry(relative: string) {
  const top = relative.split("/")[0]!
  return top === LOCAL_STATE_DIRNAME || OLD_LOCAL_STATE_NAME.test(top)
}

/**
 * A permission pattern for every old copy in the checkout, present or to come: a contestant
 * sandbox lists it with the state directories it blocks.
 */
export function oldLocalStatePattern(checkout: string) {
  return `${checkout}/${OLD_LOCAL_STATE_PREFIX}*`
}

/**
 * Isolated worktrees live inside the checkout they were built from, not in the daemon's
 * data directory. Deleting the checkout is then the whole cleanup: nothing a battle built
 * outlives the repository it ran against.
 *
 * The one exception is a Windows checkout in OneDrive whose `.agent-duel` OneDrive would not
 * exclude: its state lives under `%LOCALAPPDATA%` instead (`onedrive/fallback.ts`), still in a
 * directory called `.agent-duel`, and is deleted a week after the checkout goes
 * (`onedrive/orphans.ts`). Never derive the state directory from the checkout by hand.
 */
export function localStatePath(checkout: string) {
  return fallbackStatePath(checkout) ?? `${checkout}/${LOCAL_STATE_DIRNAME}`
}

/** The state directory inside the checkout, wherever the state lives now. */
export function checkoutStatePath(checkout: string) {
  return `${checkout}/${LOCAL_STATE_DIRNAME}`
}

export function isolatedRoot(checkout: string) {
  return `${localStatePath(checkout)}/worktrees`
}

/**
 * The bare repository that owns an isolated worktree, beside the tree it serves.
 *
 * One definition, because both the code that creates the repository and the code that
 * later removes the worktree have to arrive at the same path from the directory alone.
 */
export function hostRepoPath(directory: string) {
  return `${directory}.git`
}

/**
 * Ref namespaces that are Arena's own bookkeeping in the checkout: battle results, the side
 * branches of older turns, and a host's start-of-turn ref snapshot.
 *
 * None of them reach a contestant host. The battle refs keep every earlier turn's results,
 * the losing sides' work included. The host's copied objects still hold them; without the refs
 * they only stay out of the history a contestant browses.
 */
export const PRIVATE_REF_PREFIXES = ["refs/battles/", "refs/heads/agent-duel/", "refs/agent-duel/"] as const
