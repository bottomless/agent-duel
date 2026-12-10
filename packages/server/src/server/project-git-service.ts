import { randomUUID } from "node:crypto";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ProjectGitState } from "@getpaseo/protocol/messages";
import { safeDirectoryValue } from "../utils/git-safe-directory.js";
import { runGitCommand } from "../utils/run-git-command.js";

type RunGit = typeof runGitCommand;

const FALLBACK_IDENTITY = { name: "Agent Duel", email: "agent-duel@localhost" };
const FALLBACK_BRANCH = "main";
const INITIAL_COMMIT_MESSAGE = "Initialize project";

const INSTALL_GIT_HINTS: Partial<Record<NodeJS.Platform, string>> = {
  win32:
    "Install Git for Windows from git-scm.com, or with winget install Git.Git, then quit and reopen Agent Duel.",
  // Ubuntu 22.04's own Git is older than battles need; the git-core PPA fixes it, but only on Ubuntu.
  linux:
    "Install Git, for example with sudo apt install git (on Ubuntu 22.04, first sudo add-apt-repository ppa:git-core/ppa) or sudo dnf install git, then retry.",
};

/**
 * Git that cannot be started fails as "spawn git ENOENT", which tells the user nothing to do.
 * Said here the way the engine's battle check says it. A folder that is gone fails the same
 * way, and keeps its own error.
 */
async function explainMissingGit(cause: unknown, directory: string): Promise<unknown> {
  if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return cause;
  if (!(await stat(directory).then(Boolean, () => false))) return cause;
  const install =
    INSTALL_GIT_HINTS[process.platform] ??
    "Install Git, for example with xcode-select --install, then retry.";
  return new Error(`Battles need Git, and Agent Duel couldn't find it. ${install}`);
}

/**
 * Git refused the repository that holds the folder: another user owns it, or its drive records
 * no owner (FAT32, exFAT). The daemon already trusts a repository rooted at the folder it runs
 * in, so this is one Git found above it. The user can trust it, as VS Code and GitHub Desktop
 * offer: `trustProjectRepository`.
 */
export class UntrustedRepositoryError extends Error {
  constructor(
    readonly repository: string,
    reason: string,
  ) {
    super(`Git can't open this folder. ${reason}`.trim());
    this.name = "UntrustedRepositoryError";
  }
}

const OWNERSHIP_REFUSAL = "detected dubious ownership in repository at '";

/**
 * The repository root Git named when it refused, matched against the folder and the folders
 * above it rather than parsed out of the message, since a folder name can hold quotes or line
 * breaks. Git writes it with `/` on Windows, in the case the file system gives.
 */
async function refusedRepository(directory: string, stderr: string): Promise<string | null> {
  if (!stderr.includes(OWNERSHIP_REFUSAL)) return null;
  const windows = process.platform === "win32";
  const haystack = windows ? stderr.toLowerCase() : stderr;
  let candidate = await realpath(directory).catch(() => resolve(directory));
  for (;;) {
    const gitPath = windows ? candidate.replaceAll("\\", "/") : candidate;
    const needle = `${OWNERSHIP_REFUSAL}${gitPath}'`;
    if (haystack.includes(windows ? needle.toLowerCase() : needle)) return gitPath;
    const parent = dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
}

/**
 * Trust the repository Git refused for this folder, the way Git's own message says to: one
 * `safe.directory` entry in the user's global configuration, so their own Git works there too.
 * Only a repository Git named for this folder, never a path the caller chose. Resolves to the
 * trusted repository, or null when Git already opens the folder.
 */
export async function trustProjectRepository(
  directory: string,
  runGit: RunGit = runGitCommand,
): Promise<string | null> {
  let repository: string;
  try {
    await inspectProjectGit(directory, runGit);
    return null;
  } catch (error) {
    if (!(error instanceof UntrustedRepositoryError)) throw error;
    repository = error.repository;
  }
  const listed = await runGit(["config", "--global", "--get-all", "safe.directory"], {
    cwd: directory,
    acceptExitCodes: [0, 1],
  });
  const trusted = new Set(listed.stdout.split(/\r?\n/).map((line) => line.trim()));
  const value = safeDirectoryValue(repository);
  if (!trusted.has(value) && !trusted.has(repository)) {
    await runGit(["config", "--global", "--add", "safe.directory", value], { cwd: directory });
  }
  return repository;
}

/**
 * Exit 128 is any fatal Git error. Only "not a git repository" means no Git, and only when the
 * folder's own `.git` is missing or empty: a broken `.git` gets the same message and may still
 * hold history, which the bootstrap's rollback would delete. Any other error, such as a
 * repository Git refuses to open (another user's, an unknown extension) or a folder inside one,
 * is shown as Git's own. A folder the daemon can't read (macOS privacy settings on Desktop,
 * Documents and Downloads) says how to allow it.
 */
async function notGitOrRefused(directory: string, stderr: string): Promise<"not_git"> {
  const entries = await readdir(directory).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EPERM" && cause.code !== "EACCES") throw cause;
    const fix =
      process.platform === "darwin"
        ? "If it's in Desktop, Documents, Downloads or on an external drive, allow Agent Duel in System Settings > Privacy & Security > Files & Folders (or Full Disk Access), or move the project somewhere else, then retry."
        : "Check that your user can open it, then retry.";
    throw new Error(`Agent Duel can't read this folder. ${fix}`);
  });
  const reason = stderr.trim();
  if (!reason.includes("not a git repository")) {
    const repository = await refusedRepository(directory, reason);
    if (repository) throw new UntrustedRepositoryError(repository, reason);
    throw new Error(`Git can't open this folder. ${reason}`.trim());
  }
  if (!entries.includes(".git")) return "not_git";
  // An empty `.git` holds no history, and `git init` fills it.
  const contents = await readdir(join(directory, ".git")).catch(() => null);
  if (contents?.length === 0) return "not_git";
  throw new Error(`This folder has a .git that Git can't open. ${reason}`.trim());
}

/**
 * Arena needs a real HEAD to freeze a battle base and cut contestant worktrees. A folder
 * inside another repository's work tree reports that repository's state, because that
 * repository is the one Arena would battle on.
 */
export async function inspectProjectGit(
  directory: string,
  runGit: RunGit = runGitCommand,
): Promise<ProjectGitState> {
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], {
    cwd: directory,
    acceptExitCodes: [0, 128],
    // English, so notGitOrRefused can match "not a git repository" whatever the user's locale.
    envOverlay: { LC_ALL: "C" },
  }).catch(async (cause: unknown) => {
    throw await explainMissingGit(cause, directory);
  });
  if (inside.exitCode !== 0) return notGitOrRefused(directory, inside.stderr);
  if (inside.stdout.trim() !== "true") return "not_git";
  const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    cwd: directory,
    acceptExitCodes: [0, 1],
  });
  return head.exitCode === 0 ? "ready" : "no_commit";
}

/**
 * Give an existing folder the first commit Arena needs, leaving its files uncommitted.
 * Resolves true when it changed the folder's Git state.
 */
export async function initializeProjectGit(
  directory: string,
  runGit: RunGit = runGitCommand,
): Promise<boolean> {
  const state = await inspectProjectGit(directory, runGit);
  if (state === "ready") return false;
  if (state === "no_commit") {
    await createInitialCommit(directory, runGit);
    return true;
  }
  try {
    await initializeRepository(directory, runGit);
    return true;
  } catch (error) {
    // Only the repository this call created is removed; the folder and its files stay.
    await rm(resolve(directory, ".git"), { recursive: true, force: true });
    throw error;
  }
}

/**
 * `git init` plus an empty first commit. Callers own rollback of the `.git` it creates.
 * Always a new repository, even inside another work tree, so a new project never commits
 * into its parent's history.
 */
export async function initializeRepository(
  directory: string,
  runGit: RunGit = runGitCommand,
): Promise<void> {
  const configuredBranch = await readGitConfig(runGit, directory, "init.defaultBranch");
  await runGit([...withoutHooks(directory), "init", "--template="], { cwd: directory });
  if (!configuredBranch) {
    // `symbolic-ref` rather than `init --initial-branch`, which needs Git 2.28.
    await runGit(
      [...withoutHooks(directory), "symbolic-ref", "HEAD", `refs/heads/${FALLBACK_BRANCH}`],
      { cwd: directory },
    );
  }
  await createInitialCommit(directory, runGit);
}

// Plumbing on purpose: `commit` would record whatever is staged and run the commit hooks.
// The empty tree comes from a throwaway index, so the real index keeps the user's staged
// files, and `update-ref` with an empty old value refuses if a commit appeared meanwhile.
async function createInitialCommit(directory: string, runGit: RunGit): Promise<void> {
  const emptyIndex = join(tmpdir(), `agent-duel-empty-index-${randomUUID()}`);
  let tree: string;
  try {
    const written = await runGit(["write-tree"], {
      cwd: directory,
      envOverlay: { GIT_INDEX_FILE: emptyIndex },
    });
    tree = written.stdout.trim();
  } finally {
    await rm(emptyIndex, { force: true });
  }
  const identity = await resolveIdentity(runGit, directory);
  const commit = await runGit(
    ["commit-tree", "--no-gpg-sign", "-m", INITIAL_COMMIT_MESSAGE, tree],
    {
      cwd: directory,
      envOverlay: {
        GIT_AUTHOR_NAME: identity.name,
        GIT_AUTHOR_EMAIL: identity.email,
        GIT_COMMITTER_NAME: identity.name,
        GIT_COMMITTER_EMAIL: identity.email,
      },
    },
  );
  await runGit(
    [
      ...withoutHooks(directory),
      "update-ref",
      "-m",
      INITIAL_COMMIT_MESSAGE,
      "HEAD",
      commit.stdout.trim(),
      "",
    ],
    { cwd: directory },
  );
}

// Plumbing still runs the reference-transaction hook when a ref moves. Point hooks at a
// directory that never exists so a global hooksPath cannot veto the bootstrap.
function withoutHooks(directory: string): string[] {
  return ["-c", `core.hooksPath=${resolve(directory, ".git", "agent-duel-no-hooks")}`];
}

async function resolveIdentity(
  runGit: RunGit,
  directory: string,
): Promise<{ name: string; email: string }> {
  const name = await readGitConfig(runGit, directory, "user.name");
  const email = await readGitConfig(runGit, directory, "user.email");
  // A half-configured identity is not the user's; mixing it with the fallback would be neither.
  return name && email ? { name, email } : FALLBACK_IDENTITY;
}

async function readGitConfig(runGit: RunGit, directory: string, key: string): Promise<string> {
  const result = await runGit(["config", "--get", key], {
    cwd: directory,
    acceptExitCodes: [0, 1],
  });
  return result.exitCode === 0 ? result.stdout.trim() : "";
}
