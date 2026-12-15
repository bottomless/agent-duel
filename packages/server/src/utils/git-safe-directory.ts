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
  return ["-c", `safe.directory=${safeDirectoryValue(path.resolve(cwd))}`];
}

/**
 * The `safe.directory` value for a directory, written as git compares it. On Windows git writes
 * paths with `/`. A network path (`\\server\share`, `\\wsl.localhost\...`) then starts with `//`,
 * which some Git for Windows versions read as a path inside Git's own install folder, so it gets
 * the `%(prefix)/` form that git's own message gives for such a path.
 */
export function safeDirectoryValue(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return directory;
  const value = directory.replaceAll("\\", "/");
  return value.startsWith("//") ? `%(prefix)/${value}` : value;
}
