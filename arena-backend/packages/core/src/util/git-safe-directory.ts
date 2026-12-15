import { realpathSync } from "fs"
import path from "path"

/**
 * Git refuses a repository whose files another user owns ("detected dubious ownership"), and a
 * drive that records no owner at all (FAT32 and exFAT, often an external or second drive on
 * Windows) fails that check for every repository on it. A project there could not start a battle:
 * the contestant's host repository and worktree are on the same drive, and git refused both.
 *
 * Git takes `safe.directory` only from protected config: system, global, or the command line. It
 * matches the value against the root of the repository it found (the working tree, or the git
 * directory of a bare one), exactly. A `<dir>/*` prefix needs git 2.46 and battles run on 2.39, so
 * each command names its own directory instead. That trusts the repository rooted where the engine
 * runs git: the user's project, or a host repository or worktree the engine made. A repository
 * that git finds by walking up from `cwd` is still checked, which is the case the protection is for,
 * and project discovery passes no directory for a `.git` it found above the folder the user opened.
 * A command that names its repository with `--git-dir` is not checked at all.
 */
export function safeDirectory(cwd: string | undefined): string[] {
  if (!cwd) return []
  return ["-c", `safe.directory=${gitPath(cwd)}`]
}

/**
 * The same trust for git commands a shell runs, which the engine does not build: config entries
 * from `GIT_CONFIG_COUNT` count as the command line. Appended after any the environment already
 * holds, so those keep their meaning.
 */
export function safeDirectoryEnv(directory: string, env: Record<string, string | undefined>) {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10)
  const index = Number.isSafeInteger(count) && count > 0 ? count : 0
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "safe.directory",
    [`GIT_CONFIG_VALUE_${index}`]: gitPath(directory),
  }
}

/**
 * The path as git compares it before 2.46, which matched the value as written: resolved through
 * links, as git resolves the repository it found.
 */
function gitPath(directory: string) {
  return safeDirectoryValue(realpath(path.resolve(directory)))
}

/**
 * On Windows git writes paths with `/`. A network path (`\\server\share`, `\\wsl.localhost\...`)
 * then starts with `//`, which some Git for Windows versions read as a path inside Git's own install
 * folder, so it gets the `%(prefix)/` form that git's own message gives for such a path.
 */
export function safeDirectoryValue(directory: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32") return directory
  const value = directory.replaceAll("\\", "/")
  return value.startsWith("//") ? `%(prefix)/${value}` : value
}

function realpath(directory: string) {
  try {
    return realpathSync.native(directory)
  } catch {
    return directory
  }
}
