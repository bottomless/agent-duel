import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Where a checkout's Agent Duel state lives when OneDrive would not exclude its `.agent-duel`:
 * `%LOCALAPPDATA%\agent-duel\projects\<name>-<hash>\.agent-duel`. The Arena backend decides it
 * and owns the convention (`worktree/onedrive/fallback.ts` there); the daemon reads the same record
 * so a New worktree lands beside the battle pool. Keep the two in step: same root, same hash of
 * the same folded real path, same `checkout` record.
 */
export const FALLBACK_ROOT_ENV = "AGENT_DUEL_FALLBACK_STATE_ROOT";
const CHECKOUT_RECORD = "checkout";
/** The old copies a move left in the checkout, one path a line (`OLD_COPIES_RECORD` there). */
const OLD_COPIES_RECORD = "old-copies";
const LOCAL_STATE_DIRNAME = ".agent-duel";
/**
 * The name the backend gives a OneDrive checkout's synced `.agent-duel` when it moves the state to
 * the fallback (`worktree/onedrive/migration.ts` there), followed by the time of the move.
 */
const OLD_LOCAL_STATE_PREFIX = ".agent-duel-old-";

export function fallbackRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env[FALLBACK_ROOT_ENV];
  if (override) return override;
  if (platform !== "win32" || !env.LOCALAPPDATA) return undefined;
  return path.join(env.LOCALAPPDATA, "agent-duel", "projects");
}

async function checkoutIdentity(checkout: string): Promise<string> {
  const real = await realpath(checkout).catch(() => path.resolve(checkout));
  return process.platform === "win32" ? real.replace(/[\\/]+$/, "").toLowerCase() : real;
}

export async function fallbackProjectDirectory(checkout: string, root: string): Promise<string> {
  const identity = await checkoutIdentity(checkout);
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  const name =
    path
      .basename(identity)
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 32) || "project";
  return path.join(root, `${name}-${hash}`);
}

/** The checkout's fallback state directory when it has one, else undefined. */
export async function fallbackStatePath(
  checkout: string,
  root = fallbackRoot(),
): Promise<string | undefined> {
  if (!root) return undefined;
  const directory = await fallbackProjectDirectory(checkout, root);
  const record = await stat(path.join(directory, CHECKOUT_RECORD)).catch(() => undefined);
  return record ? path.join(directory, LOCAL_STATE_DIRNAME) : undefined;
}

/**
 * The old `.agent-duel` copies the checkouts kept when their state moved to the fallback, still
 * there. Nothing reads them; the user deletes them, since a delete by Agent Duel brings up
 * OneDrive's mass-delete prompt. Only the copies the move recorded beside the `checkout` record:
 * the app offers each for deletion, and a folder of the user's can carry the same name prefix.
 */
export async function oldLocalStateCopiesIn(
  checkouts: readonly string[],
  root = fallbackRoot(),
): Promise<Array<{ projectRoot: string; path: string }>> {
  if (!root) return [];
  const copies: Array<{ projectRoot: string; path: string }> = [];
  for (const projectRoot of checkouts) {
    const directory = await fallbackProjectDirectory(projectRoot, root);
    const recorded = await readFile(path.join(directory, OLD_COPIES_RECORD), "utf8").catch(
      () => "",
    );
    const seen = new Set<string>();
    for (const line of recorded.split(/\r?\n/)) {
      const copy = line.trim();
      // Directly in the checkout, under the move's name: the record is only ever this.
      if (
        !copy ||
        seen.has(copy) ||
        !path.basename(copy).startsWith(OLD_LOCAL_STATE_PREFIX) ||
        !(await sameDirectory(path.dirname(copy), projectRoot))
      ) {
        continue;
      }
      seen.add(copy);
      if (await present(copy)) copies.push({ projectRoot, path: copy });
    }
  }
  return copies;
}

async function sameDirectory(left: string, right: string) {
  return (await checkoutIdentity(left)) === (await checkoutIdentity(right));
}

/** There at all: a synced folder's cloud reparse point can make it read as a link. */
async function present(target: string) {
  return lstat(target).then(
    () => true,
    () => false,
  );
}

/**
 * For a path inside a fallback state directory, the checkout it belongs to and that directory's
 * parent (the prefix before `.agent-duel`); undefined for any other path.
 */
export async function fallbackOwner(
  target: string,
  root = fallbackRoot(),
): Promise<{ checkout: string; prefix: string } | undefined> {
  if (!root) return undefined;
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const project = relative.split(/[\\/]/)[0]!;
  const checkout = await readFile(path.join(root, project, CHECKOUT_RECORD), "utf8").then(
    (text) => text.trim(),
    () => "",
  );
  return checkout ? { checkout, prefix: path.join(root, project) } : undefined;
}
