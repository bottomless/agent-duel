import path from "node:path";

/**
 * A drive that records no file owner (FAT32, exFAT) fails git's ownership check for every
 * repository on it ("detected dubious ownership"), so the daemon could not even read the state of
 * a project there. Same rule as the battle engine: trust only the repository rooted at the folder
 * git runs in. A repository git finds above that folder is still checked. `safe.directory` counts
 * only from protected config, which includes the command line.
 *
 * Unlike the engine this does not resolve links (no synchronous IO on the daemon), so a project
 * opened through a link is still refused, as before.
 */
export function gitSafeDirectoryArgs(cwd: string | undefined): string[] {
  if (!cwd) return [];
  const resolved = path.resolve(cwd);
  // Git writes the path with `/` on Windows.
  const value = process.platform === "win32" ? resolved.replaceAll("\\", "/") : resolved;
  return ["-c", `safe.directory=${value}`];
}
