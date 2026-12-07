import { createHash } from "crypto"
import { existsSync, readFileSync, realpathSync } from "fs"
import { appendFile, mkdir, writeFile } from "fs/promises"
import path from "path"

/**
 * Where a checkout's Agent Duel state goes when it cannot stay inside the checkout: a checkout in
 * OneDrive keeps its worktrees in `%LOCALAPPDATA%\agent-duel\projects\<name>-<hash>\.agent-duel`,
 * which OneDrive never syncs (see `index.ts`).
 *
 * The daemon decides worktree paths from the same place (`packages/server/src/utils/worktree.ts`,
 * `fallbackStatePath`): both read the record on disk, so they agree without asking each other. The
 * path keeps a `.agent-duel` segment, because the sandbox, the transcript rewrite and the app find a
 * worktree's pool by that segment.
 *
 * A checkout is in fallback when its directory holds a `checkout` file naming it. Once in fallback a
 * checkout stays there: nothing moves its state back into OneDrive.
 */
export const FALLBACK_ROOT_ENV = "AGENT_DUEL_FALLBACK_STATE_ROOT"
export const CHECKOUT_RECORD = "checkout"
const LOCAL_STATE_DIRNAME = ".agent-duel"

export function fallbackRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const override = env[FALLBACK_ROOT_ENV]
  if (override) return override
  if (platform !== "win32" || !env.LOCALAPPDATA) return undefined
  return path.join(env.LOCALAPPDATA, "agent-duel", "projects")
}

const resolved = new Map<string, string>()

/** The checkout's real path, folded the way Windows compares paths. Cached per spelling. */
export function checkoutIdentity(checkout: string) {
  const cached = resolved.get(checkout)
  if (cached) return cached
  let real: string
  try {
    real = realpathSync.native(checkout)
  } catch {
    real = path.resolve(checkout)
  }
  const identity = process.platform === "win32" ? real.replace(/[\\/]+$/, "").toLowerCase() : real
  resolved.set(checkout, identity)
  return identity
}

/** `<root>\<name>-<hash>`: the name for a person reading the folder, the hash for uniqueness. */
export function fallbackProjectDirectory(checkout: string, root: string) {
  const identity = checkoutIdentity(checkout)
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12)
  const name =
    path
      .basename(identity)
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 32) || "project"
  return path.join(root, `${name}-${hash}`)
}

const enabled = new Map<string, string>()

/**
 * The fallback state directory when the checkout uses one, else undefined. Synchronous and cheap,
 * since every worktree path goes through it: a remembered answer, or one `stat` off the cache.
 */
export function fallbackStatePath(checkout: string, root = fallbackRoot()) {
  if (!root) return undefined
  const identity = checkoutIdentity(checkout)
  const known = enabled.get(`${root}\0${identity}`)
  if (known) return known
  const directory = fallbackProjectDirectory(checkout, root)
  if (!existsSync(path.join(directory, CHECKOUT_RECORD))) return undefined
  const state = path.join(directory, LOCAL_STATE_DIRNAME)
  enabled.set(`${root}\0${identity}`, state)
  return state
}

/**
 * The old copies a move left in the checkout, one path a line, beside the `checkout` record. The
 * daemon lists these for the app to offer for deletion (`oldLocalStateCopiesIn` in
 * `packages/server/src/utils/local-state-fallback.ts`), never a folder found by its name: a
 * folder of the user's can carry the same prefix.
 */
export const OLD_COPIES_RECORD = "old-copies"

/** Add `old` to the checkout's `OLD_COPIES_RECORD`, before the move renames anything there. */
export async function recordOldCopy(checkout: string, old: string, root = fallbackRoot()) {
  if (!root) throw new Error("No fallback directory on this platform")
  const directory = fallbackProjectDirectory(checkout, root)
  await mkdir(directory, { recursive: true })
  await appendFile(path.join(directory, OLD_COPIES_RECORD), `${old}\n`, "utf8")
}

/** Move the checkout's future state to the fallback directory and return its path. */
export async function enableFallback(checkout: string, root = fallbackRoot()) {
  if (!root) throw new Error("No fallback directory on this platform")
  const directory = fallbackProjectDirectory(checkout, root)
  const state = path.join(directory, LOCAL_STATE_DIRNAME)
  await mkdir(state, { recursive: true })
  await writeFile(path.join(directory, CHECKOUT_RECORD), `${realOrResolved(checkout)}\n`, "utf8")
  enabled.set(`${root}\0${checkoutIdentity(checkout)}`, state)
  return state
}

/**
 * The checkout a fallback state directory belongs to, from a path at or below
 * `<root>\<name>-<hash>`; undefined for any other path.
 */
export function checkoutOfFallbackPath(target: string, root = fallbackRoot()) {
  if (!root) return undefined
  const relative = path.relative(root, target)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined
  const project = relative.split(/[\\/]/)[0]!
  try {
    return readFileSync(path.join(root, project, CHECKOUT_RECORD), "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

function realOrResolved(checkout: string) {
  try {
    return realpathSync.native(checkout)
  } catch {
    return path.resolve(checkout)
  }
}

/** Forget the remembered fallback for a checkout whose state was deleted (`orphans.ts`). */
export function forgetFallback(checkout: string) {
  const identity = checkoutIdentity(checkout)
  for (const key of enabled.keys()) if (key.endsWith(`\0${identity}`)) enabled.delete(key)
}

/** Forget cached answers; for tests that move the fallback root between cases. */
export function resetFallbackCache() {
  resolved.clear()
  enabled.clear()
}
