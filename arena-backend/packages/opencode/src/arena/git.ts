import { originTarget } from "./winner-push"
import type { ComparisonFileFact } from "./comparison-evidence"
import { Cause, Effect, Exit, Semaphore, Stream } from "effect"
import { randomUUID } from "crypto"
import { spawn } from "child_process"
import {
  access,
  constants,
  copyFile,
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from "fs/promises"
import { tmpdir } from "os"
import { pathToFileURL } from "node:url"
import { basename, dirname, join, relative, resolve, sep } from "path"
import { Git } from "@/git"
import { safeDirectory } from "@opencode/core/util/git-safe-directory"
import { FSUtil } from "@opencode/util/fs-util"
import { ensureLocalStateExcluded } from "@/worktree/local-state-exclude"
import { PRIVATE_REF_PREFIXES } from "@/worktree/layout"
import { ArenaGitCorruption } from "./git-corruption"
import { processDirectories } from "./process-directories"
import { identicalNumberedCopies } from "./sync-conflict-copy"
import { chatSlug, SIDE_FILES_DELETED_MESSAGE } from "./domain"
import type { TurnDocument } from "./records"
import type { RefChange, RefOutcome } from "./ref-types"
import type { AgentMove, BranchAction, RefNamespace, RefObservation, YourMove } from "./branch-review"

export type { RefChange, RefOutcome } from "./ref-types"

export type Side = "a" | "b"

export type DiffStat = {
  readonly file: string
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

export type FinalizeInput = {
  readonly worktree: string
  readonly baseSHA: string
  /** Frozen canonical HEAD. Use this when `baseSHA` is a hidden dirty-tree evidence commit. */
  readonly frozenHead?: string
  /** Canonical repository holding the frozen base and admitted result refs, when isolated from `worktree`. */
  readonly canonical?: string
  /** Canonical ref anchoring `baseSHA` (and its parent `frozenHead`). */
  readonly baseRef?: string
  readonly permanentRef: string
  /**
   * The index tree the side started with; `baseSHA` when absent, as for a checkout that was clean. It
   * tells a file the developer left with unstaged edits from one the side staged, when the file
   * cannot be read any more.
   */
  readonly baseIndexTree?: string
  /** Previous result admitted to this pre-vote side ref, when continuing a completed run. */
  readonly expectedPermanentCommit?: string
  /** Previous admitted index tree for the same continuing run. */
  readonly expectedFinalIndexTree?: string
  /** Optional side ref used by callers that retain the contestant's real commit tip. */
  readonly agentCommitRef?: string
  /** Deprecated compatibility flag; real commits are never rewritten to a wrapper parent. */
  readonly forceBaseParent?: boolean
  /** The branch the side's checkout started on; absent when it started detached. */
  readonly battleBranch?: string
}

export type FinalizedResult = {
  readonly rawHead: string
  readonly branch?: string
  readonly statusBefore: string
  readonly statusAfter: string
  readonly wrapperCreated: boolean
  readonly finalCommit: string
  readonly finalTree: string
  /** The contestant's real commit tip, when at least one commit was made. */
  readonly agentCommit?: string
  /** Ordered real commits after the frozen base (oldest first). */
  readonly agentCommits: readonly string[]
  /** Alias retained for callers that describe this as a commit chain. */
  readonly commitChain: readonly string[]
  /** Index tree at finalization, before any archival snapshot index is used. */
  readonly finalIndexTree: string
  /** Private ref that makes `finalIndexTree` transferable from an isolated repository. */
  readonly finalIndexRef: string
  /**
   * The files a merge, rebase or cherry-pick the side left open still has in conflict. The result
   * holds them as they are on disk, and `finalIndexTree` as HEAD has them.
   */
  readonly unmergedPaths: readonly string[]
  /** The Git operation the side left unfinished, also once its conflicts are staged. */
  readonly openOperation?: string
  /** What the system refused to read, files and folders. The result holds an older version of them or none. */
  readonly leftOutPaths: readonly string[]
  /** True only when the contestant has no residual index/worktree/untracked state. */
  readonly fullyCommitted: boolean
  /** Whether the contestant's real HEAD descends from the frozen head. */
  readonly baseIsAncestor: boolean
  /**
   * The commit the side's changes are measured from: the base, or, for a side that moved to another
   * branch whose history leaves the base's, the commit where the two histories meet, carrying the
   * developer's uncommitted work when the base had some.
   */
  readonly changesFrom: string
  /** Private ref that keeps a `changesFrom` the engine made, and lets an isolated host's copy be imported. */
  readonly changesFromRef?: string
  readonly permanentRef: string
  /** Line counts from `changesFrom` to `finalCommit`. */
  readonly diff: readonly DiffStat[]
}

export type ApplyInput = {
  readonly canonical: string
  readonly expectedBaseSHA: string
  readonly expectedBranch?: string
  readonly resultCommit: string
  readonly selectedRef?: string
}

export type SnapshotBaseInput = {
  readonly canonical: string
  readonly permanentRef?: string
  /**
   * For a contestant's worktree rather than the developer's checkout: the side's saved result. An open
   * merge is then read as `finalize` read it. Anything unreadable, or in conflict only since the save,
   * fails the snapshot: it can be newer than the result, and the caller deletes the worktree when the
   * two agree.
   */
  readonly sideResult?: { readonly tree: string; readonly unmergedPaths?: readonly string[] }
}

export type SnapshotBase = {
  readonly root: string
  readonly commonGitDir: string
  readonly canonicalHead: string
  /** The real canonical commit contestants must retain as their commit parent. */
  readonly frozenHead: string
  readonly branch?: string
  readonly clean: boolean
  readonly baseCommit: string
  readonly baseTree: string
  readonly indexTree: string
  readonly permanentRef?: string
}

export type ApplySnapshotInput = {
  readonly canonical: string
  readonly expectedCanonicalHead: string
  readonly expectedBranch?: string
  readonly expectedBaseCommit: string
  readonly expectedBaseTree: string
  readonly expectedIndexTree: string
  readonly resultCommit: string
  readonly selectedRef?: string
}

export type ApplyResult = {
  readonly previousHead: string
  readonly resultingHead: string
  readonly branch?: string
  readonly conflicts?: readonly string[]
}

/** State left behind while a selected result is being promoted. */
export type PromotionPreparation = {
  readonly previousHead: string
  readonly branch?: string
  readonly safetyRef: string
  readonly safetyIndexRef: string
  readonly conflicts: readonly string[]
}

export type PromotionApplyResult = {
  readonly resultingHead: string
  readonly conflicts: readonly string[]
}

export type PromoteWinnerStateInput = {
  readonly canonical: string
  readonly expectedBranch?: string
  readonly expectedDetached?: boolean
  /**
   * Branch the winner ended on when it differs from the public branch. A name that does not
   * exist in the canonical repository is created; an existing one moves as `checkoutAction` says.
   */
  readonly targetBranch?: string
  readonly frozenHead: string
  readonly baseWorkingTree: string
  readonly baseIndexTree: string
  readonly resultCommit: string
  readonly finalIndexTree: string
  readonly safetyRef: string
  /** Keep recovery refs until the service persists the promotion result. */
  readonly retainSafetyRef?: boolean
  /**
   * What happens to the branch the checkout ends on, decided by the review. The values are the
   * ones the decision was made on: `yours` is that branch's tip in the checkout, `agent` the
   * winner's. Without it the winner made no commits there, and only its files are applied.
   */
  readonly checkoutAction?: {
    readonly action: BranchAction
    readonly start?: string
    readonly agent: string
  }
  /** Worktrees the developer agreed to take `targetBranch` from; each is detached at its commit. */
  readonly takeTargetFrom?: readonly string[]
  /**
   * The developer's answer for the files where the winner meets their own work. `agent` gives
   * those files the winner's version and leaves the developer's edits to them on the safety refs;
   * `yours` keeps the files exactly as the developer has them and drops the winner's change there.
   * Every other file merges as usual.
   */
  readonly publicChoice?: PublicChoice
  /**
   * Write the winner's conflicts with the battle start between the two sides (zdiff3), whatever
   * the checkout's merge.conflictStyle. A winner moved to another branch shows the old branch's
   * lines on its side too; the base section shows they were there before the battle.
   */
  readonly baseMarkers?: boolean
  /** Compute the result and report what it would conflict on or lose, writing nothing. */
  readonly dryRun?: boolean
}

export type PublicChoice = { readonly action: "agent" | "yours"; readonly paths: readonly string[] }

export type PromoteWinnerStateResult = {
  readonly resultingHead: string
  readonly conflicts: readonly string[]
  /** The conflicts that involve the developer's uncommitted edits. */
  readonly publicConflicts: readonly string[]
  /** Developer edits the result would not carry. Only a dry run returns any; a write fails instead. */
  readonly atRisk: readonly string[]
  readonly safetyRef: string
}

export type CanonicalState = {
  readonly root: string
  readonly commonGitDir: string
  readonly head: string
  readonly branch?: string
  readonly detached: boolean
  // Absent for an unmerged index or when read-only inspection skips writing tree objects.
  readonly indexTree?: string
  readonly conflicts: readonly string[]
}

// A run of lines retained from one side's file, 1-based. Present only when the file was
// too big to send whole and the comparison kept windows around the changed regions.
export type FileRegion = {
  readonly start: number
  readonly lines: number
}

export type FileContent = {
  readonly content: string
  readonly truncated: boolean
  readonly missing: boolean
  // Absent means `content` is the whole file. Present means it is the retained regions
  // joined in order, and every side of the same file carries the same number of them.
  readonly regions?: readonly FileRegion[]
  // Lines in the whole file, sent with regions so the reader can be told about the part
  // after the last window as well as the parts between them.
  readonly lines?: number
}

// One row per file touched by either contestant, carrying its content at all three
// revisions so the UI can render a base-centered three-way comparison (Agent A left,
// base center, Agent B right) instead of two unrelated two-way patches.
export type ThreeWayFile = {
  readonly file: string
  readonly binary: boolean
  readonly additionsA: number
  readonly deletionsA: number
  readonly additionsB: number
  readonly deletionsB: number
  readonly base?: FileContent
  readonly a?: FileContent
  readonly b?: FileContent
}

export type BattleRefs = {
  readonly base: string
  readonly a: string
  readonly b: string
  readonly selected: string
}

export type SideBranchInput = {
  readonly repository: string
  readonly branch: string
  readonly baseCommit: string
  /** Existing registered worktree to attach. Omit when only resetting the branch. */
  readonly worktree?: string
}

export type SideBranchResult = {
  readonly branch: string
  readonly baseCommit: string
  readonly worktree?: string
}

export type WorktreeAttachment = {
  readonly worktree: string
  readonly branch?: string
  readonly head: string
  readonly tree: string
}

export type PrepareContestantStateInput = {
  readonly worktree: string
  readonly frozenHead: string
  readonly indexTree: string
  readonly workingTree: string
}

export type PreparedContestantState = {
  readonly worktree: string
  readonly head: string
  readonly branch?: string
  readonly indexTree: string
  readonly workingTree: string
}

export type VerifyContestantStateInput = {
  /** Root of a linked worktree of a contestant host. */
  readonly worktree: string
  readonly frozenHead: string
  /** Branch HEAD must be attached to. Absent means HEAD is detached at `frozenHead`. */
  readonly branch?: string
  readonly indexTree: string
  readonly workingTree: string
}

export type SyncContestantStateInput = VerifyContestantStateInput & {
  /**
   * Rewrite every tracked file, not only the ones whose stat data says they changed. An unchanged
   * blob is never smudged again, so a change to what shapes checked-out content (attributes, eol
   * or filter config) only reaches a kept worktree this way.
   */
  readonly forceCheckout?: boolean
}

export type SyncedContestantState = {
  readonly worktree: string
  readonly branch?: string
  readonly head: string
  /** The kept index carried per-entry flags, would not load, or `forceCheckout` was set. */
  readonly indexRebuilt: boolean
  readonly cleanPasses: number
  readonly caseFixes: number
  readonly nestedGitRemoved: number
  readonly gitlinksEmptied: number
  /** FIFOs, sockets and device nodes, which git neither tracks nor cleans. */
  readonly specialFilesRemoved: number
}

export type VerifiedContestantState = {
  readonly worktree: string
  readonly branch?: string
  readonly head: string
}

// How the two contestants' work on one file relates, decided by git's three-way merge of
// A and B over the frozen base rather than by any line heuristic on the client:
// `diverging` is a merge conflict (same region, different content), `compatible` merged
// cleanly (both touched it, different regions), `identical` is the same result on both
// sides, and `only_a`/`only_b` means the other side left the file alone.
export type DivergenceStatus = "identical" | "only_a" | "only_b" | "compatible" | "diverging" | "binary"

/** One file either contestant changed: what each did to it and git's status for the pair. */
export type ComparisonFile = {
  readonly file: string
  readonly binary: boolean
  readonly additionsA: number
  readonly deletionsA: number
  readonly additionsB: number
  readonly deletionsB: number
  readonly status: DivergenceStatus
}

/**
 * Every file either contestant changed, in path order, without contents. The Changes list names
 * them all; `readComparisonFile` reads one file's contents when its diff opens.
 */
export type ComparisonFiles = {
  readonly baseTree: string
  readonly aTree: string
  readonly bTree: string
  readonly files: readonly ComparisonFile[]
}

export type ComparisonEvidence = ComparisonFiles & {
  readonly fileFacts: readonly ComparisonFileFact[]
  readonly baseToA: string
  readonly baseToATruncated: boolean
  readonly baseToB: string
  readonly baseToBTruncated: boolean
  readonly patch: string
  readonly truncated: boolean
}

export type DivergenceFile = {
  readonly file: string
  readonly status: DivergenceStatus
  // The file as merge-tree wrote it -- both sides' clean edits applied, conflicts left as
  // zdiff3 blocks -- only for compatible and diverging files small enough to send whole.
  readonly merged?: FileContent
}

/** One file's contents at the base and on each side, for the diff under its Changes row. */
export type ComparisonFileDiff = {
  readonly file: ThreeWayFile
  readonly divergence: DivergenceFile
}

/**
 * The snapshotBase refusal that means the trunk index is unmerged, not that the checkout is gone.
 * Callers branch on it to refuse one battle instead of blocking the whole chat.
 */
export const TRUNK_CONFLICT_OPERATION = "verify_trunk_conflicts"

export class OperationError extends Error {
  readonly operation: string
  // The paths the failure is about, carried so a caller can persist them without inspecting the
  // checkout again and racing whatever changed it. TRUNK_CONFLICT_OPERATION sets the unmerged
  // ones; `PublicEditsAtRiskError` narrows this to the edits it refused to risk.
  readonly paths?: readonly string[]

  constructor(operation: string, message: string, paths?: readonly string[]) {
    super(message)
    this.name = "ArenaGitOperationError"
    this.operation = operation
    if (paths) this.paths = paths
  }
}

/** Git failed without naming a reason, as when something ends it. It refused nothing, so another try can work. */
class UnexplainedGitError extends OperationError {}

/** Windows refused to read `paths`, relative to the worktree, because other programs have them open. */
export class FilesInUseError extends OperationError {
  override readonly paths: readonly string[]

  constructor(operation: string, message: string, paths: readonly string[]) {
    super(operation, message, paths)
    this.paths = paths
  }
}

/**
 * The promotion stopped before it touched the checkout because a developer edit would not have
 * survived the merge. `paths` names the files; the message tells the developer what to do.
 */
export class PublicEditsAtRiskError extends OperationError {
  override readonly paths: readonly string[]

  constructor(paths: readonly string[], message: string) {
    super("verify_public_edits_survive", message, paths)
    this.name = "ArenaGitPublicEditsAtRiskError"
    this.paths = paths
  }
}

// The battle's merges run `merge-tree --write-tree` (git 2.38), and contestant setup runs
// `symbolic-ref --no-recurse` (2.39). Many Macs still run Apple's git 2.39 from older Command Line
// Tools, so the engine must not use a newer git option (merge-tree's `--merge-base` is 2.40)
// without raising this floor.
const MIN_BATTLE_GIT = { major: 2, minor: 39 }

/**
 * Refuses a battle before it starts when the git on PATH cannot run its merges, with the step that
 * fixes it, rather than failing in review after both contestants have run.
 */
export const requireBattleGit = Effect.fn("ArenaGit.requireBattleGit")(function* (cwd: string) {
  const git = yield* Git.Service
  const result = yield* git.run(["version"], { cwd })
  // The PATH git.run spawns with, not the one Bun.which read at startup.
  const gitOnPath = result.exitCode === 0 || Bun.which("git", { PATH: process.env.PATH ?? "" }) !== null
  const problem = battleGitProblem(result, gitOnPath)
  if (problem) return yield* Effect.fail(new OperationError("check_git_version", problem))
})

function battleGitProblem(result: Git.Result, gitOnPath: boolean): string | undefined {
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8")
    // macOS refuses to run any developer tool, git included, until the Xcode license is accepted.
    if (stderr.includes("xcodebuild -license")) {
      return "Git can't run until the Xcode license is accepted. Run sudo xcodebuild -license in Terminal, then retry."
    }
    // A Windows install reaches PATH only for processes started after it.
    if (!gitOnPath && process.platform === "win32") {
      return "Battles need Git, and Agent Duel couldn't find it. Install Git for Windows from git-scm.com, or with winget install Git.Git, then quit and reopen Agent Duel."
    }
    // Without the Command Line Tools, macOS's /usr/bin/git is only a stub that points at them.
    if (!gitOnPath || stderr.includes("invalid active developer path")) {
      return `Battles need Git, and Agent Duel couldn't find it. Install Git, for example with ${gitInstallHint()}, then retry.`
    }
    // Git is there but failed: its own error says why better than a guess would.
    const detail = stderr.trim().split(/\r?\n/)[0] || `exit code ${result.exitCode}`
    return `Battles need Git, and running it failed: ${detail}`
  }
  const version = /git version ((\d+)\.(\d+)(?:\.\d+)*)/.exec(output(result))
  if (!version) return undefined
  const [major, minor] = [Number(version[2]), Number(version[3])]
  if (major !== MIN_BATTLE_GIT.major ? major > MIN_BATTLE_GIT.major : minor >= MIN_BATTLE_GIT.minor) return undefined
  // The engine keeps the git it found at startup first on PATH (`preferDirectGit`), so a newly
  // installed git is used only after a restart.
  return `Battles need Git ${MIN_BATTLE_GIT.major}.${MIN_BATTLE_GIT.minor} or newer, and this computer has Git ${version[1]}. Update Git, for example with ${gitUpdateHint()}, then quit and reopen Agent Duel.`
}

// Windows never reaches this: its missing-Git message names the installer and asks for a restart.
// Linux has no Command Line Tools or Homebrew by default, and no one package manager, so its hint
// names the two that cover most desktops. Ubuntu 22.04's own Git is older than battles need, and
// the git-core PPA that fixes it works only on Ubuntu, so it is named for that release alone.
function gitInstallHint() {
  if (process.platform === "linux") {
    return "sudo apt install git (on Ubuntu 22.04, first sudo add-apt-repository ppa:git-core/ppa) or sudo dnf install git"
  }
  return "xcode-select --install"
}

// A Git older than 2.39 on Linux is usually Ubuntu 22.04's 2.34, which a plain apt upgrade keeps;
// the git-core PPA carries current Git, but only for Ubuntu.
function gitUpdateHint() {
  if (process.platform === "win32") return "git update-git-for-windows"
  if (process.platform === "linux") {
    return "sudo add-apt-repository ppa:git-core/ppa && sudo apt install git on Ubuntu, or sudo dnf upgrade git on Fedora"
  }
  return "brew install git"
}

// Wrapper commits are transport objects, not user-authored history. A fixed
// timestamp makes the object ID deterministic so a restart can safely repeat
// finalization after the ref was written but before Mongo was updated.
const wrapperDate = "2000-01-01T00:00:00.000Z"
// Newer than any commit a repository holds, for the one commit a fetch must offer first.
const newestDate = "2099-01-01T00:00:00.000Z"

// Review RPCs and end-of-battle utilities share the same local CPU budget.
const comparisonSlot = Semaphore.makeUnsafe(1)
// What one side of one file may put on the wire. Sending whole files is what the viewer
// wants -- full context, real line numbers -- so anything under the first bound is sent
// as-is. Past it the file is reduced to windows around the parts that actually changed,
// which is the difference between showing a lockfile's one edited dependency and showing
// the first 8,810 lines of a 30,042-line file that does not contain it.
const MAX_WHOLE_FILE_BYTES = 128 * 1024
const MAX_RETAINED_BYTES = 256 * 1024
// The daemon has to hold a file to slice windows out of it. This bounds that read; a blob
// past it is windowed from the prefix it could read and reported as truncated.
const MAX_BLOB_READ_BYTES = 4 * 1024 * 1024
// A merged file carries both sides of every conflict, so it may run to twice a whole file.
const MAX_MERGED_FILE_BYTES = 2 * MAX_WHOLE_FILE_BYTES
// Lines kept either side of a changed run. Enough to read a hunk in context without
// pulling in its neighbours.
const WINDOW_CONTEXT_LINES = 24

function output(result: Git.Result) {
  return result.text().trim()
}

// The line Git names its reason on. Git ended by another program leaves none, only what it had printed so far.
const GIT_REASON = /^(?:error|fatal): /m

function gitFailure(operation: string, args: readonly string[], result: Git.Result) {
  const printed = result.stderr.toString("utf8").trim() || output(result)
  if (GIT_REASON.test(printed)) return new OperationError(operation, printed)
  // Options such as `--literal-pathspecs` can come before the command.
  const command = args.find((arg) => /^[a-z][a-z-]*$/.test(arg))
  const end = result.unfinished ? "did not finish" : `failed with exit code ${result.exitCode}`
  return new UnexplainedGitError(operation, `${printed}\ngit ${command} ${end} (${operation})`.trim())
}

const run = Effect.fn("ArenaGit.run")(function* (
  git: Git.Interface,
  cwd: string,
  operation: string,
  args: string[],
  options?: Pick<Git.Options, "env" | "stdin" | "maxOutputBytes">,
) {
  const result = yield* git.run(args, { cwd, ...options })
  if (result.exitCode === 0) return result
  return yield* Effect.fail(gitFailure(operation, args, result))
})

const read = Effect.fn("ArenaGit.read")(function* (
  git: Git.Interface,
  cwd: string,
  operation: string,
  args: string[],
  options?: Pick<Git.Options, "env" | "stdin" | "maxOutputBytes">,
) {
  return output(yield* run(git, cwd, operation, args, options))
})

// Git prints `C:/` paths on Windows, where Node's are `C:\`; elsewhere the path stays as printed.
const readRoot = Effect.fn("ArenaGit.readRoot")(function* (git: Git.Interface, cwd: string, operation: string) {
  return FSUtil.normalizePath(yield* read(git, cwd, operation, ["rev-parse", "--show-toplevel"]))
})

// Register the private root before status or snapshot discovery can see a previous launch's state.
const prepareCanonicalScan = Effect.fnUntraced(function* (
  git: Git.Interface,
  directory: string,
  purpose: "inspect" | "snapshot",
) {
  const [root, commonGitDir] = yield* Effect.all(
    [
      readRoot(git, directory, "find_canonical_root"),
      read(git, directory, "read_common_git_dir", ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ],
    { concurrency: "unbounded" },
  )
  const excluded = yield* ensureLocalStateExcluded(commonGitDir).pipe(
    Effect.as(true),
    Effect.catch(({ cause }) => {
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined
      if (purpose === "inspect" && (code === "EACCES" || code === "EPERM" || code === "EROFS")) {
        return Effect.succeed(false)
      }
      return Effect.fail(new OperationError("exclude_local_state", String(cause)))
    }),
  )
  return { root, commonGitDir, excluded }
})

const readBranch = Effect.fn("ArenaGit.readBranch")(function* (git: Git.Interface, root: string) {
  const result = yield* git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root })
  if (result.exitCode !== 0) return undefined
  return output(result) || undefined
})

/**
 * Replace the conflicted entries of a scratch index with HEAD's version, or with none where HEAD has
 * no such file, and list them. `write-tree` refuses an index that still holds them. HEAD's version
 * leaves a file with conflict markers as an unstaged edit; staging the markers would say the conflict
 * was resolved. Only for an index copy: on the real one this ends the merge. `only` limits it to those paths.
 *
 * Stage 2 is Git's entry for HEAD's side, but it holds the markers when both branches renamed the file.
 * It is used only for HEAD's content at a name HEAD does not have, as when the other branch renamed it.
 */
const settleUnmergedEntries = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  env: { readonly GIT_INDEX_FILE: string },
  only?: ReadonlySet<string>,
) {
  const listed = yield* run(git, root, "read_unmerged_entries", ["ls-files", "--unmerged", "-z"], { env })
  const conflicts = listed
    .text()
    .split("\0")
    .flatMap((entry) => {
      const match = entry.match(/^(\d+) ([0-9a-f]+) ([123])\t([\s\S]+)$/)
      if (!match || (only && !only.has(match[4]!))) return []
      return [{ mode: match[1]!, oid: match[2]!, stage: match[3]!, path: match[4]! }]
    })
  if (conflicts.length === 0) return []
  const head = new Map<string, string>()
  const headOids = new Set<string>()
  const committed = yield* run(git, root, "read_conflicted_head", ["ls-tree", "-r", "-z", "--full-tree", "HEAD"])
  for (const entry of committed.text().split("\0")) {
    const match = entry.match(/^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/)
    if (!match) continue
    head.set(match[3]!, `${match[1]} ${match[2]} 0\t${match[3]}`)
    headOids.add(match[2]!)
  }
  const entries = new Map<string, string>()
  for (const { mode, oid, stage, path } of conflicts) {
    const own = head.get(path)
    if (own) entries.set(path, own)
    else if (stage === "2" && headOids.has(oid)) entries.set(path, `${mode} ${oid} 0\t${path}`)
    else if (!entries.has(path)) entries.set(path, `0 ${"0".repeat(oid.length)}\t${path}`)
  }
  yield* run(git, root, "settle_unmerged_entries", ["update-index", "-z", "--add", "--replace", "--index-info"], {
    env,
    stdin: Stream.make(new TextEncoder().encode(`${[...entries.values()].join("\0")}\0`)),
  })
  return [...entries.keys()].sort()
})

/**
 * The checkout's index as a tree object, read from a copy of the index file.
 *
 * `git write-tree` holds `index.lock` while it runs, and `--no-optional-locks` does not lift that:
 * it writes the cache tree back into the index. Every chat of a repository reads the same checkout,
 * and the stream poll inspects it once a second, so a read on the real index made another chat's
 * vote fail on "Unable to create index.lock". The copy is one atomic snapshot of the file, since
 * git replaces the index by renaming its lock over it. A missing index reads as the empty tree,
 * which is what git answers for one.
 *
 * An index with conflicts has no tree, and the read fails, unless `settleUnmerged` asks for one.
 */
const readIndexState = Effect.fn("ArenaGit.readIndexState")(function* (
  git: Git.Interface,
  root: string,
  operation: string,
  settleUnmerged: boolean,
) {
  const source = yield* read(git, root, "find_canonical_index", [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ])
  const index = join(tmpdir(), `opencode-arena-index-${randomUUID()}`)
  return yield* Effect.tryPromise({
    try: () =>
      copyFile(source, index).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause
      }),
    catch: (cause) => new OperationError("copy_canonical_index", String(cause)),
  }).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const env = { GIT_INDEX_FILE: index }
        const unmergedPaths = settleUnmerged ? yield* settleUnmergedEntries(git, root, env) : []
        return { tree: yield* read(git, root, operation, ["write-tree"], { env }), unmergedPaths }
      }),
    ),
    Effect.ensuring(
      Effect.promise(() =>
        Promise.all([unlink(index).catch(() => undefined), unlink(`${index}.lock`).catch(() => undefined)]),
      ),
    ),
  )
})

const readIndexTree = (git: Git.Interface, root: string, operation: string) =>
  readIndexState(git, root, operation, false).pipe(Effect.map((state) => state.tree))

function parseStats(text: string): DiffStat[] {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      const [rawAdditions, rawDeletions, ...path] = line.split("\t")
      const file = path.join("\t")
      if (!rawAdditions || !rawDeletions || !file) return []
      const binary = rawAdditions === "-" || rawDeletions === "-"
      return [
        {
          file,
          additions: binary ? 0 : Number.parseInt(rawAdditions, 10) || 0,
          deletions: binary ? 0 : Number.parseInt(rawDeletions, 10) || 0,
          binary,
        },
      ]
    })
}

function gitlinks(text: string) {
  return indexListing(text).gitlinks
}

/** `ls-files --stage -z`: every path, and the paths that are gitlinks. */
function indexListing(text: string) {
  const paths = new Set<string>()
  const links = new Set<string>()
  for (const entry of text.split("\0")) {
    const match = entry.match(/^(\d+) [0-9a-f]+ \d+\t([\s\S]+)$/)
    if (!match?.[2]) continue
    paths.add(match[2])
    if (match[1] === "160000") links.add(match[2])
  }
  return { paths, gitlinks: links }
}

const isAncestor = Effect.fn("ArenaGit.isAncestor")(function* (
  git: Git.Interface,
  cwd: string,
  base: string,
  result: string,
) {
  const checked = yield* git.run(["merge-base", "--is-ancestor", base, result], { cwd })
  if (checked.exitCode === 0) return true
  if (checked.exitCode === 1) return false
  const detail = checked.stderr.toString("utf8").trim() || "Failed to inspect result ancestry"
  return yield* Effect.fail(new OperationError("inspect_ancestry", detail))
})

// The checkout's HEAD is authoritative. A side ref is only a recovery aid and must not be
// allowed to hide a commit made after the battle started. Empty commits are deliberately
// retained: `rev-list` reports them even when their tree is unchanged.
const readCommitChain = Effect.fn("ArenaGit.readCommitChain")(function* (
  git: Git.Interface,
  cwd: string,
  base: string,
  head: string,
) {
  if (base === head) return [] as string[]
  const descendants = yield* isAncestor(git, cwd, base, head)
  if (!descendants) return [head]
  const commits = yield* read(git, cwd, "read_agent_commit_chain", ["rev-list", "--reverse", `${base}..${head}`])
  return commits.split(/\r?\n/).filter(Boolean)
})

export const preserveRef = Effect.fn("ArenaGit.preserveRef")(function* (
  git: Git.Interface,
  cwd: string,
  ref: string,
  commit: string,
) {
  yield* run(git, cwd, "validate_ref", ["check-ref-format", ref])
  const current = yield* git.run(["rev-parse", "--verify", "--quiet", ref], { cwd })
  if (current.exitCode === 0) {
    const value = output(current)
    if (value === commit) return
    return yield* Effect.fail(
      new OperationError("preserve_ref", `Permanent battle ref ${ref} points to ${value}, not ${commit}`),
    )
  }
  if (current.exitCode !== 1) {
    const detail = current.stderr.toString("utf8").trim() || "Failed to inspect permanent battle ref"
    return yield* Effect.fail(new OperationError("preserve_ref", detail))
  }
  yield* run(git, cwd, "preserve_ref", ["update-ref", "--no-deref", ref, commit, ""])
  const verified = yield* read(git, cwd, "verify_ref", ["rev-parse", "--verify", ref])
  if (verified !== commit) {
    return yield* Effect.fail(new OperationError("verify_ref", "Permanent battle ref verification failed"))
  }
})

const advanceRef = Effect.fn("ArenaGit.advanceRef")(function* (
  git: Git.Interface,
  cwd: string,
  ref: string,
  commit: string,
  expectedCommit: string,
) {
  yield* run(git, cwd, "validate_ref", ["check-ref-format", ref])
  const current = yield* git.run(["rev-parse", "--verify", "--quiet", ref], { cwd })
  if (current.exitCode !== 0) {
    const detail = current.stderr.toString("utf8").trim() || "Pre-vote battle ref is missing"
    return yield* Effect.fail(new OperationError("advance_ref", detail))
  }
  const value = output(current)
  if (value === commit) return
  if (value !== expectedCommit) {
    return yield* Effect.fail(
      new OperationError("advance_ref", `Pre-vote battle ref changed from ${expectedCommit} to ${value}`),
    )
  }

  const updated = yield* git.run(["update-ref", "--no-deref", ref, commit, expectedCommit], { cwd })
  if (updated.exitCode !== 0) {
    const after = yield* git.run(["rev-parse", "--verify", "--quiet", ref], { cwd })
    if (after.exitCode === 0 && output(after) === commit) return
    const detail = updated.stderr.toString("utf8").trim() || "Pre-vote battle ref changed concurrently"
    return yield* Effect.fail(new OperationError("advance_ref", detail))
  }
  const verified = yield* read(git, cwd, "verify_ref", ["rev-parse", "--verify", ref])
  if (verified !== commit) {
    return yield* Effect.fail(new OperationError("verify_ref", "Pre-vote battle ref verification failed"))
  }
})

const readRefOptional = Effect.fnUntraced(function* (git: Git.Interface, cwd: string, ref: string, operation: string) {
  const current = yield* git.run(["rev-parse", "--verify", "--quiet", ref], { cwd })
  if (current.exitCode === 0) return output(current)
  if (current.exitCode === 1) return undefined
  const detail = current.stderr.toString("utf8").trim() || "Failed to inspect permanent battle ref"
  return yield* Effect.fail(new OperationError(operation, detail))
})

const isSymbolicRef = Effect.fnUntraced(function* (git: Git.Interface, cwd: string, ref: string) {
  const checked = yield* git.run(["symbolic-ref", "--quiet", ref], { cwd })
  return checked.exitCode === 0
})

/** True when `worktree` and `canonical` have separate common git directories (an isolated host). */
const isIsolatedRepository = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  canonical: string | undefined,
) {
  if (!canonical) return false
  const [rootCommon, canonicalCommon] = yield* Effect.all(
    [
      read(git, root, "read_worktree_common_git_dir", ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      read(git, canonical, "read_canonical_common_git_dir", [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
    ],
    { concurrency: "unbounded" },
  )
  const [resolvedRoot, resolvedCanonical] = yield* Effect.promise(() =>
    Promise.all([
      realpath(rootCommon).catch(() => resolve(rootCommon)),
      realpath(canonicalCommon).catch(() => resolve(canonicalCommon)),
    ]),
  )
  return FSUtil.normalizePath(resolvedRoot) !== FSUtil.normalizePath(resolvedCanonical)
})

const missingBaseObjects = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  baseSHA: string,
  frozenHead: string,
) {
  const checks: { readonly query: string; readonly oid: string; readonly type: "commit" | "tree" }[] = [
    { query: `${baseSHA}^{commit}`, oid: baseSHA, type: "commit" },
    { query: `${baseSHA}^{tree}`, oid: baseSHA, type: "tree" },
    ...(frozenHead !== baseSHA ? [{ query: `${frozenHead}^{commit}`, oid: frozenHead, type: "commit" as const }] : []),
  ]
  const checked = yield* read(git, root, "check_base_objects", ["cat-file", "--batch-check"], {
    stdin: Stream.make(new TextEncoder().encode(`${checks.map((item) => item.query).join("\n")}\n`)),
  })
  const lines = checked.split(/\r?\n/)
  const missing = new Set<string>()
  for (let index = 0; index < checks.length; index++) {
    const [, type] = (lines[index] ?? "").split(" ")
    if (type !== checks[index]!.type) missing.add(checks[index]!.oid)
  }
  return [...missing]
})

/**
 * Restore the frozen base commit and frozen HEAD from `canonical` when the contestant pruned them
 * (for example via `git filter-repo` + `git gc --prune=now`) from its isolated host.
 */
const ensureBaseObjects = Effect.fn("ArenaGit.ensureBaseObjects")(function* (
  git: Git.Interface,
  root: string,
  input: {
    readonly baseSHA: string
    readonly frozenHead: string
    readonly canonical?: string
    readonly baseRef?: string
    readonly isolated: boolean
  },
) {
  if (!input.canonical || !input.isolated) return
  const missing = yield* missingBaseObjects(git, root, input.baseSHA, input.frozenHead)
  if (missing.length === 0) return

  let remaining = missing
  if (input.baseRef) {
    const fetched = yield* git.run(
      ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", input.canonical, input.baseRef],
      { cwd: root },
    )
    if (fetched.exitCode === 0) {
      remaining = yield* missingBaseObjects(git, root, input.baseSHA, input.frozenHead)
    }
  }
  if (remaining.length > 0) {
    yield* run(git, root, "fetch_base_objects", [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      input.canonical,
      ...remaining,
    ])
    remaining = yield* missingBaseObjects(git, root, input.baseSHA, input.frozenHead)
  }
  if (remaining.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "fetch_base_objects",
        `Missing frozen base objects after fetching from canonical: ${remaining.join(", ")}`,
      ),
    )
  }
  yield* Effect.logWarning("Arena refetched missing base objects from canonical during finalization", {
    root,
    canonical: input.canonical,
    missing,
  })
})

/**
 * Write or advance one of a run's private result refs (`permanentRef` or `${permanentRef}-index`).
 *
 * When `worktree` shares `canonical`, strict write-once / compare-and-swap applies. When `worktree`
 * runs in an isolated host, the contestant has full shell access to the host's refs and can rewrite
 * or delete `refs/battles/...` (for example with `git filter-repo` or `update-ref`). In that case,
 * `canonical` is the untouched source of truth for what was previously admitted: if `canonical`
 * still agrees with `expected` (or has no admitted ref when `expected` is absent), the host ref
 * mismatch is contestant interference and the host ref is repaired; `importResultRef` still
 * enforces strict compare-and-swap against `canonical`.
 */
const writeResultRef = Effect.fn("ArenaGit.writeResultRef")(function* (
  git: Git.Interface,
  root: string,
  input: {
    readonly ref: string
    readonly target: string
    readonly expected?: string
    readonly canonical?: string
    readonly isolated: boolean
  },
) {
  if (!input.isolated || !input.canonical) {
    if (input.expected) {
      yield* advanceRef(git, root, input.ref, input.target, input.expected)
    } else {
      yield* preserveRef(git, root, input.ref, input.target)
    }
    return
  }

  const operation = input.expected ? "advance_ref" : "preserve_ref"
  yield* run(git, root, "validate_ref", ["check-ref-format", input.ref])
  const [symbolic, current] = yield* Effect.all(
    [isSymbolicRef(git, root, input.ref), readRefOptional(git, root, input.ref, operation)],
    { concurrency: "unbounded" },
  )
  if (!symbolic && current === input.target) return

  if (!symbolic && input.expected && current === input.expected) {
    yield* advanceRef(git, root, input.ref, input.target, input.expected)
    return
  }
  if (!symbolic && !input.expected && current === undefined) {
    yield* preserveRef(git, root, input.ref, input.target)
    return
  }

  const authoritative = yield* readRefOptional(git, input.canonical, input.ref, operation)
  if (authoritative !== input.expected) {
    if (input.expected) {
      const message = current
        ? `Pre-vote battle ref changed from ${input.expected} to ${current}`
        : "Pre-vote battle ref is missing"
      return yield* Effect.fail(new OperationError("advance_ref", message))
    }
    return yield* Effect.fail(
      new OperationError("preserve_ref", `Permanent battle ref ${input.ref} points to ${current}, not ${input.target}`),
    )
  }

  yield* Effect.logWarning("Arena repaired contestant-modified result ref in isolated host", {
    root,
    ref: input.ref,
    expected: input.expected ?? null,
    actual: current ?? null,
    symbolic,
  })
  // `--no-deref` without old-oid replaces direct refs, dangling refs, and live or dangling symrefs
  // without moving any branch a symref pointed to.
  yield* run(git, root, operation, ["update-ref", "--no-deref", input.ref, input.target])
  const verified = yield* read(git, root, "verify_ref", ["rev-parse", "--verify", input.ref])
  if (verified !== input.target) {
    return yield* Effect.fail(new OperationError("verify_ref", "Pre-vote battle ref verification failed"))
  }
})

/** What a run's permanent ref and its index ref hold in the given repository, if anything. */
export const readResultRefs = Effect.fn("ArenaGit.readResultRefs")(function* (worktree: string, permanentRef: string) {
  const git = yield* Git.Service
  return {
    commit: yield* readRefOptional(git, worktree, permanentRef, "read_result_ref"),
    indexTree: yield* readRefOptional(git, worktree, `${permanentRef}-index`, "read_result_ref"),
  }
})

const REF_VALUE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\n?$|^ref: /

/** Names of the loose ref files under `prefixes`, lock files aside. */
async function looseRefNames(commonGitDir: string, prefixes: readonly string[]) {
  const names: string[] = []
  const walk = async (name: string): Promise<void> => {
    const entries = await readdir(join(commonGitDir, name), { withFileTypes: true }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return []
        throw cause
      },
    )
    for (const entry of entries) {
      const child = `${name}/${entry.name}`
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile() && !entry.name.endsWith(".lock")) names.push(child)
    }
  }
  for (const prefix of prefixes) await walk(prefix.replace(/\/$/, ""))
  return names
}

/**
 * Remove Arena's private refs that no longer name an object, and return their names.
 *
 * Git fsyncs neither refs nor loose objects by default, so a machine that goes down moments after
 * Arena wrote a ref can come back with the file empty, zeroed, or naming an object that never
 * reached the disk. Git reads that as repository damage: every fetch into the checkout then fails
 * its connectivity check with `bad object <ref>`, which fails every later battle's result import
 * and the developer's own `git fetch`. The object is gone either way, so the ref goes too. Refs
 * outside Arena's namespaces are the developer's and stay as they are.
 */
export const removeBrokenPrivateRefs = Effect.fn("ArenaGit.removeBrokenPrivateRefs")(function* (canonical: string) {
  const git = yield* Git.Service
  const commonGitDir = yield* read(git, canonical, "read_common_git_dir", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])
  const listed = (yield* read(git, canonical, "list_private_refs", [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    ...PRIVATE_REF_PREFIXES,
  ]))
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }))
  const oids = [...new Set(listed.map((item) => item.oid))]
  const present = new Set<string>()
  if (oids.length > 0) {
    // A corrupt object reads as missing too, and the listing goes on past it.
    const checked = yield* read(git, canonical, "check_private_ref_objects", ["cat-file", "--batch-check"], {
      stdin: Stream.make(new TextEncoder().encode(`${oids.join("\n")}\n`)),
      maxOutputBytes: 16 * 1024 * 1024,
    })
    for (const line of checked.split("\n")) {
      const [oid, type] = line.split(" ")
      if (oid && type && type !== "missing") present.add(oid)
    }
  }
  const missing = listed.filter((item) => !present.has(item.oid)).map((item) => item.ref)
  if (missing.length > 0) {
    yield* run(git, canonical, "remove_broken_private_refs", ["update-ref", "--stdin"], {
      stdin: Stream.make(new TextEncoder().encode(missing.map((ref) => `delete ${ref}\n`).join(""))),
    })
  }
  // `for-each-ref` skips a file it cannot parse, and `update-ref` refuses to delete one, so those
  // are the files it did not list. The content is read again first: a ref written since the
  // listing is not one of them.
  const known = new Set(listed.map((item) => item.ref))
  const unreadable = yield* Effect.tryPromise({
    try: async () => {
      const removed: string[] = []
      for (const ref of await looseRefNames(commonGitDir, PRIVATE_REF_PREFIXES)) {
        if (known.has(ref)) continue
        const file = join(commonGitDir, ref)
        const content = await readFile(file, "latin1").catch(() => undefined)
        if (content === undefined || REF_VALUE.test(content)) continue
        await unlink(file)
        removed.push(ref)
      }
      return removed
    },
    catch: (cause) => new OperationError("remove_unreadable_private_refs", String(cause)),
  })
  return [...missing, ...unreadable]
})

/** Remove an unadmitted battle ref only when it still points at the expected object. */
export const removeRef = Effect.fn("ArenaGit.removeRef")(function* (input: {
  readonly canonical: string
  readonly ref: string
  readonly expectedCommit: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_repository_root")
  const current = yield* git.run(["rev-parse", "--verify", "--quiet", input.ref], { cwd: root })
  if (current.exitCode === 1) return false
  if (current.exitCode !== 0 || output(current) !== input.expectedCommit) {
    return yield* Effect.fail(new OperationError("remove_ref", "Battle ref no longer matches the unadmitted snapshot"))
  }
  yield* run(git, root, "remove_ref", ["update-ref", "--no-deref", "-d", input.ref, input.expectedCommit])
  return true
})

/**
 * Delete refs in one `update-ref --stdin` transaction: all go or none do. A ref that is already
 * gone is no error, as with `update-ref -d`. Unlike `-d`, the transaction refuses a malformed
 * name instead of ignoring it.
 */
const deleteRefs = Effect.fn("ArenaGit.deleteRefs")(function* (
  git: Git.Interface,
  root: string,
  operation: string,
  refs: readonly string[],
) {
  const unique = [...new Set(refs)]
  if (unique.length === 0) return
  yield* run(git, root, operation, ["update-ref", "--no-deref", "--stdin"], {
    stdin: Stream.make(new TextEncoder().encode(unique.map((ref) => `delete ${ref}\n`).join(""))),
  })
})

/** `chat` is a ref-safe slug; `incarnation` is absent for the original ordinal-only layout. */
export function battleRefs(chat: string, turn: number, incarnation?: string): BattleRefs {
  const root = `refs/battles/${chat}/turn-${turn}${incarnation ? `-${incarnation}` : ""}`
  return { base: `${root}/base`, a: `${root}/a`, b: `${root}/b`, selected: `${root}/selected` }
}

/** Allocate once per admission: the chat's counter can be restored while its Git refs survive. */
export function allocateBattleBaseRef(chatID: string, turnIndex: number) {
  return battleRefs(chatSlug(chatID), turnIndex, randomUUID()).base
}

export function refRoot(turn: Pick<TurnDocument, "chatID" | "turnIndex" | "baseSnapshot">) {
  const base = turn.baseSnapshot?.permanentRef ?? battleRefs(chatSlug(turn.chatID), turn.turnIndex).base
  return base.replace(/\/base$/, "")
}

// `turn-<n>/` in the original layout, `turn-<n>-<uuid>/` for a namespace allocated per admission.
const TURN_NAMESPACE = /^turn-(0|[1-9]\d*)(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\//

/** One past the highest turn index any of the chat's battle refs claims; 0 when none does. */
export const nextUnclaimedTurnIndex = Effect.fn("ArenaGit.nextUnclaimedTurnIndex")(function* (input: {
  readonly canonical: string
  readonly chatID: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_repository_root")
  const prefix = `refs/battles/${chatSlug(input.chatID)}/`
  const listing = yield* read(git, root, "list_battle_turn_refs", [
    "for-each-ref",
    "--format=%(refname)",
    prefix.slice(0, -1),
  ])
  let next = 0
  for (const ref of listing.split("\n")) {
    const match = ref.startsWith(prefix) ? TURN_NAMESPACE.exec(ref.slice(prefix.length)) : null
    if (match) next = Math.max(next, Number(match[1]) + 1)
  }
  return next
})

/** Build the stable branch name shared by every turn of a chat side. */
export function sideBranchName(chatSlug: string, side: Side): string {
  return `agent-duel/${chatSlug}-agent-${side}`
}

type WorktreeRecord = {
  readonly path: string
  readonly branch?: string
  readonly bare?: true
}

function parseWorktrees(text: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = []
  let current: { path?: string; branch?: string; bare?: true } = {}
  const flush = () => {
    if (current.path) {
      records.push({
        path: current.path,
        ...(current.branch ? { branch: current.branch } : {}),
        ...(current.bare ? { bare: true } : {}),
      })
    }
    current = {}
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      flush()
      continue
    }
    if (line.startsWith("worktree ")) current.path = FSUtil.normalizePath(line.slice("worktree ".length).trim())
    else if (line.startsWith("branch refs/heads/")) current.branch = line.slice("branch refs/heads/".length).trim()
    else if (line.trim() === "bare") current.bare = true
  }
  flush()
  return records
}

const inspectWorktrees = Effect.fn("ArenaGit.inspectWorktrees")(function* (git: Git.Interface, root: string) {
  return parseWorktrees(yield* read(git, root, "read_repository_worktrees", ["worktree", "list", "--porcelain"]))
})

export type MirrorRefsInput = {
  /** Canonical checkout root or any directory inside it. */
  readonly canonical: string
  /** Bare host repository of one contestant. */
  readonly host: string
  /** Linked checkout whose effective remote configuration the contestant sees. */
  readonly worktree?: string
  /** Private refs whose objects this turn needs without exposing the refs to the contestant. */
  readonly requiredRefs?: readonly string[]
  /**
   * The host already went through a full mirror and nothing has copied into it since, so only
   * refs whose value moved, and the required refs, can name objects it lacks. Fetching every
   * mirrored ref again costs a local fetch that advertises all of the checkout's refs.
   */
  readonly fetchChangedOnly?: boolean
}

export type MirrorRefsResult = {
  readonly updated: number
  readonly deleted: number
  /** True when the canonical repository has an `origin` remote and it was copied. */
  readonly origin: boolean
}

const MIRRORED_NAMESPACES = ["refs/heads/", "refs/remotes/", "refs/tags/"]
const MIRROR_EXCLUDED_PREFIXES = ["refs/battles/", "refs/heads/agent-duel/"]
// `%(symref)` is the third column and is empty for an ordinary ref. It is the only thing that
// tells a symbolic ref apart in this listing: `for-each-ref` reports one with its target's object
// id, so `refs/remotes/origin/HEAD` looks exactly like an ordinary ref that moves whenever
// `refs/remotes/origin/main` moves. `parseRefList` ignores the column; `parseSymbolicRefs` reads it.
const REF_LIST_FORMAT = "--format=%(objectname) %(refname) %(symref)"
const HEADS_PREFIX = "refs/heads/"
const TAGS_PREFIX = "refs/tags/"
const REMOTES_PREFIX = "refs/remotes/"
const SIDE_BRANCH_PREFIX = "refs/heads/agent-duel/"
/**
 * Where a host records every ref at side setup: `refs/heads/main` at
 * `refs/agent-duel/start/heads/main`. Compared with the live refs at finalize.
 */
const REF_SNAPSHOT_ROOT = "refs/agent-duel/start/"

/** How the UI names a ref: `refs/heads/x` is `x`, `refs/tags/x` is `tag x`, `refs/remotes/x` is `x`. */
export function refLabel(ref: string) {
  if (ref.startsWith(HEADS_PREFIX)) return ref.slice(HEADS_PREFIX.length)
  if (ref.startsWith(TAGS_PREFIX)) return `tag ${ref.slice(TAGS_PREFIX.length)}`
  if (ref.startsWith(REMOTES_PREFIX)) return ref.slice(REMOTES_PREFIX.length)
  return ref
}

/** `refs/heads/main` -> `heads/main`, the part that follows `refs/`. */
function refTail(ref: string) {
  return ref.startsWith("refs/") ? ref.slice("refs/".length) : ref
}

const updateRefs = Effect.fn("ArenaGit.updateRefs")(function* (
  git: Git.Interface,
  cwd: string,
  operation: string,
  lines: readonly string[],
) {
  if (lines.length === 0) return
  yield* run(git, cwd, operation, ["update-ref", "--stdin"], {
    stdin: Stream.make(new TextEncoder().encode(`${lines.join("\n")}\n`)),
  })
})

/**
 * One guarded ref write that reports its own failure instead of failing the Effect, as the git
 * message's first line. A guard that does not hold is the developer's business rather than a
 * broken invariant: the ref moved between the read and the write, or its name collides with one
 * they already have, since git cannot hold both `refs/heads/x` and `refs/heads/x/y`. Callers that
 * must not lose the rest of their work use this; everything else uses `updateRefs`.
 */
function updateRefMessage(detail: string) {
  const first = detail.split(/\r?\n/).find((entry) => entry.trim().length > 0) ?? ""
  // `fatal: prepare: cannot lock ref ...`: the step's name means nothing to the developer.
  const message = first
    .trim()
    .replace(/^(?:fatal|error|warning):\s*/, "")
    .replace(/^(?:start|prepare|commit|abort):\s*/, "")
    .replace(/\.+$/, "")
  return message || "git update-ref failed"
}

/**
 * Names the developer's current version of each path, staged and in the worktree. An answer about
 * their edits is matched to this, so a file edited again after the answer is asked about again
 * instead of being replaced on the strength of the earlier answer.
 */
export const editsFingerprint = Effect.fn("ArenaGit.editsFingerprint")(function* (
  canonical: string,
  paths: readonly string[],
) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, canonical, "find_edits_fingerprint_root")
  const staged = new Map<string, string>()
  const listed = yield* run(git, root, "read_edits_index", ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths])
  for (const entry of listed.text().split("\0")) {
    const tab = entry.indexOf("\t")
    if (tab < 0) continue
    // `<mode> <oid> <stage>\t<path>`; a conflicted path lists each stage.
    const [, oid, stage] = entry.slice(0, tab).split(" ")
    const path = entry.slice(tab + 1)
    staged.set(path, [staged.get(path), `${stage}=${oid}`].filter(Boolean).join(","))
  }
  const files: string[] = []
  for (const path of paths) {
    const stat = yield* Effect.promise(() => lstat(join(root, path)).catch(() => undefined))
    if (stat?.isFile() || stat?.isSymbolicLink()) files.push(path)
  }
  const hashed =
    files.length > 0
      ? (yield* run(git, root, "hash_edits_worktree", ["hash-object", "--stdin-paths"], {
          stdin: Stream.make(new TextEncoder().encode(`${files.join("\n")}\n`)),
        }))
          .text()
          .split("\n")
          .filter(Boolean)
      : []
  const worktree = new Map(files.map((path, index) => [path, hashed[index]]))
  return paths.map((path) => `${path}:${staged.get(path) ?? "-"}:${worktree.get(path) ?? "-"}`).join("\0")
})

/** An `update-ref` transaction Git has prepared: every ref is locked and checked, none written. */
export interface HeldRefTransaction {
  /** Writes the refs. Resolves to Git's refusal, or undefined once they are written. */
  readonly commit: Effect.Effect<string | undefined>
  /** Releases the locks without writing. Safe to call after `commit`. */
  readonly abort: Effect.Effect<void>
}

/**
 * Starts `git update-ref --stdin` and stops at `prepare`, which takes every lock and checks every
 * old value. The process stays open, holding the locks, until `commit` or `abort`; a ref that
 * moved fails here, before the caller has changed anything. `Git.Service` runs a command to
 * completion, so this one is spawned directly.
 */
function holdRefTransaction(cwd: string, lines: string) {
  return Effect.callback<HeldRefTransaction, OperationError>((resume) => {
    const child = spawn("git", [...safeDirectory(cwd), "update-ref", "--stdin"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let prepared = false
    let done = false
    const exited = new Promise<number>((resolve) => {
      child.on("close", (code) => resolve(code ?? 1))
      child.on("error", (error) => {
        stderr += error.message
        resolve(1)
      })
    })
    const finish = (verb: "commit" | "abort") =>
      Effect.promise(async () => {
        if (!done) {
          done = true
          child.stdin.end(`${verb}\n`)
        }
        const code = await exited
        return verb === "commit" && (code !== 0 || !/^commit: ok$/m.test(stdout)) ? updateRefMessage(stderr || stdout) : undefined
      })
    const held: HeldRefTransaction = { commit: finish("commit"), abort: Effect.asVoid(finish("abort")) }
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      if (!prepared && /^prepare: ok$/m.test(stdout)) {
        prepared = true
        resume(Effect.succeed(held))
      }
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    void exited.then(() => {
      if (!prepared) resume(Effect.fail(new OperationError("write_winner_refs", updateRefMessage(stderr || stdout))))
    })
    child.stdin.on("error", () => {})
    child.stdin.write(`start\n${lines}\nprepare\n`)
    // Interrupted while waiting for the locks: let go of them.
    return Effect.sync(() => {
      if (!prepared && !done) {
        done = true
        child.kill()
      }
    })
  })
}

function parseRefList(text: string) {
  const refs = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const [oid, ref] = line.trim().split(" ")
    if (oid && ref) refs.set(ref, oid)
  }
  return refs
}

/**
 * The lines of a `REF_LIST_FORMAT` listing whose ref is under one of `prefixes`. Lets one
 * `for-each-ref` over several namespaces stand in for one per namespace: each git process costs
 * tens of milliseconds to start on Windows.
 */
function refLinesUnder(text: string, prefixes: readonly string[]) {
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const ref = line.trim().split(" ")[1]
      return ref !== undefined && prefixes.some((prefix) => ref.startsWith(prefix))
    })
    .join("\n")
}

/** The symbolic refs in a `REF_LIST_FORMAT` listing, by the ref each one points at. */
function parseSymbolicRefs(text: string) {
  const symbolic = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const [oid, ref, target] = line.trim().split(" ")
    if (oid && ref && target) symbolic.set(ref, target)
  }
  return symbolic
}

/**
 * Refresh the canonical ref names and `origin` in a contestant host. A fresh host is a copy
 * of the canonical git directory and needs its push destination replaced; a warm host
 * was copied at the end of the previous turn, so the canonical refs may have moved since.
 * Branches checked out in a host worktree are the contestant's own and are never touched.
 * Every other host ref in a mirrored namespace that the canonical does not have is removed,
 * and so is every ref the copy brought along under `refs/battles/` or `refs/heads/agent-duel/`:
 * those are Arena's private refs from earlier turns and mean nothing to a contestant.
 *
 * The fetch names the refs the canonical listing read a moment earlier, and git fails the whole
 * fetch when one of them is gone: an editor's background `git fetch --prune` or a branch deleted
 * meanwhile took a battle down with "couldn't find remote ref". Nothing is written before the
 * fetch, so the mirror starts over from a fresh listing, which no longer names the ref.
 */
export const mirrorCanonicalRefs = Effect.fn("ArenaGit.mirrorCanonicalRefs")(function* (input: MirrorRefsInput) {
  return yield* mirrorCanonicalRefsOnce(input).pipe(Effect.retry({ times: MIRROR_ATTEMPTS - 1, while: vanishedRef }))
})

const MIRROR_ATTEMPTS = 3
const VANISHED_REF = /couldn't find remote ref/

const vanishedRef = (error: unknown) =>
  error instanceof OperationError && error.operation === "fetch_canonical_objects" && VANISHED_REF.test(error.message)

const mirrorCanonicalRefsOnce = Effect.fnUntraced(function* (input: MirrorRefsInput) {
  const git = yield* Git.Service
  if (input.worktree) {
    const common = yield* read(git, input.worktree, "verify_contestant_host", [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])
    const [actual, expected] = yield* Effect.tryPromise(() =>
      Promise.all([realpath(common), realpath(input.host)]),
    ).pipe(
      Effect.mapError(
        () => new OperationError("verify_contestant_host", "Could not resolve the contestant's Git host."),
      ),
    )
    if (FSUtil.normalizePath(actual) !== FSUtil.normalizePath(expected)) {
      return yield* Effect.fail(
        new OperationError("verify_contestant_host", "The checkout no longer belongs to its contestant host."),
      )
    }
  }
  const listArgs = ["for-each-ref", REF_LIST_FORMAT, ...MIRRORED_NAMESPACES]
  // Every read goes out at once: each git process costs tens of milliseconds to start on Windows
  // whatever it does, and none of these depends on another.
  const [worktreeListing, sourceListing, hostListing, sourceOrigin, hostOrigin] = yield* Effect.all(
    [
      read(git, input.host, "read_host_worktrees", ["worktree", "list", "--porcelain"]),
      read(git, input.canonical, "read_canonical_refs", listArgs),
      read(git, input.host, "read_host_refs", [...listArgs, ...MIRROR_EXCLUDED_PREFIXES]),
      readOriginConfig(git, input.canonical),
      readOriginConfig(git, input.worktree ?? input.host),
    ],
    { concurrency: "unbounded" },
  )
  const existingListing = refLinesUnder(hostListing, MIRRORED_NAMESPACES)
  const staleListing = refLinesUnder(hostListing, MIRROR_EXCLUDED_PREFIXES)
  const hostWorktrees = parseWorktrees(worktreeListing)
  const protectedRefs = new Set(hostWorktrees.flatMap((item) => (item.branch ? [`refs/heads/${item.branch}`] : [])))
  const mirrored = (ref: string) =>
    MIRRORED_NAMESPACES.some((namespace) => ref.startsWith(namespace)) &&
    !MIRROR_EXCLUDED_PREFIXES.some((prefix) => ref.startsWith(prefix)) &&
    !protectedRefs.has(ref)
  const source = parseRefList(sourceListing)
  const existing = parseRefList(existingListing)
  // A symbolic ref is never updated, never deleted, and never fetched: it follows its target, so
  // writing it moves the target instead. `for-each-ref` reports `refs/remotes/origin/HEAD` with
  // the object id of `refs/remotes/origin/main`, so keeping it would put both names in one
  // transaction and git refuses that outright, and a delete would remove the target rather than
  // the symref. The clone's own `origin/HEAD` is the case that arises in practice.
  for (const ref of parseSymbolicRefs(sourceListing).keys()) source.delete(ref)
  for (const ref of parseSymbolicRefs(existingListing).keys()) existing.delete(ref)
  const stale = parseRefList(staleListing)
  const wanted = [...(input.requiredRefs ?? [])]
  const updates: string[] = []
  const deletes: string[] = []
  for (const [ref, oid] of source) {
    if (!mirrored(ref)) continue
    if (existing.get(ref) === oid) {
      if (!input.fetchChangedOnly) wanted.push(ref)
      continue
    }
    wanted.push(ref)
    updates.push(`update ${ref} ${oid}`)
  }
  for (const ref of existing.keys()) {
    if (!mirrored(ref) || source.has(ref)) continue
    deletes.push(`delete ${ref}`)
  }
  for (const ref of stale.keys()) {
    if (protectedRefs.has(ref)) continue
    deletes.push(`delete ${ref}`)
  }
  // A host owns its objects, and they stop at the moment it was copied. `update-ref` refuses to
  // point a ref at an object the repository does not have, and the transaction is atomic, so one
  // new canonical commit would otherwise fail the whole mirror. Every mirrored canonical ref is
  // fetched, not only the ones whose value moved, unless the host was already mirrored whole
  // (`fetchChangedOnly`): `copyGitState` copies a live `.git` in readdir order, so a commit or a
  // `git gc` in the canonical between the read of `objects/` and the read of `refs/` leaves the
  // host with an unchanged ref naming an object it lacks. Git checks the connectivity of the
  // wanted tips before deciding it has nothing to do, so a tip with a missing object is requested
  // even though the local ref already names it. The fetch writes no ref of its own, which leaves
  // the transaction below in charge of every ref value. The names go over stdin rather than the
  // command line so a repository with thousands of refs cannot hit the argv limit.
  if (wanted.length > 0) {
    const requested = [...new Set(wanted)]
    yield* run(
      git,
      input.host,
      "fetch_canonical_objects",
      ["fetch", "--stdin", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", input.canonical],
      // Untranslated, so a vanished ref reads as `vanishedRef` expects whatever the user's locale.
      {
        stdin: Stream.make(new TextEncoder().encode(`${requested.join("\n")}\n`)),
        env: MESSAGES_UNTRANSLATED,
      },
    )
  }
  // Deletes go first in their own transaction: git refuses to delete `refs/heads/foo` and create
  // `refs/heads/foo/bar` in one `update-ref --stdin` transaction ("cannot lock ref").
  yield* updateRefs(git, input.host, "mirror_canonical_ref_deletes", deletes)
  yield* updateRefs(git, input.host, "mirror_canonical_ref_updates", updates)
  // After the fetch, not beside it: every git process reads the host's config, and on Windows a
  // config write cannot rename its lock over a file another process holds open.
  const origin = yield* mirrorOrigin(git, input, sourceOrigin, hostOrigin)
  return { updated: updates.length, deleted: deletes.length, origin } satisfies MirrorRefsResult
})

const DEFAULT_ORIGIN_FETCH = "+refs/heads/*:refs/remotes/origin/*"

/** Every value of each `origin` key, in the order git reads them. */
type OriginConfig = {
  readonly url: readonly string[]
  readonly fetch: readonly string[]
  readonly pushurl: readonly string[]
}

/**
 * `origin`'s url, fetch specs, and push url as git resolves them in `cwd`, in one process. A
 * config git cannot read reads as no `origin`, as a failed `--get` did: the canonical then mirrors
 * none, and a host gets every key written, which fails there if its config is broken.
 */
const readOriginConfig = Effect.fn("ArenaGit.readOriginConfig")(function* (git: Git.Interface, cwd: string) {
  const listed = yield* git.run(["config", "-z", "--get-regexp", "^remote\\.origin\\.(url|fetch|pushurl)$"], { cwd })
  const values = { url: [] as string[], fetch: [] as string[], pushurl: [] as string[] }
  // Exit 1: none of the keys is set.
  if (listed.exitCode !== 0) return values satisfies OriginConfig
  for (const entry of listed.text().split("\0")) {
    const newline = entry.indexOf("\n")
    const key = entry.slice("remote.origin.".length, newline)
    if (newline < 0 || (key !== "url" && key !== "fetch" && key !== "pushurl")) continue
    values[key].push(entry.slice(newline + 1))
  }
  return values satisfies OriginConfig
})

/** Whether a single-valued key already holds exactly `value` and nothing else. */
function holdsOnly(values: readonly string[], value: string) {
  return values.length === 1 && values[0] === value
}

/**
 * Keep origin fetchable, including on a warm host. Only the developer's checkout should
 * publish a result. Returns whether the canonical has an origin URL.
 */
const mirrorOrigin = Effect.fn("ArenaGit.mirrorOrigin")(function* (
  git: Git.Interface,
  input: MirrorRefsInput,
  source: OriginConfig,
  existing: OriginConfig,
) {
  // Pin all writes to the host, even if the worktree link changes during setup.
  const cwd = input.host
  const url = source.url.at(-1)
  if (url !== undefined) {
    if (!holdsOnly(existing.url, url)) {
      yield* run(git, cwd, "mirror_origin_url", ["config", "remote.origin.url", url])
    }
    const wanted = source.fetch.length > 0 ? source.fetch.filter(Boolean) : [DEFAULT_ORIGIN_FETCH]
    if (existing.fetch.length !== wanted.length || existing.fetch.some((spec, index) => spec !== wanted[index])) {
      // `--unset-all` exits 5 when the key is absent; a fresh host has no fetch spec yet.
      yield* git.run(["config", "--unset-all", "remote.origin.fetch"], { cwd })
      for (const spec of wanted) {
        yield* run(git, cwd, "mirror_origin_fetch", ["config", "--add", "remote.origin.fetch", spec])
      }
    }
  }
  if (url !== undefined || existing.url.length > 0 || existing.pushurl.length > 0) {
    const target = yield* originTarget(input.canonical)
    const fingerprint = target?.fingerprint ?? ""
    const previous = yield* git.run(["config", "--get", "arena.originPushFingerprint"], { cwd })
    if (previous.text().trim() !== fingerprint) {
      yield* run(git, cwd, "remember_origin_push_target", [
        "config",
        "--replace-all",
        "arena.originPushFingerprint",
        fingerprint,
      ])
    }
    // HEAD is a file in this bare repository. No repository can exist below it.
    const disabled = pathToFileURL(join(input.host, "HEAD", "push-disabled-during-battle")).href
    if (!holdsOnly(existing.pushurl, disabled)) {
      yield* run(git, cwd, "disable_origin_push", ["config", "--replace-all", "remote.origin.pushurl", disabled])
    }
    // Git pushes to every effective URL, including values inherited from other config files.
    const effective = yield* read(git, input.worktree ?? cwd, "verify_origin_push", [
      "remote",
      "get-url",
      "--push",
      "--all",
      "origin",
    ])
    if (effective !== disabled) {
      return yield* Effect.fail(
        new OperationError("verify_origin_push", "Could not disable pushes to the contestant's origin."),
      )
    }
  }
  return url !== undefined
})

const listHostRefs = Effect.fn("ArenaGit.listHostRefs")(function* (git: Git.Interface, host: string) {
  const both = yield* read(git, host, "read_host_mirrored_refs", [
    "for-each-ref",
    REF_LIST_FORMAT,
    ...MIRRORED_NAMESPACES,
    REF_SNAPSHOT_ROOT,
  ])
  const listing = refLinesUnder(both, MIRRORED_NAMESPACES)
  const snapshot = refLinesUnder(both, [REF_SNAPSHOT_ROOT])
  const live = parseRefList(listing)
  // A symbolic ref carries no object of its own; `refs/remotes/origin/HEAD` appears to move only
  // because `refs/remotes/origin/main` moved, and that is reported under its own name. Recording
  // one would make carry-over write the target a second time, under a name nobody asked about.
  for (const ref of parseSymbolicRefs(listing).keys()) live.delete(ref)
  for (const ref of Array.from(live.keys())) {
    if (ref.startsWith(SIDE_BRANCH_PREFIX)) live.delete(ref)
  }
  return { live, start: parseRefList(snapshot) }
})

/**
 * Record where every host branch, tag, and remote-tracking ref points at side setup, under
 * `refs/agent-duel/start/`. Git keeps no such record itself. The refs live in the host rather
 * than in memory or the store, so `finalize` can read them later without the store. Side
 * branches (`agent-duel/*`) and symbolic refs are not recorded. A previous snapshot is replaced.
 */
export const snapshotHostRefs = Effect.fn("ArenaGit.snapshotHostRefs")(function* (input: { readonly host: string }) {
  const git = yield* Git.Service
  const { live, start } = yield* listHostRefs(git, input.host)
  const deletes = Array.from(start.keys(), (ref) => `delete ${ref}`)
  const updates = Array.from(live, ([ref, oid]) => `update ${REF_SNAPSHOT_ROOT}${refTail(ref)} ${oid}`)
  // Two transactions rather than one, for the same reason `mirrorCanonicalRefs` splits its own:
  // a previous snapshot of `refs/heads/foo` and a new one of `refs/heads/foo/bar` cannot be
  // deleted and created together, and git fails the whole transaction rather than the one ref.
  // The cost is a window in which a crash leaves no snapshot, which makes the next diff report
  // every ref as created -- a wrong report, and no write to the developer's repository.
  yield* updateRefs(git, input.host, "clear_ref_snapshot", deletes)
  yield* updateRefs(git, input.host, "write_ref_snapshot", updates)
  return { count: updates.length }
})

/**
 * The refs a contestant moved, created, or deleted since `snapshotHostRefs`, by full name.
 * `exclude` names the refs the promotion handles itself: the chat branch and the branch the
 * contestant ended on. Side branches and symbolic refs are never reported. Object ids are compared
 * as `for-each-ref` reports them, so an annotated tag is its tag object.
 */
export const diffHostRefs = Effect.fn("ArenaGit.diffHostRefs")(function* (input: {
  readonly host: string
  readonly exclude: readonly string[]
}) {
  const git = yield* Git.Service
  const { live, start } = yield* listHostRefs(git, input.host)
  const excluded = new Set(input.exclude)
  const names = new Set<string>(live.keys())
  for (const ref of start.keys()) names.add(`refs/${ref.slice(REF_SNAPSHOT_ROOT.length)}`)
  const changes: RefChange[] = []
  for (const ref of Array.from(names).sort()) {
    if (excluded.has(ref)) continue
    const before = start.get(`${REF_SNAPSHOT_ROOT}${refTail(ref)}`)
    const after = live.get(ref)
    if (before === after) continue
    changes.push({ ref, ...(before ? { before } : {}), ...(after ? { after } : {}) })
  }
  return changes as readonly RefChange[]
})

type PrivateRefImport = {
  readonly canonical: string
  readonly sourceRepository: string
  readonly sourceRef: string
  readonly destinationRef: string
  readonly expected: string
}

type PrivateRefImportItem = Omit<PrivateRefImport, "canonical"> & {
  readonly objectType?: "commit" | "tree"
  readonly previous?: string
}

/** The object each of `refs` that exists points to; a symbolic ref reads as its target's. */
const readRefValues = Effect.fn("ArenaGit.readRefValues")(function* (
  git: Git.Interface,
  root: string,
  refs: readonly string[],
) {
  const values = new Map<string, string>()
  const wanted = new Set(refs)
  // A name is also a prefix pattern for `for-each-ref`, so only exact names are kept. Batches keep
  // the command line short on Windows.
  for (let index = 0; index < refs.length; index += 100) {
    const listed = yield* read(git, root, "inspect_imported_result_ref", [
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      ...refs.slice(index, index + 100),
    ])
    for (const line of listed.split("\n")) {
      const space = line.indexOf(" ")
      if (space < 0) continue
      const name = line.slice(space + 1)
      if (wanted.has(name)) values.set(name, line.slice(0, space))
    }
  }
  return values
})

/**
 * Fetch arguments that keep a project's uncommitted files out of the pack, and the extra commits to
 * ask for. A fetch leaves out the files of a commit both sides have only where that commit is a
 * parent of one it sends. The base snapshot holds those files and no result descends from it, so
 * Git sent the whole project back on every save. That took minutes for a large project, even when the
 * side had changed nothing, and any unreadable file in the side's copy failed the save.
 *
 * So each result's tree is also asked for as a child of the snapshot. Git offers what it has newest
 * first and stops as soon as the other side can place every commit asked for, which can be before it
 * reaches the snapshot; a copy of the snapshot dated after everything else is offered first. The
 * commits have no ref, so git's own cleanup removes them.
 */
const snapshotFetch = Effect.fn("ArenaGit.snapshotFetch")(function* (
  git: Git.Interface,
  root: string,
  source: string,
  base: string,
  trees: readonly string[],
) {
  const tree = `${base}^{tree}`
  const [known, , ...children] = yield* Effect.all(
    [
      treeCommit(git, root, tree, base, newestDate),
      treeCommit(git, source, tree, base, newestDate),
      ...trees.map((item) => treeCommit(git, source, item, base)),
    ],
    { concurrency: "unbounded" },
  )
  return { args: [`--negotiation-tip=${known}`, "--negotiation-tip=refs/*"], children }
})

/**
 * Import refs from contestant repositories into the canonical one with one listing of the
 * destinations, one object lookup and one fetch per source path, and one ref transaction. A hosted
 * side names two paths, its host and its worktree, since only the worktree knows its `HEAD`.
 * A side's finalization imports several refs; one git process costs tens of milliseconds on
 * Windows, and importing them one at a time took six or more each. The transaction is atomic: a refused
 * name or a destination that moved underneath imports none of them.
 */
const importPrivateRefs = Effect.fn("ArenaGit.importPrivateRefs")(function* (
  canonical: string,
  inputs: readonly PrivateRefImportItem[],
  base?: string,
) {
  if (inputs.length === 0) return [] as string[]
  const git = yield* Git.Service
  const root = yield* readRoot(git, canonical, "find_import_result_root")
  const existing = yield* readRefValues(
    git,
    root,
    inputs.map((input) => input.destinationRef),
  )
  const oids: (string | undefined)[] = inputs.map(() => undefined)
  const pending: number[] = []
  for (const [index, input] of inputs.entries()) {
    const current = existing.get(input.destinationRef)
    // A winner ref already in place needs nothing from its host, which may be gone by now.
    if (current === input.expected && !input.objectType) {
      oids[index] = input.expected
      continue
    }
    if (current && current !== input.expected && current !== input.previous) {
      return yield* Effect.fail(
        new OperationError(
          "import_result_ref",
          `Destination result ref ${input.destinationRef} already points to ${current}`,
        ),
      )
    }
    pending.push(index)
  }

  const sources = new Map<string, number[]>()
  for (const index of pending) {
    const source = inputs[index]!.sourceRepository
    sources.set(source, [...(sources.get(source) ?? []), index])
  }
  const fetches = new Map<string, Set<string>>()
  for (const [source, indexes] of sources) {
    const revisions = indexes.map((index) => {
      const input = inputs[index]!
      return input.objectType ? `${input.sourceRef}^{${input.objectType}}` : input.sourceRef
    })
    const looked = yield* read(git, source, "read_source_result_commit", ["cat-file", "--batch-check=%(objectname)"], {
      stdin: Stream.make(new TextEncoder().encode(`${revisions.join("\n")}\n`)),
    })
    const lines = looked.split("\n").map((line) => line.trim())
    for (const [position, index] of indexes.entries()) {
      const input = inputs[index]!
      const oid = lines[position] ?? ""
      // `<revision> missing` or `<revision> ambiguous` instead of an object name.
      if (!/^[0-9a-f]{40,64}$/.test(oid)) {
        return yield* Effect.fail(
          new OperationError("read_source_result_commit", oid || `${revisions[position]} missing`),
        )
      }
      if (oid !== input.expected) {
        return yield* Effect.fail(
          new OperationError("verify_source_result_commit", `Source result changed from ${input.expected} to ${oid}`),
        )
      }
      oids[index] = oid
      if (existing.get(input.destinationRef) !== oid) fetches.set(source, (fetches.get(source) ?? new Set()).add(oid))
    }
  }

  const writes = pending.filter((index) => existing.get(inputs[index]!.destinationRef) !== oids[index])
  if (writes.length === 0) return oids as string[]
  // Fetch only the verified objects. A fetch refspec outside heads/tags can overwrite even without
  // '+', including a ref created after the reads above or one of a different object type.
  for (const [source, wanted] of fetches) {
    const trees = pending.flatMap((index) => {
      const input = inputs[index]!
      return input.sourceRepository === source && input.objectType ? [`${oids[index]}^{tree}`] : []
    })
    // Without the snapshot on both sides the whole project is sent, as for any other fetch.
    const snapshot =
      base && trees.length > 0
        ? yield* snapshotFetch(git, root, source, base, trees).pipe(Effect.catch(() => Effect.succeed(undefined)))
        : undefined
    const args = ["fetch", "--stdin", "--no-tags", "--no-write-fetch-head", ...(snapshot?.args ?? []), source]
    yield* run(git, root, "import_result_ref", args, {
      stdin: Stream.make(new TextEncoder().encode(`${[...wanted, ...(snapshot?.children ?? [])].join("\n")}\n`)),
    })
  }
  const lines = writes.map((index) => {
    const ref = inputs[index]!.destinationRef
    const current = existing.get(ref)
    return current ? `update ${ref} ${oids[index]} ${current}` : `create ${ref} ${oids[index]}`
  })
  const updated = yield* git.run(["update-ref", "--no-deref", "--stdin"], {
    cwd: root,
    stdin: Stream.make(new TextEncoder().encode(`${lines.join("\n")}\n`)),
  })
  if (updated.exitCode !== 0) {
    // Another import of the same results may have published them first; anything else is a refusal.
    const after = yield* readRefValues(
      git,
      root,
      writes.map((index) => inputs[index]!.destinationRef),
    )
    if (writes.some((index) => after.get(inputs[index]!.destinationRef) !== oids[index])) {
      return yield* Effect.fail(new OperationError("import_result_ref", updated.stderr.toString("utf8").trim()))
    }
  }
  return oids as string[]
})

const importPrivateRef = Effect.fn("ArenaGit.importPrivateRef")(function* (
  input: PrivateRefImportItem & { readonly canonical: string },
) {
  const [oid] = yield* importPrivateRefs(input.canonical, [input])
  return oid!
})

/** Preserve the exact ref object, including an annotated tag, without replacing an existing ref. */
export const importWinnerRef = Effect.fn("ArenaGit.importWinnerRef")(function* (input: PrivateRefImport) {
  yield* importPrivateRef(input)
})

/** One ref of `importResultRefs`: a result ref is re-verified at its source, a winner ref is kept once in place. */
export type ResultRefImport =
  | {
      readonly kind: "result"
      readonly sourceRepository: string
      readonly sourceRef: string
      readonly destinationRef: string
      readonly expectedCommit: string
      readonly objectType?: "commit" | "tree"
      /** Previous admitted destination value when finalization is continuing the same run. */
      readonly expectedDestinationCommit?: string
    }
  | {
      readonly kind: "winner"
      readonly sourceRepository: string
      readonly sourceRef: string
      readonly destinationRef: string
      readonly expected: string
    }

/**
 * `importResultRef` and `importWinnerRef` for several refs at once, all or none: one fetch per
 * source path and one ref transaction.
 */
export const importResultRefs = Effect.fn("ArenaGit.importResultRefs")(function* (input: {
  readonly canonical: string
  readonly refs: readonly ResultRefImport[]
  /** The snapshot the side started from, where it holds files the project never committed. */
  readonly base?: string
}) {
  return yield* importPrivateRefs(
    input.canonical,
    input.refs.map((ref) =>
      ref.kind === "result"
        ? {
            sourceRepository: ref.sourceRepository,
            sourceRef: ref.sourceRef,
            destinationRef: ref.destinationRef,
            expected: ref.expectedCommit,
            objectType: ref.objectType ?? "commit",
            previous: ref.expectedDestinationCommit,
          }
        : {
            sourceRepository: ref.sourceRepository,
            sourceRef: ref.sourceRef,
            destinationRef: ref.destinationRef,
            expected: ref.expected,
          },
    ),
    input.base,
  )
})

/** A ref the winner changed, measured against the developer's repository for `decideRef`. */
export type ObservedRef = RefObservation & {
  readonly ref: string
  /** Where the ref was when the contestant's host was set up. */
  readonly start?: string
  /** Where the winner left it. */
  readonly agent?: string
  /** Where the developer's repository has it now. */
  readonly yours?: string
  /** The other worktree that has this branch checked out. */
  readonly checkedOutAt?: string
  /** Commits on the developer's ref that the agent's would no longer have, for the callout's words. */
  readonly lost?: number
  /** Subjects of the newest of those commits, up to three, newest first. */
  readonly lostSubjects?: readonly string[]
  /** The subject of the commit the agent left the ref on. */
  readonly agentSubject?: string
  /** Changes whenever any input to the decision changes, so a stored answer can be matched to it. */
  readonly fingerprint: string
}

function refNamespace(ref: string): RefNamespace | undefined {
  if (ref.startsWith(HEADS_PREFIX)) return "branch"
  if (ref.startsWith(TAGS_PREFIX)) return "tag"
  if (ref.startsWith(REMOTES_PREFIX)) return "remote"
  return undefined
}

function refFingerprint(values: readonly (string | undefined)[]) {
  return values.map((value) => value ?? "-").join(":")
}

const firstParentChain = Effect.fn("ArenaGit.firstParentChain")(function* (
  git: Git.Interface,
  root: string,
  base: string,
  tip: string,
) {
  const listing = yield* read(git, root, "read_ref_replay_chain", [
    "rev-list",
    "--first-parent",
    "--reverse",
    `${base}..${tip}`,
  ])
  return listing.split(/\r?\n/).filter(Boolean)
})

/** The paths replaying `base..tip` onto `onto` would conflict on; empty when it replays cleanly. */
const replayClash = Effect.fn("ArenaGit.replayClash")(function* (
  git: Git.Interface,
  root: string,
  input: { readonly base: string; readonly tip: string; readonly onto: string },
) {
  const chain = yield* firstParentChain(git, root, input.base, input.tip)
  const replayed = yield* replayCommits(git, root, input.onto, chain, true)
  return replayed.conflict ?? []
})

/** The paths replaying the first-parent commits `base..tip` onto `onto` would conflict on. */
export const replayConflicts = Effect.fn("ArenaGit.replayConflicts")(function* (input: {
  readonly canonical: string
  readonly base: string
  readonly tip: string
  readonly onto: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_replay_root")
  return yield* replayClash(git, root, input)
})

const mergeBase = Effect.fn("ArenaGit.mergeBase")(function* (git: Git.Interface, root: string, a: string, b: string) {
  const result = yield* git.run(["merge-base", a, b], { cwd: root })
  if (result.exitCode === 0) return output(result)
  if (result.exitCode === 1) return undefined
  const detail = result.stderr.toString("utf8").trim() || "Failed to find a merge base"
  return yield* Effect.fail(new OperationError("inspect_merge_base", detail))
})

/**
 * Measure every ref the winner changed against the developer's repository, without writing.
 * The winner's objects are read from its imported refs under `sourceRefPrefix`. Symbolic refs and
 * refs outside the carried namespaces are returned as skips: `diffHostRefs` produces neither, so
 * only a change stored by an older version reaches them.
 */
export const observeWinnerRefs = Effect.fn("ArenaGit.observeWinnerRefs")(function* (input: {
  readonly canonical: string
  readonly changes: readonly RefChange[]
  /** Each change's object is read from `<prefix>/<ref without refs/>`. */
  readonly sourceRefPrefix: string
  /** The branch the trunk has checked out once the winner is applied. */
  readonly checkoutBranch?: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_observe_refs_root")
  const trunk = resolve(root)
  const checkedOut = new Map<string, string>(
    (yield* inspectWorktrees(git, root)).flatMap((item) =>
      item.branch && resolve(item.path) !== trunk ? [[`${HEADS_PREFIX}${item.branch}`, item.path] as const] : [],
    ),
  )
  const listing = yield* read(git, root, "read_canonical_refs", ["for-each-ref", REF_LIST_FORMAT, ...MIRRORED_NAMESPACES])
  const current = parseRefList(listing)
  const symbolic = parseSymbolicRefs(listing)
  const ancestor = (base: string, head: string) => isAncestor(git, root, base, head)
  const refs: ObservedRef[] = []
  const skipped: RefOutcome[] = []
  for (const change of input.changes) {
    const { ref } = change
    const namespace = refNamespace(ref)
    if (!namespace) {
      skipped.push({ ref, action: "skipped", reason: `${refLabel(ref)} is outside the refs a battle carries over.` })
      continue
    }
    const target = symbolic.get(ref)
    if (target) {
      skipped.push({ ref, action: "skipped", reason: `${refLabel(ref)} is a symbolic ref for ${refLabel(target)}.` })
      continue
    }
    const start = change.before
    const agent = change.after
    const yours = current.get(ref)
    // Git cannot hold `a` and `a/b` at once. A name the developer's repository already uses as a
    // directory, or under one, cannot be written and would refuse the whole transaction.
    const collision =
      agent && !yours
        ? Array.from(current.keys()).find((other) => other.startsWith(`${ref}/`) || ref.startsWith(`${other}/`))
        : undefined
    if (collision) {
      skipped.push({ ref, action: "skipped", reason: `${refLabel(ref)} could not be written: '${collision}' exists.` })
      continue
    }
    if (agent) {
      const source = yield* git.run(["rev-parse", "--verify", "--quiet", `${input.sourceRefPrefix}/${refTail(ref)}`], {
        cwd: root,
      })
      if (source.exitCode !== 0 || output(source) !== agent) {
        return yield* Effect.fail(
          new OperationError("winner_ref_missing", `The imported object of ${refLabel(ref)} is missing or changed`),
        )
      }
    }
    // A tag names one object, so any move is a rewrite; branches and remote-tracking refs are
    // commit lines and are measured by ancestry.
    const lineage = namespace !== "tag"
    let agentMove: AgentMove = "rewrote"
    if (!start) agentMove = "created"
    else if (!agent) agentMove = "deleted"
    else if (lineage && (yield* ancestor(start, agent))) agentMove = "added"
    let yourMove: YourMove = "rewrote"
    if (yours === start) yourMove = "untouched"
    else if (!start) yourMove = "created"
    else if (!yours) yourMove = "deleted"
    else if (lineage && (yield* ancestor(start, yours))) yourMove = "added"
    const bothGone = agent === undefined && yours === undefined
    // Holding the agent's tip settles a rewrite only when that tip is new. A rewind lands on a
    // commit the battle started with, which the developer's branch holds without having taken it.
    const containsAgent =
      agent !== undefined &&
      yours !== undefined &&
      lineage &&
      (yield* ancestor(agent, yours)) &&
      (agentMove !== "rewrote" || !start || !(yield* ancestor(agent, start)))
    const settled = agent === yours || bothGone || containsAgent
    // Only an untouched ref, or one the developer moved forward along the same line, may follow
    // the agent forward: a ref they rewound is an ancestor of the agent's tip too, and following
    // the agent would undo that rewind.
    const followsYours = yours === undefined ? start === undefined : lineage && !!agent && (yield* ancestor(yours, agent))
    const fastForward = agent !== undefined && (yours === start || yourMove === "added") && followsYours
    const clash: ObservedRef["clash"] = {}
    if (!settled && lineage && agent && yours) {
      if (agentMove === "added" || agentMove === "created") {
        const base = start ?? (yield* mergeBase(git, root, yours, agent))
        if (base) clash.agent_on_yours = yield* replayClash(git, root, { base, tip: agent, onto: yours })
      }
      if (agentMove === "rewrote" && yourMove === "added" && start) {
        clash.yours_on_agent = yield* replayClash(git, root, { base: start, tip: yours, onto: agent })
      }
    }
    const checkedOutAt = namespace === "branch" ? checkedOut.get(ref) : undefined
    // What the developer would see change, in their terms: commits that leave the ref, and where
    // it lands. Only for a ref that is still a question.
    let described:
      | { lost: number; lostSubjects: readonly string[]; rewound: boolean; agentSubject: string }
      | undefined
    if (!settled && agent && yours) {
      const lost = Number(yield* read(git, root, "count_lost_commits", ["rev-list", "--count", `${agent}..${yours}`]))
      const subjects = lost > 0 ? yield* read(git, root, "read_lost_subjects", ["log", "-3", "--format=%s", `${agent}..${yours}`]) : ""
      described = {
        lost,
        lostSubjects: subjects.split("\n").filter(Boolean),
        rewound: yield* ancestor(agent, yours),
        agentSubject: yield* read(git, root, "read_agent_subject", ["log", "-1", "--format=%s", agent]),
      }
    }
    refs.push({
      ref,
      namespace,
      agentMove,
      yourMove,
      settled,
      fastForward,
      checkout: input.checkoutBranch !== undefined && ref === `${HEADS_PREFIX}${input.checkoutBranch}`,
      checkedOutElsewhere: checkedOutAt !== undefined,
      clash,
      ...(start ? { start } : {}),
      ...(agent ? { agent } : {}),
      ...(yours ? { yours } : {}),
      ...(checkedOutAt ? { checkedOutAt } : {}),
      ...(described ?? {}),
      fingerprint: refFingerprint([start, agent, yours, checkedOutAt]),
    })
  }
  return { refs: refs as readonly ObservedRef[], skipped: skipped as readonly RefOutcome[] }
})

/**
 * Where a branch the trunk may switch to stands: its tip, and the other worktree that has it
 * checked out. Both are undefined for a name that does not exist or is free.
 */
export const inspectBranchTarget = Effect.fn("ArenaGit.inspectBranchTarget")(function* (input: {
  readonly canonical: string
  readonly branch: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_branch_target_root")
  const ref = `${HEADS_PREFIX}${input.branch}`
  const valid = yield* git.run(["check-ref-format", ref], { cwd: root })
  if (valid.exitCode !== 0) return { valid: false as const }
  const tip = yield* git.run(["rev-parse", "--verify", "--quiet", ref], { cwd: root })
  if (tip.exitCode !== 0 && tip.exitCode !== 1) {
    return yield* Effect.fail(new OperationError("inspect_branch_target", `Failed to inspect ${input.branch}`))
  }
  const trunk = resolve(root)
  const checkedOutAt = (yield* inspectWorktrees(git, root)).find(
    (item) => item.branch === input.branch && resolve(item.path) !== trunk,
  )?.path
  return {
    valid: true as const,
    ...(tip.exitCode === 0 ? { tip: output(tip) } : {}),
    ...(checkedOutAt ? { checkedOutAt } : {}),
  }
})

/** One ref write the developer accepted, with the values it was decided on. */
export type RefWrite = Pick<ObservedRef, "ref" | "start" | "agent" | "yours" | "checkedOutAt"> & {
  readonly action: Exclude<BranchAction, "yours" | "combine">
}

/** Where the commit a write replaces is kept: `<prefix>/<ref without refs/>`. */
export function refBackupName(prefix: string, ref: string) {
  return `${prefix}/${refTail(ref)}`
}

/** The trunk's own branch as the plan moves it; the checkout writes it, not the ref transaction. */
export type CheckoutMove = {
  readonly ref: string
  /** The branch's tip before the vote; absent for a branch the vote creates. */
  readonly before?: string
  readonly how?: "agent_on_yours" | "yours_on_agent"
}

/**
 * Report what the checkout did to its branch, in the terms `writeWinnerRefs` reports the others.
 * A plain fast-forward is the ordinary battle and is not reported. Commits the branch no longer
 * reaches are kept under `backupPrefix`, as a ref write keeps them.
 */
export const reportCheckoutMove = Effect.fn("ArenaGit.reportCheckoutMove")(function* (input: {
  readonly canonical: string
  readonly move: CheckoutMove
  readonly after: string
  readonly backupPrefix: string
}) {
  const git = yield* Git.Service
  const { ref, before, how } = input.move
  if (before === input.after) return undefined
  if (!before) return { ref, action: "created" } satisfies RefOutcome
  const root = yield* readRoot(git, input.canonical, "find_report_checkout_root")
  const removed = (yield* isAncestor(git, root, before, input.after))
    ? 0
    : Number.parseInt(yield* read(git, root, "count_replaced_checkout_commits", ["rev-list", "--count", `${input.after}..${before}`]), 10)
  if (removed === 0 && !how) return undefined
  const backupRef = refBackupName(input.backupPrefix, ref)
  if (removed > 0) yield* run(git, root, "keep_replaced_checkout_tip", ["update-ref", backupRef, before])
  return {
    ref,
    action: "updated",
    ...(removed > 0 ? { removed, backupRef } : {}),
    ...(how ? { how } : {}),
  } satisfies RefOutcome
})

/**
 * Write every accepted ref in one `update-ref` transaction, so they all land or none does. Each
 * update is guarded by the value the decision was made on; a ref that moved since then fails the
 * whole write rather than being overwritten. The value a write replaces is kept under
 * `backupPrefix` in the same transaction. A branch another worktree has checked out is taken by
 * detaching that worktree at its commit first, which leaves its index and files alone; a failed
 * transaction attaches it again.
 */
export const writeWinnerRefs = Effect.fn("ArenaGit.writeWinnerRefs")(function* (input: {
  readonly canonical: string
  readonly writes: readonly RefWrite[]
  readonly backupPrefix: string
}) {
  const held = yield* holdWinnerRefs(input)
  return yield* held.commit
})

/** Winner refs Git has locked and checked, written by `commit`, released by `abort`. */
export interface HeldWinnerRefs {
  readonly commit: Effect.Effect<readonly RefOutcome[], OperationError>
  readonly abort: Effect.Effect<void>
}

/**
 * `writeWinnerRefs` in two steps. This one works out every write and has Git lock and check them;
 * nothing is written. The service holds them while it writes the checkout, so a ref that moved
 * or is locked by another Git process fails before the checkout changes, not after.
 *
 * The branch the trunk is on is only checked here, when the winner moved it and then switched away.
 * Git locks `HEAD` along with the branch it names, so holding that branch would block the switch to
 * the winner's. `commit` runs after the switch and writes every ref in one new transaction; each old
 * value is checked again there, and a refusal undoes the checkout like any other.
 */
export const holdWinnerRefs = Effect.fn("ArenaGit.holdWinnerRefs")(function* (input: {
  readonly canonical: string
  readonly writes: readonly RefWrite[]
  readonly backupPrefix: string
}) {
  const git = yield* Git.Service
  if (input.writes.length === 0) {
    return { commit: Effect.succeed([] as readonly RefOutcome[]), abort: Effect.void } satisfies HeldWinnerRefs
  }
  const root = yield* readRoot(git, input.canonical, "find_write_refs_root")
  const current = yield* readBranch(git, root)
  const trunkRef = current && `${HEADS_PREFIX}${current}`
  const lines: string[] = []
  const unheld = new Set<string>()
  const outcomes: RefOutcome[] = []
  for (const write of input.writes) {
    const add = (line: string) => {
      lines.push(line)
      if (write.ref === trunkRef) unheld.add(line)
    }
    if (write.ref === trunkRef) {
      const now = (yield* readRefValues(git, root, [write.ref])).get(write.ref)
      if (now !== write.yours) {
        return yield* Effect.fail(
          new OperationError(
            "write_winner_refs",
            `${refLabel(write.ref)} is at ${now ?? "no commit"} but expected ${write.yours ?? "none"}`,
          ),
        )
      }
    }
    let target = write.agent
    if (write.action !== "agent") {
      const onto = write.action === "agent_on_yours" ? write.yours : write.agent
      const tip = write.action === "agent_on_yours" ? write.agent : write.yours
      const base = write.action === "agent_on_yours" ? (write.start ?? (onto && tip ? yield* mergeBase(git, root, onto, tip) : undefined)) : write.start
      if (!onto || !tip || !base) {
        return yield* Effect.fail(new OperationError("write_winner_refs", `${refLabel(write.ref)} cannot be combined`))
      }
      const replayed = yield* replayCommits(git, root, onto, yield* firstParentChain(git, root, base, tip), true)
      if (replayed.conflict) {
        return yield* Effect.fail(
          new OperationError("write_winner_refs", `${refLabel(write.ref)} no longer combines cleanly`, replayed.conflict),
        )
      }
      target = replayed.head
    }
    const backupRef = write.yours ? refBackupName(input.backupPrefix, write.ref) : undefined
    if (write.yours && backupRef) add(`update ${backupRef} ${write.yours}`)
    if (!target) {
      if (write.yours) add(`delete ${write.ref} ${write.yours}`)
      outcomes.push({ ref: write.ref, action: "deleted", ...(backupRef ? { backupRef } : {}) })
      continue
    }
    const zero = "0".repeat(target.length)
    add(`update ${write.ref} ${target} ${write.yours ?? zero}`)
    const removed =
      write.yours === undefined || (yield* isAncestor(git, root, write.yours, target))
        ? 0
        : Number.parseInt(yield* read(git, root, "count_replaced_commits", ["rev-list", "--count", `${target}..${write.yours}`]), 10)
    outcomes.push({
      ref: write.ref,
      action: write.yours ? "updated" : "created",
      ...(removed > 0 && backupRef ? { removed, backupRef } : {}),
      ...(write.action === "agent" ? {} : { how: write.action }),
    })
  }
  const hold = lines.filter((line) => !unheld.has(line))
  const transaction: HeldRefTransaction =
    hold.length > 0
      ? yield* holdRefTransaction(root, hold.join("\n"))
      : { commit: Effect.succeed(undefined), abort: Effect.void }
  const writeAll = transaction.abort.pipe(
    Effect.andThen(holdRefTransaction(root, lines.join("\n"))),
    Effect.flatMap((all) => all.commit),
    Effect.catch((refusal) => Effect.succeed(refusal.message)),
  )
  const commit = Effect.gen(function* () {
    const detached: { readonly path: string; readonly ref: string }[] = []
    const reattach = Effect.forEach(detached, (item) => git.run(["symbolic-ref", "HEAD", item.ref], { cwd: item.path }))
    for (const write of input.writes) {
      if (!write.checkedOutAt) continue
      const head = yield* read(git, write.checkedOutAt, "read_taken_worktree_head", ["rev-parse", "--verify", "HEAD"]).pipe(
        Effect.tapError(() => Effect.andThen(reattach, transaction.abort)),
      )
      yield* run(git, write.checkedOutAt, "detach_taken_worktree", ["update-ref", "--no-deref", "HEAD", head, head]).pipe(
        Effect.tapError(() => Effect.andThen(reattach, transaction.abort)),
      )
      detached.push({ path: write.checkedOutAt, ref: write.ref })
    }
    const refused = yield* unheld.size > 0 ? writeAll : transaction.commit
    if (refused) {
      yield* reattach
      return yield* Effect.fail(new OperationError("write_winner_refs", refused))
    }
    return outcomes as readonly RefOutcome[]
  })
  return { commit, abort: transaction.abort } satisfies HeldWinnerRefs
})

/**
 * Reset a persistent side branch to the frozen base. Git refuses to move a branch checked
 * out in another worktree; inspect the shared worktree registry first so callers get a
 * useful operation error and never bypass that protection with `update-ref`.
 */
export const resetSideBranch = Effect.fn("ArenaGit.resetSideBranch")(function* (
  input: Omit<SideBranchInput, "worktree">,
) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.repository, "find_repository_root")
  yield* run(git, root, "validate_side_branch", ["check-ref-format", input.branch])
  const worktrees = yield* inspectWorktrees(git, root)
  const checkedOut = worktrees.find((item) => item.branch === input.branch)
  if (checkedOut) {
    return yield* Effect.fail(
      new OperationError("reset_side_branch", `Side branch ${input.branch} is checked out at ${checkedOut.path}`),
    )
  }
  const existing = yield* git.run(["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`], { cwd: root })
  const args =
    existing.exitCode === 0
      ? ["branch", "--force", input.branch, input.baseCommit]
      : ["branch", input.branch, input.baseCommit]
  if (existing.exitCode !== 0 && existing.exitCode !== 1) {
    return yield* Effect.fail(new OperationError("inspect_side_branch", "Failed to inspect side branch"))
  }
  yield* run(git, root, "reset_side_branch", args)
  const commit = yield* read(git, root, "verify_side_branch", ["rev-parse", `refs/heads/${input.branch}`])
  if (commit !== input.baseCommit) {
    return yield* Effect.fail(new OperationError("verify_side_branch", "Side branch reset did not reach frozen base"))
  }
  return { branch: input.branch, baseCommit: commit } satisfies SideBranchResult
})

/** Attach an already registered worktree to a persistent side branch after safety checks. */
export const attachSideBranch = Effect.fn("ArenaGit.attachSideBranch")(function* (input: SideBranchInput) {
  const git = yield* Git.Service
  const worktree = input.worktree
  if (!worktree) {
    return yield* Effect.fail(new OperationError("attach_side_branch", "A worktree is required to attach a side branch"))
  }
  const root = yield* readRoot(git, input.repository, "find_repository_root")
  const worktrees = yield* inspectWorktrees(git, root)
  // `inspectWorktrees` normalizes its paths; on Windows the caller's may differ in separator or case.
  const registeredPath = FSUtil.normalizePath(worktree)
  const target = worktrees.find((item) => item.path === registeredPath)
  if (!target) {
    return yield* Effect.fail(
      new OperationError("attach_side_branch", `Worktree is not registered: ${worktree}`),
    )
  }
  const checkedOut = worktrees.find((item) => item.branch === input.branch && item.path !== registeredPath)
  if (checkedOut) {
    return yield* Effect.fail(
      new OperationError("attach_side_branch", `Side branch ${input.branch} is checked out at ${checkedOut.path}`),
    )
  }
  yield* run(git, worktree, "attach_side_branch", ["checkout", "--force", input.branch])
  const branch = yield* read(git, worktree, "verify_attached_branch", [
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ])
  const commit = yield* read(git, worktree, "verify_attached_commit", ["rev-parse", "--verify", "HEAD"])
  if (branch !== input.branch || commit !== input.baseCommit) {
    return yield* Effect.fail(
      new OperationError("verify_attached_branch", "Attached side branch does not match frozen base"),
    )
  }
  return { branch, baseCommit: commit, worktree } satisfies SideBranchResult
})

/** Reset a side branch and, when provided, attach its prepared registered worktree. */
export const prepareSideBranch = Effect.fn("ArenaGit.prepareSideBranch")(function* (input: SideBranchInput) {
  const reset = yield* resetSideBranch(input)
  if (!input.worktree) return reset
  return yield* attachSideBranch({ ...input, ...reset })
})

/** Refresh a warm worktree while its persistent side branch remains attached there. */
export const refreshAttachedSide = Effect.fn("ArenaGit.refreshAttachedSide")(function* (input: SideBranchInput) {
  const git = yield* Git.Service
  if (!input.worktree) {
    return yield* Effect.fail(new OperationError("refresh_attached_side", "A worktree is required"))
  }
  const root = yield* readRoot(git, input.worktree, "find_warm_worktree")
  const branch = yield* readBranch(git, root)
  if (branch !== input.branch) {
    return yield* Effect.fail(
      new OperationError(
        "verify_warm_branch",
        `Warm worktree branch changed from ${input.branch} to ${branch ?? "a detached HEAD"}`,
      ),
    )
  }
  yield* run(git, root, "refresh_warm_branch", ["reset", "--hard", input.baseCommit])
  // A warm slot must become a copy of the new source, including deletions and
  // new omission decisions. Remove every old ignored/generated path as well as
  // untracked paths; the authoritative ignored seed is copied back afterward.
  yield* run(git, root, "clean_warm_worktree", ["clean", "-ffdx", "--", "."])
  const head = yield* read(git, root, "verify_warm_head", ["rev-parse", "--verify", "HEAD"])
  const tree = yield* read(git, root, "verify_warm_tree", ["rev-parse", "HEAD^{tree}"])
  if (head !== input.baseCommit) {
    return yield* Effect.fail(new OperationError("verify_warm_head", "Warm side did not reach the frozen base"))
  }
  return { worktree: root, branch, head, tree } satisfies WorktreeAttachment
})

/**
 * Refresh an isolated worktree without consulting the canonical repository's branch registry.
 * This is the safe path for detached contestants and repositories whose private worktree has
 * its own Git directory.
 */
export const refreshWorktree = Effect.fn("ArenaGit.refreshWorktree")(function* (input: {
  readonly worktree: string
  readonly baseCommit: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.worktree, "find_isolated_worktree")
  yield* run(git, root, "refresh_isolated_worktree", ["reset", "--hard", input.baseCommit])
  yield* run(git, root, "clean_isolated_worktree", ["clean", "-ffdx", "--", "."])
  const head = yield* read(git, root, "verify_isolated_head", ["rev-parse", "--verify", "HEAD"])
  const tree = yield* read(git, root, "verify_isolated_tree", ["rev-parse", "HEAD^{tree}"])
  if (head !== input.baseCommit) {
    return yield* Effect.fail(new OperationError("verify_isolated_head", "Isolated worktree did not reach base commit"))
  }
  const branch = yield* readBranch(git, root)
  return { worktree: root, ...(branch ? { branch } : {}), head, tree } satisfies WorktreeAttachment
})

/**
 * Check the frozen working tree out through the index, which then lists the snapshot's untracked
 * files as well. Git's own checkout replaces whatever untracked or ignored file, directory or
 * symlink stands where a snapshot path goes, never writes through a symlink, and removes the paths
 * the index held that the snapshot lacks; a patch applied instead refuses a path that already
 * exists, and an ignored copy of a file the snapshot un-ignores survives the clean before it.
 * Entries the checkout leaves unchanged keep their stat data, so only files that differ are
 * written. Submodules are never recursed into: a gitlink stays the empty directory
 * `git worktree add` leaves, whatever `submodule.recurse` says.
 */
function checkoutWorkingTree(git: Git.Interface, root: string, workingTree: string) {
  return run(git, root, "restore_contestant_worktree", [
    "read-tree",
    "--reset",
    "-u",
    "--no-recurse-submodules",
    workingTree,
  ])
}

/**
 * Replace the index with the frozen index tree and leave the files alone, which splits the checked
 * out working tree back into staged, unstaged and untracked paths. A one-tree read keeps the stat
 * data of every entry it does not change, so only the paths where the two trees disagree are
 * compared by content afterwards.
 */
function loadIndexTree(git: Git.Interface, root: string, indexTree: string) {
  return run(git, root, "restore_contestant_index", ["read-tree", "--reset", indexTree])
}

/** The first snapshot tree a restored contestant does not reproduce. */
function snapshotTreesMismatch(
  expected: { readonly indexTree: string; readonly workingTree: string },
  actual: { readonly indexTree: string; readonly workingTree: string },
) {
  if (actual.indexTree !== expected.indexTree) {
    return new OperationError("verify_contestant_index", "Contestant index does not match snapshot")
  }
  if (actual.workingTree !== expected.workingTree) {
    return new OperationError("verify_contestant_worktree", "Contestant worktree does not match snapshot")
  }
  return undefined
}

/**
 * Materialize a contestant's frozen starting state without changing its branch identity.
 * The frozen working tree is checked out first and the index tree loaded over it, which leaves
 * staged, unstaged, and nonignored-untracked paths represented separately.
 */
export const prepareContestantState = Effect.fn("ArenaGit.prepareContestantState")(function* (
  input: PrepareContestantStateInput,
) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.worktree, "find_contestant_worktree")
  const beforeBranch = yield* readBranch(git, root)
  const indexTree = yield* read(git, root, "verify_contestant_index_tree", ["rev-parse", `${input.indexTree}^{tree}`])
  const workingTree = yield* read(git, root, "verify_contestant_working_tree", ["rev-parse", `${input.workingTree}^{tree}`])
  yield* read(git, root, "verify_contestant_frozen_head", ["rev-parse", `${input.frozenHead}^{commit}`])

  yield* run(git, root, "reset_contestant_head", ["reset", "--hard", "--no-recurse-submodules", input.frozenHead])
  yield* checkoutWorkingTree(git, root, workingTree)
  // With the snapshot's untracked files in the index and its `.gitignore` files on disk.
  yield* run(git, root, "clean_contestant_worktree", ["clean", "-fd", "--", "."])
  if (indexTree !== workingTree) yield* loadIndexTree(git, root, indexTree)

  const head = yield* read(git, root, "verify_contestant_head", ["rev-parse", "--verify", "HEAD"])
  const afterBranch = yield* readBranch(git, root)
  if (head !== input.frozenHead) {
    return yield* Effect.fail(new OperationError("verify_contestant_head", "Contestant HEAD did not reach frozen HEAD"))
  }
  if (afterBranch !== beforeBranch) {
    return yield* Effect.fail(new OperationError("verify_contestant_branch", "Contestant branch identity changed"))
  }
  const afterIndexTree = yield* read(git, root, "verify_contestant_index", ["write-tree"])
  const afterWorkingTree = yield* readWorkingTree(git, root)
  const mismatch = snapshotTreesMismatch(
    { indexTree, workingTree },
    { indexTree: afterIndexTree, workingTree: afterWorkingTree },
  )
  if (mismatch) return yield* Effect.fail(mismatch)
  return {
    worktree: root,
    ...(afterBranch ? { branch: afterBranch } : {}),
    head,
    indexTree: afterIndexTree,
    workingTree: afterWorkingTree,
  } satisfies PreparedContestantState
})

const CONTESTANT_LOCATION = [
  "rev-parse",
  "--path-format=absolute",
  "--show-toplevel",
  "--absolute-git-dir",
  "--git-common-dir",
  "--git-path",
  "index",
]
const MAX_CLEAN_PASSES = 3
// Both the clean loop and snapshot retries recognize messages Git would otherwise translate.
const MESSAGES_UNTRANSLATED = { LC_ALL: "C" }
const LAYOUT_READ_CONCURRENCY = 64

type ContestantProbe = {
  readonly root: string
  readonly gitDir: string
  readonly indexFile: string
  readonly frozenHead: string
  readonly headTree: string
  readonly indexTree: string
  readonly workingTree: string
  /** HEAD's commit. Absent when HEAD does not resolve, as on an unborn branch. */
  readonly head?: string
  /** The ref HEAD finally resolves to, or `HEAD` when it is detached. Absent with `head`. */
  readonly headRef?: string
}

function succeeded(result: Git.Result, operation: string) {
  if (result.exitCode === 0) return Effect.succeed(result.text())
  const detail = result.stderr.toString("utf8").trim() || output(result) || `git exited with ${result.exitCode}`
  return Effect.fail(new OperationError(operation, detail))
}

/**
 * Resolve a kept contestant worktree and the objects its frozen state names, and refuse to go on
 * unless git would operate on that worktree's own linked checkout. Callers reset, clean and delete
 * next. A worktree whose `.git` went missing resolves to whatever repository encloses it, and a
 * `.git` naming another worktree's admin directory would move that worktree's branch and rewrite
 * its index; the developer's canonical checkout is a candidate for both.
 */
const probeContestant = Effect.fn("ArenaGit.probeContestant")(function* (
  git: Git.Interface,
  input: VerifyContestantStateInput,
) {
  const objects = [
    `${input.indexTree}^{tree}`,
    `${input.workingTree}^{tree}`,
    `${input.frozenHead}^{commit}`,
    `${input.frozenHead}^{tree}`,
  ]
  // One process in the common case. rev-parse gives up at the first argument it cannot resolve,
  // and HEAD is the one a kept worktree can lack (an unborn branch), so a failure is repeated
  // without it: a missing object then fails with its own message, and an unresolved HEAD is left
  // to the caller, which rewrites or reports it.
  const combined = yield* git.run([...CONTESTANT_LOCATION, ...objects, "HEAD", "--symbolic-full-name", "HEAD"], {
    cwd: input.worktree,
  })
  const lines =
    combined.exitCode === 0
      ? output(combined).split(/\r?\n/)
      : [
          ...(yield* read(git, input.worktree, "find_contestant_worktree", CONTESTANT_LOCATION)).split(/\r?\n/),
          ...(yield* read(git, input.worktree, "verify_contestant_objects", ["rev-parse", ...objects])).split(/\r?\n/),
        ]
  const [shownRoot, shownGitDir, shownCommonDir, shownIndexFile, indexTree, workingTree, frozenHead, headTree, head, headRef] =
    lines
  if (
    !shownRoot ||
    !shownGitDir ||
    !shownCommonDir ||
    !shownIndexFile ||
    !indexTree ||
    !workingTree ||
    !frozenHead ||
    !headTree
  ) {
    return yield* Effect.fail(
      new OperationError("find_contestant_worktree", `Unexpected rev-parse output: ${lines.join(" ")}`),
    )
  }
  // Git prints `C:/` paths on Windows, where Node's are `C:\`; elsewhere this keeps them as printed.
  const [root, gitDir, commonDir, indexFile] = [shownRoot, shownGitDir, shownCommonDir, shownIndexFile].map((path) =>
    FSUtil.normalizePath(path),
  )
  const expected = FSUtil.normalizePath(
    yield* Effect.promise(() => realpath(input.worktree).catch(() => resolve(input.worktree))),
  )
  if (root !== expected) {
    return yield* Effect.fail(
      new OperationError("verify_contestant_location", `Contestant worktree ${expected} resolves to ${root}`),
    )
  }
  // The admin directory's `gitdir` names the worktree it belongs to; relative since
  // `worktree.useRelativePaths`.
  const registered = yield* Effect.promise(() =>
    readFile(join(gitDir, "gitdir"), "utf8")
      .then((text) => realpath(dirname(resolve(gitDir, text.trim()))))
      .then((path) => FSUtil.normalizePath(path))
      .catch(() => undefined),
  )
  if (basename(dirname(gitDir)) !== "worktrees" || dirname(dirname(gitDir)) !== commonDir || registered !== root) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_location",
        `Contestant worktree ${root} is not the linked worktree registered at ${gitDir}`,
      ),
    )
  }
  return {
    root,
    gitDir,
    indexFile,
    frozenHead,
    headTree,
    indexTree,
    workingTree,
    ...(head && headRef ? { head, headRef } : {}),
  } satisfies ContestantProbe
})

/**
 * The ref HEAD names directly, from `symbolic-ref --quiet --no-recurse HEAD`: `HEAD` itself when it
 * is detached (exit 1). A git without `--no-recurse` (exit 129) leaves only the ref HEAD finally
 * resolves to. Undefined when HEAD cannot be read at all.
 */
function firstHeadRef(attached: Git.Result, probe: ContestantProbe) {
  if (attached.exitCode === 0) return output(attached)
  if (attached.exitCode === 1) return "HEAD"
  if (attached.exitCode === 129) return probe.headRef
  return undefined
}

/** Whether a `clean` pass removed a `.gitignore`, which can turn a file it hid into an untracked one. */
function removedIgnoreFile(listing: string) {
  return listing.split(/\r?\n/).some((line) => {
    if (!line.startsWith("Removing ")) return false
    const printed = line.slice("Removing ".length)
    const path = printed.startsWith('"') && printed.endsWith('"') ? printed.slice(1, -1) : printed
    return !path.endsWith("/") && foldName(path.slice(path.lastIndexOf("/") + 1)) === ".gitignore"
  })
}

/**
 * Remove untracked, nonignored files, directories and nested repositories until none is left.
 * One pass is not always enough: `clean` reads an untracked `.gitignore` before removing it, so a
 * file that rule hid survives the pass as ignored and is untracked after it. Only a removed
 * `.gitignore` changes what the next pass sees, and the pass prints what it removed, so another
 * pass runs exactly when it can find something, without a dry run after every pass.
 */
const cleanUntracked = Effect.fn("ArenaGit.cleanUntracked")(function* (git: Git.Interface, root: string) {
  const options = { env: MESSAGES_UNTRANSLATED }
  for (let pass = 1; ; pass++) {
    const removed = yield* read(git, root, "clean_contestant_worktree", ["clean", "-ffd", "--", "."], options)
    if (!removedIgnoreFile(removed)) return pass
    if (pass < MAX_CLEAN_PASSES) continue
    const left = yield* read(git, root, "clean_contestant_worktree", ["clean", "-n", "-ffd", "--", "."], options)
    if (!left) return pass
    return yield* Effect.fail(
      new OperationError("clean_contestant_worktree", `Untracked files survived ${MAX_CLEAN_PASSES} passes:\n${left}`),
    )
  }
})

/** APFS matches names case- and normalization-insensitively; this is the key it matches on. */
function foldName(name: string) {
  return name.normalize("NFC").toLowerCase()
}

/**
 * Paths the disk takes for one entry share this key. `foldName` alone misses ß for SS, a long s for an s and
 * one small Greek sigma for the other. Lower case comes first since ẞ gets to SS only through ß, and NFD
 * before it since upper case makes the iota under a Greek letter a letter of its own. The key also joins ı
 * and I, two files on disk, so `sameEntry` decides where that matters.
 */
function entryKey(path: string) {
  return foldName(path.normalize("NFD").toLowerCase().toUpperCase())
}

type TrackedLayout = {
  /** The names each directory holding snapshot paths must contain, by path ("" is the root). */
  readonly names: ReadonlyMap<string, ReadonlySet<string>>
  readonly gitlinks: ReadonlySet<string>
}

function trackedLayout(paths: Iterable<string>, gitlinks: Iterable<string>): TrackedLayout {
  const names = new Map<string, Set<string>>([["", new Set([".git"])]])
  for (const path of paths) {
    let child = path
    for (;;) {
      const slash = child.lastIndexOf("/")
      const parent = slash < 0 ? "" : child.slice(0, slash)
      const name = child.slice(slash + 1)
      const siblings = names.get(parent)
      // A name already recorded had its ancestors recorded with it.
      if (siblings?.has(name)) break
      if (siblings) siblings.add(name)
      else names.set(parent, new Set([name]))
      if (!parent) break
      child = parent
    }
  }
  return { names, gitlinks: new Set(gitlinks) }
}

/** `ls-tree -r -z` or `ls-files -s -z`, `-v` or not: the fields before the tab, and the path. */
function listedEntries(listing: string) {
  return listing.split("\0").flatMap((entry) => {
    const tab = entry.indexOf("\t")
    return tab < 0 ? [] : [{ fields: entry.slice(0, tab).split(" "), path: entry.slice(tab + 1) }]
  })
}

/** `ls-files -v -z`: the paths whose tag is not the plain cached `H`. */
function flaggedPaths(listing: string) {
  return listing.split("\0").flatMap((entry) => (entry && !entry.startsWith("H ") ? [entry.slice(2)] : []))
}

/** `missing` is an expected name with no entry at all; only sync acts on it. */
type LayoutFindingKind = "case" | "nested_git" | "gitlink" | "special" | "missing"

type LayoutFinding = {
  readonly kind: LayoutFindingKind
  readonly path: string
  /** What the disk calls it, for "case", and whether that is a folder. */
  readonly found?: string
  readonly folder?: boolean
}

/** The layout checks in the order verification reports them. */
const LAYOUT_CHECKS: readonly {
  readonly kind: LayoutFindingKind
  readonly operation: string
  readonly message: string
}[] = [
  {
    kind: "case",
    operation: "verify_contestant_name_case",
    message: "Names differ from the snapshot only in case or Unicode normalization",
  },
  {
    kind: "nested_git",
    operation: "verify_contestant_nested_git",
    message: "Nested .git entries in tracked directories",
  },
  { kind: "gitlink", operation: "verify_contestant_gitlinks", message: "Gitlink directories are not empty" },
  {
    kind: "special",
    operation: "verify_contestant_special_files",
    message: "FIFOs, sockets or device nodes in tracked directories",
  },
]

function isMissingPath(cause: unknown) {
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}

async function sameEntry(left: string, right: string) {
  const [a, b] = await Promise.all([
    lstat(left, { bigint: true }),
    lstat(right, { bigint: true }).catch(() => undefined),
  ])
  return b !== undefined && a.ino === b.ino && a.dev === b.dev
}

/** Wait for every promise to settle, then throw the first failure. */
async function settleAll(promises: readonly Promise<unknown>[]) {
  const failed = (await Promise.allSettled(promises)).find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

/**
 * Visit `items` with at most `limit` visits in flight. The first failure aborts `stop`, so no item
 * starts after it and the visits still running give up before their next change, and the call
 * settles only once all of them have ended.
 */
async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  stop: AbortController,
  visit: (item: T) => Promise<void>,
) {
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop.signal.aborted) {
      await visit(items[next++]).catch((cause: unknown) => {
        stop.abort(cause)
        throw cause
      })
    }
  }
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker))
  stop.signal.throwIfAborted()
}

/**
 * Walk every directory that holds snapshot paths and find what git cannot see there, repairing it
 * when `repair` is set. With `core.ignoreCase` git treats `Src/A.txt` as `src/a.txt`, so a case-
 * or normalization-only rename survives reset and clean and passes both tree checks; it is renamed
 * back through a temporary name. `.git` is invisible to every git walk, so a nested repository or
 * gitfile inside a tracked directory would capture every git command run below it. Git never
 * populates a gitlink in a linked worktree, and it neither tracks nor cleans FIFOs, sockets and
 * device nodes. Directories are visited level by level, parents first, so a directory has its
 * exact name before anything inside it is touched, and only real directories are entered: a
 * symlink that replaced a tracked directory is never followed. Every change first checks that
 * `signal` has not aborted and that no other visit has failed.
 */
async function walkLayout(root: string, layout: TrackedLayout, repair: boolean, signal: AbortSignal) {
  const stop = new AbortController()
  const abort = () => stop.abort(signal.reason)
  if (signal.aborted) abort()
  else signal.addEventListener("abort", abort, { once: true })
  const change = () => stop.signal.throwIfAborted()
  const findings: LayoutFinding[] = []
  try {
    let level = [""]
    while (level.length > 0) {
      const next: string[] = []
      await forEachLimited(level, LAYOUT_READ_CONCURRENCY, stop, async (directory) => {
        const expected = layout.names.get(directory)
        if (!expected) return
        const absolute = directory ? join(root, directory) : root
        const entries = await readdir(absolute, { withFileTypes: true }).catch((cause: unknown) => {
          if (isMissingPath(cause)) return undefined
          throw cause
        })
        if (!entries) return
        const at = (name: string) => (directory ? `${directory}/${name}` : name)
        const present = new Set(entries.map((entry) => entry.name))
        const absent = new Map<string, string>()
        for (const name of expected) if (!present.has(name)) absent.set(foldName(name), name)
        for (const entry of entries) {
          let name = entry.name
          const exact = expected.has(name) ? undefined : absent.get(foldName(name))
          // Same inode under both names means the filesystem matched them; on a case-sensitive one
          // the two are different files and the extra one is not the snapshot's.
          if (exact !== undefined && (await sameEntry(join(absolute, name), join(absolute, exact)))) {
            findings.push({ kind: "case", path: at(exact), found: name, folder: entry.isDirectory() })
            if (repair) {
              const temporary = join(absolute, `.agent-duel-rename-${randomUUID()}`)
              change()
              await rename(join(absolute, name), temporary)
              change()
              await rename(temporary, join(absolute, exact))
            }
            absent.delete(foldName(name))
            name = exact
          }
          if (expected.has(name)) {
            if (!entry.isDirectory()) continue
            const path = at(name)
            if (layout.gitlinks.has(path)) {
              const contents = await readdir(join(absolute, name))
              if (contents.length === 0) continue
              findings.push({ kind: "gitlink", path })
              if (repair) {
                change()
                await settleAll(
                  contents.map((item) => rm(join(absolute, name, item), { recursive: true, force: true })),
                )
              }
            } else if (layout.names.has(path)) next.push(path)
            continue
          }
          if (foldName(name) === ".git") {
            findings.push({ kind: "nested_git", path: at(name) })
            if (repair) {
              change()
              await rm(join(absolute, name), { recursive: true, force: true })
            }
            continue
          }
          if (entry.isFIFO() || entry.isSocket() || entry.isCharacterDevice() || entry.isBlockDevice()) {
            findings.push({ kind: "special", path: at(name) })
            if (repair) {
              change()
              await unlink(join(absolute, name))
            }
          }
        }
        for (const name of absent.values()) findings.push({ kind: "missing", path: at(name) })
      })
      level = next
    }
  } finally {
    signal.removeEventListener("abort", abort)
  }
  return findings
}

/**
 * The walk, with nothing of it outliving the effect. An interruption, as when a send supersedes a
 * warm sync, aborts the signal the walk checks before every change and then waits for it to settle:
 * the caller's fallback replaces the worktree, possibly at the same path, and must not race a
 * stray rename or delete.
 */
const reconcileLayout = Effect.fn("ArenaGit.reconcileLayout")(function* (
  root: string,
  layout: TrackedLayout,
  repair: boolean,
) {
  return yield* Effect.callback<LayoutFinding[], OperationError>((resume, signal) => {
    const walk = walkLayout(root, layout, repair, signal)
    walk.then(
      (findings) => resume(Effect.succeed(findings)),
      (cause: unknown) =>
        resume(
          Effect.fail(
            new OperationError(repair ? "repair_contestant_layout" : "verify_contestant_layout", String(cause)),
          ),
        ),
    )
    return Effect.promise(() =>
      walk.then(
        () => undefined,
        () => undefined,
      ),
    )
  })
})

function countFindings(findings: readonly LayoutFinding[], kind: LayoutFindingKind) {
  return findings.filter((finding) => finding.kind === kind).length
}

/** The layout of a frozen working tree, from `ls-tree -r -z` of it. */
function snapshotLayout(listing: string) {
  const entries = listedEntries(listing)
  return trackedLayout(
    entries.map((entry) => entry.path),
    entries.flatMap((entry) => (entry.fields[0] === "160000" ? [entry.path] : [])),
  )
}

/** A path as Git knows it, a folder's with a slash at the end, and its last part as the winner's disk has it. */
type CaseRename = readonly [path: string, name: string]

/** A name the disk has in other capitals. One that differs in its accents' encoding is the same name. */
function respelled(finding: LayoutFinding): finding is LayoutFinding & { readonly found: string } {
  return !!finding.found && finding.found.normalize("NFC") !== basename(finding.path).normalize("NFC")
}

/** A path to look up by the exact spelling of its last part, whatever the capitals of the folders above it. */
function nameKey(path: string) {
  return `${foldName(dirname(path))}/${basename(path).normalize("NFC")}`
}

/** Files and the folders above them, to look up with `nameKey`. */
function nameKeys(files: readonly string[]) {
  return new Set([...files, ...trackedLayout(files, []).names.keys()].map(nameKey))
}

const treeFiles = Effect.fnUntraced(function* (git: Git.Interface, root: string, tree: string) {
  const listing = yield* run(git, root, "read_tree_files", ["ls-tree", "-r", "-z", "--name-only", tree])
  return listing.text().split("\0").filter(Boolean)
})

/**
 * The names a side changed only in their capitals. With `core.ignoreCase` Git sees no such rename until it
 * is staged with `git mv`, so `tree` still has the old ones. `git mv lib/a.ts Lib/a.ts` is the other way
 * round, the disk keeps `lib`. So a name the disk still has from `base` is not a new one, and of a folder
 * `base` didn't have nothing tells which name is the new one, so Git's stays.
 */
const caseRenames = Effect.fn("ArenaGit.caseRenames")(function* (
  git: Git.Interface,
  root: string,
  tree: string,
  base: string,
) {
  const layout = snapshotLayout((yield* run(git, root, "read_result_names", ["ls-tree", "-r", "-z", tree])).text())
  const findings = (yield* reconcileLayout(root, layout, false)).filter(respelled)
  if (findings.length === 0) return []
  const known = nameKeys(yield* treeFiles(git, root, base))
  // The folders are read side by side. In a fixed order, the same side gives the same commit again.
  findings.sort((left, right) => byPath(left.path, right.path))
  return findings.flatMap(({ path, found }): CaseRename[] => {
    const folder = layout.names.has(path)
    if (known.has(nameKey(`${dirname(path)}/${found}`)) || (folder && !known.has(nameKey(path)))) return []
    return [[folder ? `${path}/` : path, found.normalize("NFC")]]
  })
})

const CASE_RENAMES = "Agent-Duel-Case-Renames: "

/** A commit message that carries the names, for Git's stdin since a long list doesn't fit in an argument. */
function withCaseRenames(message: string, renames?: readonly CaseRename[]) {
  const text = renames ? `${message}\n\n${CASE_RENAMES}${JSON.stringify(renames)}\n` : `${message}\n`
  return Stream.make(new TextEncoder().encode(text))
}

/**
 * The names a commit of Arena's carries, if it has the line. A side can write the same line, so only a
 * change of capitals is taken.
 */
const readCaseRenames = Effect.fnUntraced(function* (git: Git.Interface, root: string, commit: string) {
  const text = (yield* run(git, root, "read_case_renames", ["cat-file", "commit", commit])).text()
  const line = text.split("\n").find((item) => item.startsWith(CASE_RENAMES))
  if (!line || !text.includes("\ncommitter OpenCode Arena <arena@localhost> ")) return undefined
  let names: unknown
  try {
    names = JSON.parse(line.slice(CASE_RENAMES.length))
  } catch {
    return undefined
  }
  if (!Array.isArray(names)) return undefined
  return names.filter(
    (item): item is CaseRename =>
      Array.isArray(item) &&
      typeof item[0] === "string" &&
      typeof item[1] === "string" &&
      foldName(basename(item[0])) === foldName(item[1]),
  )
})

/**
 * Bring a kept contestant worktree, in whatever state its previous occupant left it, to the exact
 * frozen starting state: HEAD and its branch identity (attached to `branch`, or detached), an index
 * equal to `indexTree` with no per-entry flags, `workingTree` on disk with exact names, and nothing
 * in a snapshot directory that git cannot see. Content the frozen `.gitignore` files ignore is left
 * alone; it belongs to the copy layer. The frozen objects must already be in the worktree's
 * repository. Run `verifyContestantState` after every other layer has touched the worktree.
 */
/**
 * Git with `core.ignoreStat` off. Under it git marks every index entry it writes assume-unchanged,
 * which hides an edited file from `status` and from verification, and verification refuses. The
 * contestant's own git still reads the checkout's setting.
 */
function trackingStat(git: Git.Interface): Git.Interface {
  return { ...git, run: (args, options) => git.run(args, { ...options, env: { ...STAT_TRACKED, ...options.env } }) }
}

/** The environment that turns `core.ignoreStat` off for one git command; see `trackingStat`. */
export const STAT_TRACKED = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.ignoreStat", GIT_CONFIG_VALUE_0: "false" }

export const syncContestantState = Effect.fn("ArenaGit.syncContestantState")(function* (
  input: SyncContestantStateInput,
) {
  const git = trackingStat(yield* Git.Service)
  // Read-only, and all needed before the first write. They may run in whatever repository encloses
  // a broken worktree, which the probe then refuses before anything is written.
  const [probe, flags, attached, snapshot] = yield* Effect.all(
    [
      probeContestant(git, input),
      git.run(["ls-files", "-v", "-z"], { cwd: input.worktree }),
      git.run(["symbolic-ref", "--quiet", "--no-recurse", "HEAD"], { cwd: input.worktree }),
      git.run(["ls-tree", "-r", "-z", input.workingTree], { cwd: input.worktree }),
    ],
    { concurrency: "unbounded" },
  )
  const root = probe.root
  const layout = snapshotLayout(yield* succeeded(snapshot, "read_snapshot_working_tree"))

  // Unpacking a tree keeps an index entry whose object id is unchanged, flags and all, so a
  // skip-worktree or assume-unchanged bit the previous occupant set would survive every step below
  // and hide a missing or edited file from git and from verification alike. Only a new index clears
  // them (`update-index` given both flags applies one). An index that does not load is rebuilt the
  // same way. The new index carries no stat data, so the reset rewrites every tracked file.
  const indexRebuilt = input.forceCheckout === true || flags.exitCode !== 0 || flaggedPaths(flags.text()).length > 0
  if (indexRebuilt) {
    yield* Effect.tryPromise({
      try: () => rm(probe.indexFile, { force: true }),
      catch: (cause) => new OperationError("rebuild_contestant_index", String(cause)),
    })
    yield* run(git, root, "rebuild_contestant_index", ["read-tree", probe.frozenHead])
  }

  // The ref HEAD names directly and the ref it resolves to must both be the branch: HEAD pointing
  // at a symbolic ref that points at the branch resolves the same way and is another checkout.
  const expectedRef = input.branch === undefined ? "HEAD" : `refs/heads/${input.branch}`
  if (firstHeadRef(attached, probe) !== expectedRef || probe.headRef !== expectedRef) {
    if (input.branch === undefined) {
      yield* run(git, root, "detach_contestant_head", ["update-ref", "--no-deref", "HEAD", probe.frozenHead])
    } else {
      yield* run(git, root, "validate_contestant_branch", ["check-ref-format", expectedRef])
      // --no-deref replaces a branch that is itself a symbolic ref instead of moving its target.
      yield* run(git, root, "write_contestant_branch", ["update-ref", "--no-deref", expectedRef, probe.frozenHead])
      yield* run(git, root, "attach_contestant_head", ["symbolic-ref", "HEAD", expectedRef])
    }
  }

  yield* run(git, root, "reset_contestant_head", ["reset", "--hard", "--no-recurse-submodules", "-q", probe.frozenHead])
  // The frozen working tree goes on disk before the clean, which runs with it as the index: the
  // clean then reads the frozen `.gitignore` files and removes exactly what is untracked and not
  // ignored under them, keeping the snapshot's own untracked files and whatever the frozen rules
  // ignore. Cleaning under HEAD's rules instead would keep an ignored copy of a file the snapshot
  // un-ignores and delete content only the snapshot's rules ignore.
  if (probe.workingTree !== probe.headTree) yield* checkoutWorkingTree(git, root, probe.workingTree)
  const cleanPasses = yield* cleanUntracked(git, root)
  if (probe.indexTree !== probe.workingTree) yield* loadIndexTree(git, root, probe.indexTree)

  const findings = yield* reconcileLayout(root, layout, true)
  // The reset and the checkout trust stat data they read through a symlink that replaced a tracked
  // directory, and the clean then removes that symlink as untracked, so a snapshot path can be
  // missing here. Checking the working tree out again writes every missing path.
  if (findings.some((finding) => finding.kind === "missing")) {
    yield* checkoutWorkingTree(git, root, probe.workingTree)
    if (probe.indexTree !== probe.workingTree) yield* loadIndexTree(git, root, probe.indexTree)
    findings.push(...(yield* reconcileLayout(root, layout, true)))
  }
  return {
    worktree: root,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    head: probe.frozenHead,
    indexRebuilt,
    cleanPasses,
    caseFixes: countFindings(findings, "case"),
    nestedGitRemoved: countFindings(findings, "nested_git"),
    gitlinksEmptied: countFindings(findings, "gitlink"),
    specialFilesRemoved: countFindings(findings, "special"),
  } satisfies SyncedContestantState
})

/**
 * Check that a contestant worktree is in the exact frozen starting state `syncContestantState`
 * produces, and that its host holds nothing a fresh host would not: no second worktree, no Arena
 * private refs. Fails with an `OperationError` whose operation names the first check that does not
 * hold. It changes no file and no ref; like any `write-tree` and `add`, it may write objects and
 * refresh the index's cached tree.
 */
export const verifyContestantState = Effect.fn("ArenaGit.verifyContestantState")(function* (
  input: VerifyContestantStateInput,
) {
  const git = yield* Git.Service
  const probe = yield* probeContestant(git, input)
  const root = probe.root
  // Independent reads, run together and judged afterwards in a fixed order, so the error still
  // names the first failing check.
  const [attached, listing, frozenIndex, snapshot, indexTree, workingTree, worktrees, privateRefs, privateDirectory] =
    yield* Effect.all(
      [
        git.run(["symbolic-ref", "--quiet", "--no-recurse", "HEAD"], { cwd: root }),
        git.run(["ls-files", "-v", "-s", "-z"], { cwd: root }),
        git.run(["ls-tree", "-r", "-z", "--name-only", probe.indexTree], { cwd: root }),
        git.run(["ls-tree", "-r", "-z", probe.workingTree], { cwd: root }),
        Effect.exit(read(git, root, "verify_contestant_index", ["write-tree"])),
        Effect.exit(readWorkingTreeState(git, root, { gitDir: probe.gitDir })),
        git.run(["worktree", "list", "--porcelain"], { cwd: root }),
        git.run(["for-each-ref", "--format=%(refname)", ...MIRROR_EXCLUDED_PREFIXES], { cwd: root }),
        Effect.promise(() =>
          lstat(join(root, ".agent-duel"))
            .then(() => true)
            .catch(() => false),
        ),
      ],
      { concurrency: "unbounded" },
    )

  if (probe.head !== probe.frozenHead) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_head",
        `Contestant HEAD is ${probe.head ?? "unresolved"}, not the frozen HEAD ${probe.frozenHead}`,
      ),
    )
  }
  // The first hop and the final ref both have to be the branch: HEAD pointing at a symbolic ref
  // that points at the branch resolves the same way and is still a different checkout.
  const firstRef = firstHeadRef(attached, probe)
  if (firstRef === undefined) {
    const detail = attached.stderr.toString("utf8").trim() || "Failed to read the contestant HEAD"
    return yield* Effect.fail(new OperationError("verify_contestant_branch", detail))
  }
  const expectedRef = input.branch === undefined ? "HEAD" : `refs/heads/${input.branch}`
  if (firstRef !== expectedRef || probe.headRef !== expectedRef) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_branch",
        `Contestant HEAD is ${firstRef} (resolving to ${probe.headRef}), not ${expectedRef}`,
      ),
    )
  }
  const entries = listedEntries(yield* succeeded(listing, "verify_contestant_index_flags"))
  const flagged = entries.flatMap((entry) => (entry.fields[0] === "H" ? [] : [entry.path]))
  if (flagged.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_index_flags",
        `Index entries are flagged or unmerged: ${flagged.slice(0, 20).join(", ")}`,
        flagged,
      ),
    )
  }
  // `write-tree` leaves intent-to-add entries out, so an index holding one next to the frozen
  // entries still writes the frozen tree, while `git status` lists the path as added.
  const frozenPaths = new Set((yield* succeeded(frozenIndex, "verify_contestant_index")).split("\0"))
  const extra = entries.flatMap((entry) => (frozenPaths.has(entry.path) ? [] : [entry.path]))
  if (extra.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_index",
        `Index entries the snapshot index lacks: ${extra.slice(0, 20).join(", ")}`,
        extra,
      ),
    )
  }
  const actualIndexTree = yield* indexTree
  const working = yield* workingTree
  // A contestant worktree never holds one: an embedded repository reaches it as plain files. The
  // snapshot reads a nested repository's files too, so this goes before the tree check, which
  // would report the same leftover less precisely. `clean -ff` removes them in sync.
  if (working.nestedRepositories.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_nested_repos",
        `Untracked nested repositories: ${working.nestedRepositories.join(", ")}`,
        working.nestedRepositories,
      ),
    )
  }
  const mismatch = snapshotTreesMismatch(
    { indexTree: probe.indexTree, workingTree: probe.workingTree },
    { indexTree: actualIndexTree, workingTree: working.tree },
  )
  if (mismatch) return yield* Effect.fail(mismatch)

  const layout = snapshotLayout(yield* succeeded(snapshot, "read_snapshot_working_tree"))
  const findings = yield* reconcileLayout(root, layout, false)
  for (const check of LAYOUT_CHECKS) {
    const paths = findings.flatMap((finding) => (finding.kind === check.kind ? [finding.path] : [])).sort()
    if (paths.length === 0) continue
    return yield* Effect.fail(
      new OperationError(check.operation, `${check.message}: ${paths.slice(0, 20).join(", ")}`, paths),
    )
  }
  if (privateDirectory) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_private_dir",
        `${join(root, ".agent-duel")} exists in the contestant worktree`,
      ),
    )
  }
  const registered = parseWorktrees(yield* succeeded(worktrees, "verify_contestant_host_worktrees"))
  const [main, only] = registered
  const linked = only
    ? FSUtil.normalizePath(yield* Effect.promise(() => realpath(only.path).catch(() => only.path)))
    : undefined
  if (registered.length !== 2 || !main?.bare || linked !== root) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_host_worktrees",
        `The contestant host must hold only its bare repository and ${root}; it lists ${registered.map((item) => item.path).join(", ")}`,
      ),
    )
  }
  const refs = (yield* succeeded(privateRefs, "verify_contestant_host_refs")).split(/\r?\n/).filter(Boolean)
  if (refs.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "verify_contestant_host_refs",
        `The contestant host holds Arena refs: ${refs.join(", ")}`,
        refs,
      ),
    )
  }
  return {
    worktree: root,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    head: probe.frozenHead,
  } satisfies VerifiedContestantState
})

/** Pin the selected result without conflating it with the merged canonical working tree. */
export const selectResult = Effect.fn("ArenaGit.selectResult")(function* (input: {
  readonly canonical: string
  readonly selectedRef: string
  readonly resultCommit: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_repository_root")
  yield* preserveRef(git, root, input.selectedRef, input.resultCommit)
  return input.resultCommit
})

interface WorkingTreeSnapshotOptions {
  readonly gitDir?: string
  readonly trackedTree?: string
  /** A tree whose files stay in the snapshot while they are on disk, even once ignored. */
  readonly keepFilesOf?: string
  /**
   * For a contestant's worktree only. `leave_out` saves the rest when the system refuses to read some
   * files: the side made them unreadable, and a snapshot that fails loses its whole result. `refuse`
   * also fails on a folder Git would pass over with a warning. In the developer's checkout an
   * unreadable file fails the snapshot, so an apply never writes over a file its snapshot lacks.
   */
  readonly unreadable?: "leave_out" | "refuse"
  /** With `leave_out` and `keepFilesOf`: see `FinalizeInput.baseIndexTree`. */
  readonly baseIndexTree?: string
  /** The commit the side started from, for the same purpose. */
  readonly baseHead?: string
}

interface SnapshotIndexInput extends WorkingTreeSnapshotOptions {
  readonly git: Git.Interface
  readonly root: string
  readonly index: string
}

/**
 * Seed the scratch index the working-tree snapshot is staged into.
 *
 * A copy of the checkout's own index, because `git add -A` re-hashes every file whose
 * index entry does not carry matching stat data — and `read-tree HEAD` writes entries with
 * no stat data at all, so it re-hashes the entire checkout. On a 5,700-file repository that
 * is 1.2s against 0.09s, and a snapshot is read twice per applied result. The copy is a
 * plain read of a file git only ever replaces by rename, so it is either the index before
 * or the index after a concurrent write, never half of one.
 *
 * Falls back to `read-tree HEAD` when there is no index to copy or it will not load. The
 * two seeds agree on the tree `add -A` leaves behind: it stages every non-ignored path in
 * the working tree and drops the entries for paths that are gone. They part company only
 * over `assume-unchanged` and `skip-worktree` entries, which the copy honours and the HEAD
 * seed silently overwrites.
 *
 * Reading the gitlinks back out of the seeded index doubles as the check that git can load
 * it, so the copy costs no more subprocesses than the `read-tree` it replaces. Verification
 * overlays its planned tree with `read-tree -i -m`. Checking the working tree here would reject
 * expected unstaged edits and drop the copied index's flags on fallback.
 *
 * `seed` says what the entries are from: the checkout's own `index`, that with `trackedTree` over it as an
 * `overlay`, or only a `tree`.
 */
const seedSnapshotIndex = Effect.fnUntraced(function* (input: SnapshotIndexInput) {
  const { git, root, index, trackedTree } = input
  const env = { GIT_INDEX_FILE: index }
  const gitDir = input.gitDir ?? (yield* read(git, root, "find_canonical_git_dir", ["rev-parse", "--absolute-git-dir"]))
  const source = join(gitDir, "index")
  const copied = yield* Effect.tryPromise({
    try: async () => {
      // Git trusts an entry's cached stat data only when the file last changed before the index
      // was written, and takes that moment from the index file's mtime. A copy stamped now would
      // pass a same-size edit saved in that second as unchanged, so the copy keeps the original's
      // times. Read before the copy, they can only be older than the bytes, which only makes Git
      // re-hash more.
      const { atime, mtime } = await stat(source)
      await copyFile(source, index)
      await utimes(index, atime, mtime)
    },
    catch: (cause) => new OperationError("copy_canonical_index", String(cause)),
  }).pipe(
    Effect.andThen(
      trackedTree
        ? run(git, root, "seed_verification_tree", ["read-tree", "-i", "-m", trackedTree], { env })
        : Effect.void,
    ),
    Effect.andThen(run(git, root, "read_canonical_gitlinks", ["ls-files", "--stage", "-z"], { env })),
    Effect.map((listed) => indexListing(listed.text())),
    Effect.catch(() => Effect.succeed(undefined)),
  )
  if (copied) return { ...copied, seed: trackedTree ? ("overlay" as const) : ("index" as const) }
  const canonical = indexListing(
    (yield* run(git, root, "read_canonical_gitlinks", ["ls-files", "--stage", "-z"])).text(),
  )
  // A copy that failed partway leaves bytes `read-tree` would refuse to load over.
  yield* Effect.promise(() => unlink(index).catch(() => undefined))
  yield* run(git, root, "initialize_snapshot_index", ["read-tree", trackedTree ?? "HEAD"], { env })
  if (trackedTree) {
    const tracked = yield* run(git, root, "read_verification_gitlinks", ["ls-files", "--stage", "-z"], { env })
    return { ...indexListing(tracked.text()), seed: "tree" as const }
  }
  return { ...canonical, seed: "tree" as const }
})

/**
 * Unstage the sync conflict copies of ignored files among the paths `add -A` just added to the
 * scratch index: a numbered copy (`.env 2`, `.env 2.save`) with the same bytes as the original
 * beside it, which git ignores. A project in iCloud Drive or another synced folder gets one
 * whenever Arena's sync of ignored files and the provider's cross, and nothing ignores the copy.
 * Unstaged here rather than kept out of `add`, so a snapshot with no candidate name costs nothing.
 */
const excludeSyncConflictCopies = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  added: readonly string[],
  env: Record<string, string>,
  unreadable: WorkingTreeSnapshotOptions["unreadable"],
) {
  const candidates = yield* Effect.promise(() => identicalNumberedCopies(root, added).catch(() => []))
  if (candidates.length === 0) return
  // `check-ignore` refuses `--literal-pathspecs`, so a leading `:` would read as pathspec magic.
  const originals = Array.from(new Set(candidates.map((candidate) => candidate.original))).filter(
    (original) => !original.startsWith(":"),
  )
  if (originals.length === 0) return
  const checked = yield* git.run(["check-ignore", "--stdin", "-z"], {
    cwd: root,
    env: { ...env, ...MESSAGES_UNTRANSLATED },
    stdin: Stream.make(new TextEncoder().encode(`${originals.join("\0")}\0`)),
  })
  if (checked.unfinished) {
    return yield* Effect.fail(gitFailure("check_sync_conflict_copies", ["check-ignore"], checked))
  }
  if (unreadable) yield* requireIgnoreRules(git, root, root, checked.stderr.toString("utf8"))
  // 1 is "none of them is ignored"; anything else is an error, and nothing is excluded.
  if (checked.exitCode !== 0) return
  const ignored = new Set(checked.text().split("\0").filter(Boolean))
  const copies = candidates.filter((candidate) => ignored.has(candidate.original)).map((candidate) => candidate.copy)
  if (copies.length === 0) return
  yield* run(
    git,
    root,
    "exclude_sync_conflict_copies",
    ["--literal-pathspecs", "rm", "--sparse", "--cached", "--force", "--ignore-unmatch", "--quiet", "--", ...copies],
    { env },
  )
  yield* Effect.logWarning("Arena left sync conflict copies of ignored files out of a snapshot", {
    root,
    paths: copies,
  })
})

const REFUSED_READ = /(?:Permission denied|Operation not permitted)$/m
// Git prints a line break in a name as it is, so a name can span lines but not the start of another message.
const PRINTED_NAME = String.raw`((?:(?!\n(?:warning|error|fatal): )[\s\S])*?)`
// A folder Git could not list, or a tracked file in a folder it could not enter. It goes on after both.
const PASSED_OVER = new RegExp(
  `^(?:warning: could not open directory '${PRINTED_NAME}'|(?!warning: )(.*)): (?:Permission denied|Operation not permitted)$`,
  "gm",
)

const passedOverPaths = (stderr: string) =>
  Array.from(stderr.matchAll(PASSED_OVER), (match) => match[1] ?? match[2]!)

const closedFolders = (stderr: string) => passedOverPaths(stderr).filter((path) => path.endsWith("/"))

const onDisk = (files: readonly string[]) =>
  Effect.promise(() =>
    Promise.all(
      files.map((file) =>
        lstat(file).then(
          () => true,
          () => false,
        ),
      ),
    ),
  )

const UNREADABLE_RULES = new RegExp(
  `^warning: unable to access '${PRINTED_NAME}': (?:Permission denied|Operation not permitted)$`,
  "gm",
)

/** The path with its links resolved, as far as the system lets this process look. */
const resolvedPath = (file: string): Promise<string> =>
  realpath(file).catch(() =>
    dirname(file) === file ? file : resolvedPath(dirname(file)).then((folder) => join(folder, basename(file))),
  )

/** Whether ignore rules are the user's own, outside the project, by both their name and what it links to. */
const outsideProject = (root: string, file: string) =>
  Effect.promise(() => resolvedPath(file)).pipe(
    Effect.map((real) => ![file, real].some((path) => path.startsWith(join(root, sep)))),
  )

const onWindows = process.platform === "win32"
const HELD_WAIT_MS = 2_000

/**
 * Whether the system refuses `read` for good. Windows also refuses a read while another program has the
 * file open (`EBUSY`), and for a moment one of a file being deleted (`EPERM`). Git prints the same for all
 * three. Both end by themselves, so there the answer can take `HELD_WAIT_MS`. A file still held then is not
 * refused: leaving it out would lose the edit, so the save fails until that program lets go.
 */
async function refuses(read: () => Promise<unknown>) {
  const until = Date.now() + HELD_WAIT_MS
  while (true) {
    const code = await read().then(
      () => undefined,
      (cause: NodeJS.ErrnoException) => cause.code,
    )
    const denied = code === "EACCES" || code === "EPERM"
    const passes = onWindows && (denied || code === "EBUSY")
    if (!passes || Date.now() >= until) return denied
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// `access` does not look at the permissions of a file on Windows.
const openFile = (file: string) =>
  onWindows ? open(file, "r").then((handle) => handle.close()) : access(file, constants.R_OK)
const openFolder = (folder: string) => (onWindows ? readdir(folder) : access(folder, constants.R_OK))

/**
 * The paths that are there but that the system refuses to read, by the file's own permissions or its
 * folder's. With `unlisted`, also a file Git cannot find because its folder may not be listed, though
 * the file itself can be read.
 */
async function refusedPaths(root: string, paths: readonly string[], unlisted = false) {
  const folders = new Map<string, Promise<boolean>>()
  const folderRefused = (folder: string): Promise<boolean> => {
    const known = folders.get(folder)
    if (known) return known
    const answer = refuses(() => openFolder(join(root, folder))).then(
      (closed) => closed || (folder !== "." && folderRefused(dirname(folder))),
    )
    folders.set(folder, answer)
    return answer
  }
  const checked = await Promise.all(
    paths.map(async (path) => {
      const file = join(root, path)
      if (await refuses(() => lstat(file))) return true
      const entry = await lstat(file).catch(() => undefined)
      if (!entry) return false
      if (unlisted && (await folderRefused(dirname(path)))) return true
      // A symlink is read without its target, and a folder here is a gitlink.
      return entry.isFile() && refuses(() => openFile(file))
    }),
  )
  return paths.filter((_, index) => checked[index])
}

/** Whether Windows refuses to open `file` because another program has it open. */
export async function fileInUse(file: string) {
  if (!(await lstat(file).catch(() => undefined))?.isFile()) return false
  return openFile(file).then(
    () => false,
    (cause: NodeJS.ErrnoException) => cause.code === "EBUSY",
  )
}

/** Fails with `error`, or on Windows as `FilesInUseError` when programs have some of `paths` open. */
const failHeld = (root: string, paths: readonly string[], error: OperationError) =>
  Effect.gen(function* () {
    if (!onWindows || !/Permission denied/.test(error.message)) return yield* Effect.fail(error)
    const inUse = yield* Effect.promise(() => Promise.all(paths.map((path) => fileInUse(join(root, path)))))
    const held = paths.filter((_, index) => inUse[index])
    return yield* Effect.fail(held.length > 0 ? new FilesInUseError(error.operation, error.message, held) : error)
  })

/**
 * Fail when a Git command in `directory`, the project at `root` or a repository embedded in it, went on
 * without ignore rules it could not read. It only warns, and takes what they ignore, such as `.env`, for
 * new files: the result would carry them. The rules cannot be left out like another unreadable file, so
 * the save fails until they can be read. They are a `.gitignore`, `info/exclude`, or the file
 * `core.excludesFile` names. One of the user's own outside the project was as unreadable when the battle
 * started, so the base has those files too.
 *
 * Asked of each command that reads the rules: a process of the side can lock them between two.
 */
const requireIgnoreRules = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  directory: string,
  stderr: string,
) {
  for (const [, rules] of stderr.matchAll(UNREADABLE_RULES)) {
    const file = resolve(directory, rules!)
    const configured = yield* git.run(["config", "--null", "--type=path", "core.excludesFile"], { cwd: directory })
    if (configured.exitCode === 0 && resolve(directory, configured.text().split("\0")[0]!) === file) {
      if (yield* outsideProject(root, file)) continue
    } else if (basename(file) === ".gitignore") {
      // Git also warns about a folder it may list but not enter, whether or not it has a `.gitignore`. No
      // file in there can be read, so none gets into the result. The other rules are not beside their files.
      if (!(yield* onDisk([file]))[0]) continue
      // The same warning is for attributes, which hide no file.
    } else if (!rules!.endsWith("info/exclude")) continue
    // Another program can hold them for a moment there, and the snapshot is then tried again.
    if (onWindows) yield* Effect.promise(() => refuses(() => openFile(file)))
    return yield* failHeld(
      root,
      [relative(root, file).replaceAll(sep, "/")],
      new OperationError(
        "read_ignore_rules",
        `Permission denied: ${file}. Without it, ignored files would be saved as part of the result.`,
      ),
    )
  }
})

/** The paths whose entry in the scratch index is in none of `trees`. */
const stagedBySide = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  env: Record<string, string>,
  trees: readonly (string | undefined)[],
) {
  const differing = yield* Effect.forEach(
    trees.filter((tree) => tree !== undefined),
    (tree) =>
      run(git, root, "read_staged_by_side", ["diff-index", "--cached", "--no-renames", "--name-only", "-z", tree], {
        env,
      }).pipe(
        Effect.map((result) => new Set(result.text().split("\0").filter(Boolean))),
        // The side's repository can have dropped that tree. The developer's edits then come first.
        Effect.catch(() => Effect.succeed(new Set<string>())),
      ),
  )
  const [first, ...rest] = differing
  return new Set([...(first ?? [])].filter((path) => rest.every((paths) => paths.has(path))))
})

/**
 * Stage the files of `tree` that `add -A` left out only because they are ignored now. A contestant
 * that writes a `.gitignore` hides public files it never touched, such as a Finder `.DS_Store`
 * already in the battle base. Left out, they read as the winner's deletions and the vote removes
 * them from the developer's checkout. A file the contestant deleted is gone from disk and stays out.
 *
 * With `unreadable`, a file that is there but cannot be read, itself or through its folder, keeps
 * its entry from `tree` for the same reason. So does one the index holds in another version, since
 * `tree` has the developer's unstaged edits, and a deletion among them, which the index lacks. What the
 * side itself staged counts instead: an entry that differs from both `unreadable.indexTree`, the
 * developer's staged version, and `unreadable.head`, which it gets by unstaging that.
 *
 * A file the side took out of the index can still be on disk, and its folder can hide that. It counts as
 * deleted then only if `unreadable.head` has the same version: the vote deletes it from the developer's
 * checkout, and an edit of theirs would have no other copy. Returns the files kept.
 */
const stageMissingFiles = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  tree: string,
  env: Record<string, string>,
  gitlinks: ReadonlySet<string>,
  unreadable?: { readonly refused: boolean; readonly indexTree?: string; readonly head?: string },
) {
  const listed = yield* run(
    git,
    root,
    "read_snapshot_missing_files",
    ["diff-index", "--cached", "--no-renames", `--diff-filter=${unreadable?.refused ? "ADMT" : "D"}`, "-z", tree],
    { env },
  )
  // `:<mode> <new mode> <oid> <new oid> <status>`, then the path as a record of its own. A file that
  // `tree` lacks has mode 0 there, which takes the path out of the index below.
  const entries = new Map<string, string>()
  const changed = new Map<string, string>()
  const records = listed.text().split("\0")
  for (let index = 0; index + 1 < records.length; index += 2) {
    const [mode, , oid, , status] = records[index]!.slice(1).split(" ")
    const path = records[index + 1]!
    ;(status === "D" ? entries : changed).set(path, `${mode} ${oid} 0\t${path}`)
  }
  if (entries.size === 0 && changed.size === 0) return []
  const kept: string[] = []
  if (unreadable) {
    const gone = yield* Effect.promise(() => refusedPaths(root, [...entries.keys()], true))
    const older = yield* Effect.promise(() => refusedPaths(root, [...changed.keys()]))
    const staged =
      gone.length + older.length > 0
        ? yield* stagedBySide(git, root, env, [unreadable.indexTree, unreadable.head])
        : new Set<string>()
    const edited =
      gone.length > 0 && unreadable.head
        ? yield* run(git, root, "read_base_edits", [
            "diff-tree",
            "-r",
            "--no-renames",
            "--name-only",
            "-z",
            unreadable.head,
            tree,
          ]).pipe(Effect.map((result) => new Set(result.text().split("\0"))))
        : new Set<string>()
    const there = yield* onDisk(gone.map((path) => join(root, path)))
    kept.push(...gone.filter((path, index) => there[index] || !staged.has(path) || edited.has(path)))
    for (const path of older) {
      if (staged.has(path)) continue
      kept.push(path)
      entries.set(path, changed.get(path)!)
    }
  }
  if (kept.length > 0) {
    yield* run(git, root, "keep_unreadable_files", ["update-index", "-z", "--add", "--index-info"], {
      env,
      stdin: Stream.make(new TextEncoder().encode(`${kept.map((path) => entries.get(path)).join("\0")}\0`)),
    })
    for (const path of kept) entries.delete(path)
  }
  const missing = [...entries.keys()]
  // A path that became a directory would stage everything under it, ignored setup output included.
  const hidden = (yield* Effect.promise(() =>
    Promise.all(
      missing.map((path) =>
        lstat(join(root, path)).then(
          (stat) => (stat.isDirectory() ? undefined : path),
          () => undefined,
        ),
      ),
    ),
  )).filter((path): path is string => path !== undefined)
  if (hidden.length === 0) return kept
  // Without the index Git can't see a `.gitignore` that a sparse checkout leaves off the disk. With it a name such
  // as `a[1]` counts as tracked if `a1` is, and a path in a submodule stops the command. So the index is only
  // asked about what is left outside those, and a failure is a no.
  const ignored = new Set<string>()
  for (const flags of [["--no-index"], []]) {
    const rest = hidden.filter(
      (path) => !ignored.has(path) && (flags.length > 0 || ![...gitlinks].some((link) => path.startsWith(`${link}/`))),
    )
    if (rest.length === 0) break
    const checked = yield* git.run(["check-ignore", ...flags, "--stdin", "-z"], {
      cwd: root,
      env: { ...env, ...MESSAGES_UNTRANSLATED },
      stdin: Stream.make(new TextEncoder().encode(`${rest.join("\0")}\0`)),
    })
    if (unreadable) yield* requireIgnoreRules(git, root, root, checked.stderr.toString("utf8"))
    // 1 is "none of them is ignored": what `add -A` left out is a nested repository, not an ignored file.
    if (checked.unfinished || (flags.length > 0 && checked.exitCode !== 0 && checked.exitCode !== 1)) {
      return yield* Effect.fail(gitFailure("check_snapshot_ignored_files", ["check-ignore"], checked))
    }
    for (const path of checked.text().split("\0")) if (path) ignored.add(path)
  }
  if (ignored.size === 0) return kept
  yield* run(
    git,
    root,
    "stage_newly_ignored_files",
    ["--literal-pathspecs", "add", "--sparse", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
    { env, stdin: Stream.make(new TextEncoder().encode(`${[...ignored].join("\0")}\0`)) },
  )
  return kept
})

// Windows opens a path component named after a device (`nul`, `con.txt`, `COM1 .log`) as that
// device, and drops a trailing dot or space (`notes.`, `draft `), so the name points at a file that
// is not there. Git Bash still creates both: an agent's cmd.exe habit `2>nul` leaves a real file named
// `nul`. Git for Windows cannot read them and fails the whole `add` ("short read while indexing nul"),
// and would refuse to check one out, so a snapshot leaves them out. COM0 and the superscript digits
// are on Microsoft's reserved list, though some Windows builds open them as files; they stay out too.
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:[.:].*)?$/i
const WINDOWS_TRIMMED_NAME = /[. ]$/

const windowsUnreadablePath = (path: string) =>
  process.platform === "win32" &&
  path.split("/").some((part) => WINDOWS_RESERVED_NAME.test(part) || WINDOWS_TRIMMED_NAME.test(part))

const UNREADABLE_WARNING = "Arena left files Windows cannot read out of a snapshot"

/**
 * The untracked paths `add -A` must not be left to stage. A nested repository, which `ls-files`
 * lists as its directory with a trailing slash instead of walking into it, `add -A` records as a
 * gitlink to a commit only that repository holds, and fails outright on one without a commit. A
 * file Windows cannot read under its name fails it on Windows.
 */
const untrackedExclusions = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  env: Record<string, string>,
  unreadableFiles: WorkingTreeSnapshotOptions["unreadable"],
) {
  const listed = yield* run(
    git,
    root,
    "list_embedded_repositories",
    ["ls-files", "-z", "--others", "--exclude-standard"],
    { env: { ...env, ...MESSAGES_UNTRANSLATED } },
  )
  if (unreadableFiles) yield* requireIgnoreRules(git, root, root, listed.stderr.toString("utf8"))
  const repositories: string[] = []
  const unreadable: string[] = []
  for (const entry of listed.text().split("\0")) {
    if (entry.endsWith("/")) repositories.push(entry.slice(0, -1))
    else if (entry && windowsUnreadablePath(entry)) unreadable.push(entry)
  }
  return { repositories, unreadable, closedFolder: closedFolders(listed.stderr.toString("utf8")).length > 0 }
})

/**
 * The files of an embedded repository as the repository itself lists them, tracked and untracked
 * but not ignored, with the repositories nested in it walked the same way. A gitlink it records is
 * a directory, and like any gitlink it is left empty. `passedOver` has the folders Git could not open.
 */
const embeddedRepositoryFiles = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  repository: string,
  unreadableFiles: WorkingTreeSnapshotOptions["unreadable"],
): Effect.fn.Return<{ readonly files: string[]; readonly passedOver: string[] }, OperationError> {
  const listed = yield* run(
    git,
    join(root, repository),
    "list_embedded_repository_files",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { env: MESSAGES_UNTRANSLATED },
  )
  if (unreadableFiles) yield* requireIgnoreRules(git, root, join(root, repository), listed.stderr.toString("utf8"))
  const files: string[] = []
  const passedOver = passedOverPaths(listed.stderr.toString("utf8")).map((path) => `${repository}/${path}`)
  for (const entry of new Set(listed.text().split("\0"))) {
    if (!entry) continue
    const path = `${repository}/${entry}`
    if (entry.endsWith("/")) {
      const nested = yield* embeddedRepositoryFiles(git, root, path.slice(0, -1), unreadableFiles)
      files.push(...nested.files)
      passedOver.push(...nested.passedOver)
    } else if (!entry.split("/").includes(".git")) files.push(path)
  }
  return { files, passedOver }
})

/**
 * Stage the files of the untracked embedded repositories as plain files, so a contestant gets them
 * the way it gets any other untracked file. In a contestant worktree they have no `.git`, so its own
 * snapshot reads them through this repository's ignore rules: they apply here too, or the two
 * snapshots of the same files would differ. `add` will not stage a path inside another repository,
 * so the blobs go into the index directly. A linked worktree of this repository is skipped: it is a
 * second checkout of the same project.
 */
const stageEmbeddedRepositories = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  repositories: readonly string[],
  env: Record<string, string>,
  unreadableFiles: WorkingTreeSnapshotOptions["unreadable"],
) {
  const commonGitDir = yield* read(git, root, "read_common_git_dir", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])
  const listed: string[] = []
  const unreadable: string[] = []
  const left: string[] = []
  for (const repository of repositories) {
    const common = yield* git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: join(root, repository),
    })
    if (common.exitCode === 0 && output(common) === commonGitDir) continue
    const { files, passedOver } = yield* embeddedRepositoryFiles(git, root, repository, unreadableFiles)
    if (unreadableFiles) left.push(...passedOver)
    for (const path of files) {
      if (windowsUnreadablePath(path)) unreadable.push(path)
      else listed.push(path)
    }
  }
  if (unreadable.length > 0) yield* Effect.logWarning(UNREADABLE_WARNING, { paths: unreadable })
  if (unreadableFiles) left.push(...(yield* Effect.promise(() => refusedPaths(root, listed))))
  if (unreadableFiles === "refuse" && left.length > 0) {
    return yield* Effect.fail(new OperationError("read_embedded_files", `Permission denied: ${left.join(", ")}`))
  }
  const skipped = new Set(left)
  const staged = listed.filter((path) => !skipped.has(path))
  if (staged.length === 0) return left
  const checkable = staged.filter((path) => !path.startsWith(":"))
  const ignored = new Set<string>()
  if (checkable.length > 0) {
    const checked = yield* git.run(["check-ignore", "--no-index", "--stdin", "-z"], {
      cwd: root,
      env: MESSAGES_UNTRANSLATED,
      stdin: Stream.make(new TextEncoder().encode(`${checkable.join("\0")}\0`)),
    })
    if (unreadableFiles) yield* requireIgnoreRules(git, root, root, checked.stderr.toString("utf8"))
    if (checked.unfinished || (checked.exitCode !== 0 && checked.exitCode !== 1)) {
      return yield* Effect.fail(gitFailure("check_embedded_ignored_files", ["check-ignore"], checked))
    }
    for (const path of checked.text().split("\0")) if (path) ignored.add(path)
  }
  const fileMode = yield* git.run(["config", "--type=bool", "core.fileMode"], { cwd: root })
  const trustExecutableBit = fileMode.exitCode !== 0 || output(fileMode) !== "false"
  const kinds = yield* Effect.promise(() =>
    Promise.all(
      staged.map((path) =>
        ignored.has(path)
          ? undefined
          : lstat(join(root, path)).then(
              (entry) => ({ path, entry }),
              () => undefined,
            ),
      ),
    ),
  )
  const files: { path: string; mode: string }[] = []
  const links: string[] = []
  for (const kind of kinds) {
    if (!kind) continue
    if (kind.entry.isSymbolicLink()) links.push(kind.path)
    else if (kind.entry.isFile()) {
      files.push({ path: kind.path, mode: trustExecutableBit && kind.entry.mode & 0o100 ? "100755" : "100644" })
    }
  }
  const entries: string[] = []
  // `--stdin-paths` reads one path per line, so a name with a newline is hashed on its own.
  const batched = files.filter((file) => !file.path.includes("\n"))
  if (batched.length > 0) {
    const hashed = (yield* read(git, root, "hash_embedded_files", ["hash-object", "-w", "--stdin-paths"], {
      stdin: Stream.make(new TextEncoder().encode(`${batched.map((file) => file.path).join("\n")}\n`)),
    }).pipe(
      Effect.catch((error) =>
        failHeld(
          root,
          batched.map((file) => file.path),
          error,
        ),
      ),
    )).split("\n")
    batched.forEach((file, index) => entries.push(`${file.mode} ${hashed[index]}\t${file.path}`))
  }
  for (const file of files.filter((file) => file.path.includes("\n"))) {
    const oid = yield* read(git, root, "hash_embedded_file", ["hash-object", "-w", "--", file.path])
    entries.push(`${file.mode} ${oid}\t${file.path}`)
  }
  for (const path of links) {
    const target = yield* Effect.promise(() => readlink(join(root, path)))
    const oid = yield* read(git, root, "hash_embedded_link", ["hash-object", "-w", "--stdin"], {
      stdin: Stream.make(new TextEncoder().encode(target)),
    })
    entries.push(`120000 ${oid}\t${path}`)
  }
  if (entries.length === 0) return left
  yield* run(git, root, "stage_embedded_files", ["update-index", "-z", "--add", "--index-info"], {
    env,
    stdin: Stream.make(new TextEncoder().encode(`${entries.join("\0")}\0`)),
  })
  return left
})

// A process the contestant left running, a scraper or a build, can delete a file between `add`
// listing it and reading it, and Git then fails the whole snapshot. The battle pauses those
// processes during finalization (`ArenaServices.pauseOwnedProcessGroups`); this retry covers one it
// could not find. The file is gone, which is the state the result should record. `--ignore-errors`
// does not cover a vanished file.
const VANISHED_FILE = /(?:unable to stat '.*'|open\(".*"\)): No such file or directory/
const SNAPSHOT_ATTEMPTS = 3

// An embedded repo can become ignored between ls-files and add. Git rejects even an exclusion
// pathspec naming it. Rebuild the scratch index with the current ignore rules before saving.
const canRetrySnapshot = (error: unknown) =>
  error instanceof UnexplainedGitError ||
  (error instanceof OperationError &&
    (VANISHED_FILE.test(error.message) ||
      error.operation === "read_closed_folder" ||
      (onWindows && error.operation === "read_ignore_rules") ||
      (error.operation === "stage_snapshot" &&
        error.message.includes("The following paths are ignored by one of your .gitignore files:"))))

const retrySnapshot = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  attempt.pipe(
    // A later attempt that works would leave no trace of what ended this one.
    Effect.tapError((error) =>
      error instanceof UnexplainedGitError
        ? Effect.logWarning("Git gave no reason for a failed Arena snapshot", { error: error.message })
        : Effect.void,
    ),
    Effect.retry({ times: SNAPSHOT_ATTEMPTS - 1, while: canRetrySnapshot }),
  )

/**
 * Stage the whole working tree but `excluded` into the scratch index. With `leave_out`, a file the
 * system refuses to read is left out too, and returned: Git stops at the first one and stages
 * nothing. One the index already holds keeps the version there, so it never reads as deleted.
 *
 * In a sparse checkout Git refuses a new file outside the chosen folders, and passes over an edited one
 * without an error, unless it gets `--sparse`. That needs the marks the checkout's own index has on the files
 * left off the disk: without them those read as deleted, and a `.gitignore` among them hides nothing. An
 * `overlay` lacks the mark of a file the index does not have, or that Git found on the disk, so there
 * `--sparse` stages no deletion, and a second `add` without it stages the ones inside the folders. A `tree`
 * has none, and gets no `--sparse`.
 */
const stageWorkingTree = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  env: { readonly GIT_INDEX_FILE: string },
  excluded: readonly string[],
  unreadable: WorkingTreeSnapshotOptions["unreadable"],
  closed: { folder: boolean },
  seed: "index" | "overlay" | "tree",
) {
  const options = { env: { ...env, ...MESSAGES_UNTRANSLATED } }
  // Git for Windows looks files up in a cache of folder listings. A folder it could not list has none, so
  // it stages the tracked files in there as deleted. Without the cache it asks for each file, as elsewhere.
  const command = [...(closed.folder ? ["-c", "core.fscache=false"] : []), "add"]
  const add = [...command, "-A", ...(seed === "index" ? ["--sparse"] : [])]
  const pathspecs = [".", ...excluded.map((path) => `:(exclude,literal)${path}`)]
  const all = run(git, root, "stage_snapshot", [...add, "--", ...pathspecs], options)
  const present = [...command, "--sparse", "--ignore-removal", "--", ...pathspecs]
  const stage = seed === "overlay" ? run(git, root, "stage_snapshot", present, options).pipe(Effect.andThen(all)) : all
  if (unreadable !== "leave_out") {
    const printed = (yield* stage).stderr.toString("utf8").trim()
    if (unreadable !== "refuse") return []
    // The user's own ignore rules say nothing about the worktree, and `finalize` saved without them too.
    let refusals = printed
    for (const [warning, rules] of printed.matchAll(UNREADABLE_RULES)) {
      if (yield* outsideProject(root, resolve(root, rules!))) refusals = refusals.replace(warning, "")
    }
    if (REFUSED_READ.test(refusals)) return yield* Effect.fail(new OperationError("stage_snapshot", printed))
    return []
  }
  const { added, files } = yield* stage.pipe(
    Effect.map((added) => ({ added, files: [] as string[] })),
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (!REFUSED_READ.test(error.message)) return yield* Effect.fail(error)
        // Everything `add -A` would read: the untracked files, and the tracked ones that changed.
        const listed = yield* run(
          git,
          root,
          "list_unreadable_files",
          ["ls-files", "-z", "--others", "--modified", "--exclude-standard"],
          { env },
        )
        const names = new Set(listed.text().split("\0").filter((path) => path && !path.endsWith("/")))
        const files = yield* Effect.promise(() => refusedPaths(root, [...names]))
        // Git was refused something else, such as its own object store. On Windows it can also be a file
        // another program held: it is free again now, or fails the second `add` too.
        if (files.length === 0 && !onWindows) return yield* Effect.fail(error)
        // `add` reads a conflicted file even when a pathspec excludes it. The readable ones stay in
        // conflict: settled, one HEAD does not have is untracked, and an ignore rule can then hide it.
        yield* settleUnmergedEntries(git, root, env, new Set(files))
        // On stdin: a side can lock more files than a command line holds.
        const added = yield* run(
          git,
          root,
          "stage_snapshot",
          [...add, "--pathspec-from-file=-", "--pathspec-file-nul"],
          {
            ...options,
            stdin: Stream.make(
              new TextEncoder().encode(
                `${[...pathspecs, ...files.map((path) => `:(exclude,literal)${path}`)].join("\0")}\0`,
              ),
            ),
          },
        ).pipe(Effect.catch((error) => failHeld(root, [...names], error)))
        return { added, files }
      }),
    ),
  )
  const warnings = added.stderr.toString("utf8")
  yield* requireIgnoreRules(git, root, root, warnings)
  const folders = closedFolders(warnings)
  if (folders.length > 0) {
    const cached = onWindows && !closed.folder
    closed.folder = true
    const shut = yield* Effect.promise(() =>
      Promise.all(folders.map((folder) => refuses(() => openFolder(join(root, folder))))),
    )
    // Its files would read as deleted: nothing refuses them any more, and Git did not list them.
    if (cached || shut.includes(false)) {
      return yield* Effect.fail(new OperationError("read_closed_folder", `Permission denied: ${folders.join(", ")}`))
    }
  }
  // Git passes over what a closed folder holds. A conflicted file in it is still conflicted here.
  if (REFUSED_READ.test(warnings)) yield* settleUnmergedEntries(git, root, env)
  return [...files, ...passedOverPaths(warnings)]
})

/**
 * The working tree as a tree object, and the untracked nested repositories in it. An embedded
 * repository's files are snapshotted as plain files; its `.git` never is. Whatever `add -A` still
 * stages as a gitlink is left out, which a snapshot must not carry.
 */
const readWorkingTreeState = Effect.fn("ArenaGit.readWorkingTreeState")(function* (
  git: Git.Interface,
  root: string,
  options?: WorkingTreeSnapshotOptions,
) {
  const index = join(tmpdir(), `opencode-arena-index-${randomUUID()}`)
  // Kept for the next attempt: `add` can find a closed folder the listing before it did not.
  const closed = { folder: false }
  return yield* Effect.gen(function* () {
    const env = { GIT_INDEX_FILE: index }
    const seeded = yield* seedSnapshotIndex({ git, root, index, ...options })
    const listed = yield* untrackedExclusions(git, root, env, options?.unreadable)
    const { repositories: embedded, unreadable } = listed
    closed.folder ||= listed.closedFolder
    const leaveOut = options?.unreadable === "leave_out"
    const refusedFiles = yield* stageWorkingTree(
      git,
      root,
      env,
      [...embedded, ...unreadable],
      options?.unreadable,
      closed,
      seeded.seed,
    )
    if (unreadable.length > 0) yield* Effect.logWarning(UNREADABLE_WARNING, { paths: unreadable })
    refusedFiles.push(...(yield* stageEmbeddedRepositories(git, root, embedded, env, options?.unreadable)))
    const kept = options?.keepFilesOf
      ? yield* stageMissingFiles(
          git,
          root,
          options.keepFilesOf,
          env,
          seeded.gitlinks,
          leaveOut
            ? { refused: refusedFiles.length > 0, indexTree: options.baseIndexTree, head: options.baseHead }
            : undefined,
        )
      : []
    if (refusedFiles.length > 0 || kept.length > 0) {
      yield* Effect.logWarning("Arena left files it may not read out of a contestant's snapshot", {
        root,
        paths: refusedFiles,
        // The battle's own files among them: the snapshot has the version the battle started with.
        keptFromBase: kept,
      })
    }
    const snapshot = indexListing(
      (yield* run(git, root, "read_snapshot_gitlinks", ["ls-files", "--stage", "-z"], { env })).text(),
    )
    const gitlinks = Array.from(snapshot.gitlinks).filter((path) => !seeded.gitlinks.has(path))
    const nestedRepositories = [...embedded, ...gitlinks]
    yield* excludeSyncConflictCopies(
      git,
      root,
      Array.from(snapshot.paths).filter((path) => !seeded.paths.has(path)),
      env,
      options?.unreadable,
    )
    yield* Effect.forEach(
      gitlinks,
      (path) =>
        run(
          git,
          root,
          "exclude_untracked_gitlink",
          ["--literal-pathspecs", "rm", "--sparse", "--cached", "--force", "--ignore-unmatch", "--", path],
          { env },
        ),
      { discard: true },
    )
    const tree = yield* read(git, root, "write_snapshot_tree", ["write-tree"], { env })
    return { tree, nestedRepositories, leftOutPaths: [...new Set([...refusedFiles, ...kept])].sort() }
  }).pipe(
    // Each attempt seeds the index again, so a retry starts from no partial staging.
    Effect.ensuring(
      Effect.promise(() =>
        Promise.all([unlink(index).catch(() => undefined), unlink(`${index}.lock`).catch(() => undefined)]),
      ),
    ),
    retrySnapshot,
  )
})

const readWorkingTree = Effect.fn("ArenaGit.readWorkingTree")(function* (
  git: Git.Interface,
  root: string,
  options?: WorkingTreeSnapshotOptions,
) {
  return (yield* readWorkingTreeState(git, root, options)).tree
})

export const snapshotBase = Effect.fn("ArenaGit.snapshotBase")(function* (input: SnapshotBaseInput) {
  const git = yield* Git.Service
  const { root, commonGitDir } = yield* prepareCanonicalScan(git, input.canonical, "snapshot")
  // Asked at once, as `inspectCanonical` does, since the send waits on this under the repository
  // lock. The working tree is read beside the rest and kept only when the checkout has changes; a
  // failure surfaces in the order these were asked one by one, unmerged paths first.
  const asked = yield* Effect.all(
    {
      conflicts: Effect.exit(conflictPaths(git, root)),
      head: Effect.exit(read(git, root, "read_canonical_head", ["rev-parse", "--verify", "HEAD"])),
      branch: Effect.exit(readBranch(git, root)),
      status: Effect.exit(
        read(git, root, "read_canonical_status", [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--no-renames",
          "--",
          ".",
        ]),
      ),
      indexTree: Effect.exit(
        readIndexState(git, root, "read_canonical_index", input.sideResult !== undefined).pipe(
          Effect.flatMap((state) => {
            const saved = new Set(input.sideResult?.unmergedPaths)
            const later = state.unmergedPaths.filter((path) => !saved.has(path))
            if (later.length === 0) return Effect.succeed(state.tree)
            return Effect.fail(
              new OperationError("read_canonical_index", `In conflict since the save: ${later.join(", ")}`),
            )
          }),
        ),
      ),
      workingTree: Effect.exit(
        readWorkingTree(
          git,
          root,
          input.sideResult ? { keepFilesOf: input.sideResult.tree, unreadable: "refuse" } : {},
        ),
      ),
    },
    { concurrency: "unbounded" },
  )
  const trunkConflicts = yield* settled(asked.conflicts)
  if (trunkConflicts.length > 0 && !input.sideResult) {
    return yield* Effect.fail(
      new OperationError(
        TRUNK_CONFLICT_OPERATION,
        `Unresolved merge conflicts: ${trunkConflicts.join(", ")}`,
        trunkConflicts,
      ),
    )
  }
  const canonicalHead = yield* settled(asked.head)
  const branch = yield* settled(asked.branch)
  const status = yield* settled(asked.status)
  const indexTree = yield* settled(asked.indexTree)
  // Status passes over a closed folder as well, so a worktree with files in one can read as clean.
  if (input.sideResult) yield* settled(asked.workingTree)
  // A clean checkout's tree is read from the head itself, so a commit landing meanwhile cannot
  // pair one commit's tree with another's head.
  const baseTree = status
    ? yield* settled(asked.workingTree)
    : yield* read(git, root, "read_head_tree", ["rev-parse", `${canonicalHead}^{tree}`])
  if (!status) {
    if (input.permanentRef) yield* preserveRef(git, root, input.permanentRef, canonicalHead)
    return {
      root,
      commonGitDir,
      canonicalHead,
      frozenHead: canonicalHead,
      branch,
      clean: true,
      baseCommit: canonicalHead,
      baseTree,
      indexTree,
      ...(input.permanentRef ? { permanentRef: input.permanentRef } : {}),
    } satisfies SnapshotBase
  }

  const baseCommit = yield* read(
    git,
    root,
    "create_snapshot_commit",
    ["commit-tree", baseTree, "-p", canonicalHead, "-m", "Arena base snapshot"],
    {
      env: {
        GIT_AUTHOR_NAME: "OpenCode Arena",
        GIT_AUTHOR_EMAIL: "arena@localhost",
        GIT_AUTHOR_DATE: wrapperDate,
        GIT_COMMITTER_NAME: "OpenCode Arena",
        GIT_COMMITTER_EMAIL: "arena@localhost",
        GIT_COMMITTER_DATE: wrapperDate,
      },
    },
  )
  if (input.permanentRef) yield* preserveRef(git, root, input.permanentRef, baseCommit)
  return {
    root,
    commonGitDir,
    canonicalHead,
    frozenHead: canonicalHead,
    branch,
    clean: false,
    baseCommit,
    baseTree,
    indexTree,
    ...(input.permanentRef ? { permanentRef: input.permanentRef } : {}),
  } satisfies SnapshotBase
})

/**
 * Where a side that left the base's line starts: the fork point with the developer's uncommitted
 * work on it. The side began with that work in its checkout, and `git checkout` carries it to the
 * other branch, so measured from the bare fork point the side is credited with the developer's
 * edits. A clean base has nothing to add. Work that does not merge onto the fork point, or a merge
 * that fails, leaves the bare fork point: the files that clash are then listed as the side's.
 */
const startWithUncommittedWork = Effect.fn("ArenaGit.startWithUncommittedWork")(function* (
  git: Git.Interface,
  root: string,
  input: {
    readonly forkPoint: string
    readonly frozenHead: string
    readonly baseSHA: string
    readonly permanentRef: string
  },
) {
  const bare = { commit: input.forkPoint } as { readonly commit: string; readonly ref?: string }
  if (input.baseSHA === input.frozenHead) return bare
  return yield* Effect.gen(function* () {
    const merged = yield* mergeTrees(git, root, input.frozenHead, input.forkPoint, input.baseSHA)
    if (merged.conflicts.length > 0) return bare
    const commit = yield* read(
      git,
      root,
      "create_start_snapshot",
      ["commit-tree", merged.tree, "-p", input.forkPoint, "-m", "Arena start snapshot"],
      {
        env: {
          GIT_AUTHOR_NAME: "OpenCode Arena",
          GIT_AUTHOR_EMAIL: "arena@localhost",
          GIT_AUTHOR_DATE: wrapperDate,
          GIT_COMMITTER_NAME: "OpenCode Arena",
          GIT_COMMITTER_EMAIL: "arena@localhost",
          GIT_COMMITTER_DATE: wrapperDate,
        },
      },
    )
    // Named by its commit, like the `-head-` refs: a later reply can start from another one.
    const ref = `${input.permanentRef}-from-${commit}`
    yield* preserveRef(git, root, ref, commit)
    return { commit, ref }
  }).pipe(Effect.catch(() => Effect.succeed(bare)))
})

/**
 * Whether a side's folder is still a Git checkout of its own. A side's folder is inside the project,
 * so once its `.git` is gone, Git run there finds the developer's checkout and reads or changes that.
 * Deleting a folder a program works in leaves it behind empty on Windows.
 */
export async function hasOwnCheckout(worktree: string) {
  const present = (path: string) =>
    lstat(path).then(
      () => true,
      (cause) => !isMissingPath(cause),
    )
  const own = join(worktree, ".git")
  if (!(await present(own))) return false
  const link = await readFile(own, "utf8").catch(() => "")
  return !link.startsWith("gitdir: ") || present(resolve(worktree, link.slice("gitdir: ".length).trimEnd()))
}

const requireOwnCheckout = Effect.fnUntraced(function* (worktree: string) {
  if (yield* Effect.promise(() => hasOwnCheckout(worktree))) return
  return yield* Effect.fail(new OperationError("find_worktree_root", SIDE_FILES_DELETED_MESSAGE))
})

export const finalize = Effect.fn("ArenaGit.finalize")(function* (input: FinalizeInput) {
  const git = yield* Git.Service
  yield* requireOwnCheckout(input.worktree)
  const root = yield* readRoot(git, input.worktree, "find_worktree_root")
  const frozenHead = input.frozenHead ?? input.baseSHA
  const isolated = yield* isIsolatedRepository(git, root, input.canonical)
  yield* ensureBaseObjects(git, root, {
    baseSHA: input.baseSHA,
    frozenHead,
    canonical: input.canonical,
    baseRef: input.baseRef,
    isolated,
  })
  const rawHead = yield* read(git, root, "read_raw_head", ["rev-parse", "--verify", "HEAD"])
  const branchResult = yield* git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root })
  const branch = branchResult.exitCode === 0 ? output(branchResult) || undefined : undefined
  const statusArgs = ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames", "--", "."]
  const statusOptions = { env: { GIT_OPTIONAL_LOCKS: "0" } }
  const statusBefore = yield* read(git, root, "read_status_before", statusArgs, statusOptions)

  // Keep staged and unstaged changes separately without taking the contestant's index lock.
  const { tree: finalIndexTree, unmergedPaths } = yield* readIndexState(git, root, "read_final_index", true).pipe(
    retrySnapshot,
  )
  const { tree: finalTree, leftOutPaths } = yield* readWorkingTreeState(git, root, {
    keepFilesOf: input.baseSHA,
    unreadable: "leave_out",
    baseIndexTree: input.baseIndexTree ?? input.baseSHA,
    baseHead: frozenHead,
  })
  const openOperation = yield* repositoryOperation(root).pipe(Effect.catch(() => Effect.succeed(undefined)))
  const rawTree = yield* read(git, root, "read_raw_tree", ["rev-parse", `${rawHead}^{tree}`])
  const rawHeadDescendsFromBase = yield* isAncestor(git, root, frozenHead, rawHead)
  const agentCommits = yield* readCommitChain(git, root, frozenHead, rawHead)
  const renames = yield* caseRenames(git, root, finalTree, input.baseSHA).pipe(
    Effect.catch((cause) => Effect.logWarning("Arena could not read a side's names", { cause }).pipe(Effect.as([]))),
  )
  const wrapperCreated = finalTree !== rawTree || !rawHeadDescendsFromBase || renames.length > 0
  const finalCommit = wrapperCreated
    ? yield* read(
        git,
        root,
        "create_wrapper_commit",
        ["commit-tree", finalTree, "-p", rawHeadDescendsFromBase ? rawHead : input.baseSHA],
        {
          stdin: withCaseRenames("Arena result", renames.length > 0 ? renames : undefined),
          env: {
            GIT_AUTHOR_NAME: "OpenCode Arena",
            GIT_AUTHOR_EMAIL: "arena@localhost",
            GIT_AUTHOR_DATE: wrapperDate,
            GIT_COMMITTER_NAME: "OpenCode Arena",
            GIT_COMMITTER_EMAIL: "arena@localhost",
            GIT_COMMITTER_DATE: wrapperDate,
          },
        },
      )
    : rawHead

  // Deleted while it was read, the trees above can be the developer's.
  yield* requireOwnCheckout(input.worktree)
  yield* writeResultRef(git, root, {
    ref: input.permanentRef,
    target: finalCommit,
    expected: input.expectedPermanentCommit,
    canonical: input.canonical,
    isolated,
  })
  const finalIndexRef = `${input.permanentRef}-index`
  yield* writeResultRef(git, root, {
    ref: finalIndexRef,
    target: finalIndexTree,
    expected: input.expectedFinalIndexTree,
    canonical: input.canonical,
    isolated,
  })
  // Ancestry is about the frozen canonical history, never the synthetic dirty-tree evidence commit
  // used to render a comparison.
  const baseIsAncestor = rawHeadDescendsFromBase
  // A side that moved to another branch whose history leaves the base's, such as an open PR's tip,
  // wins as that branch and leaves the battle's branch as it was. Measured from the base, it would be
  // credited with undoing everything the base gained since that branch forked. A side still on the
  // battle's branch is measured from the base: winning moves that branch, rewinds included.
  const leftBaseLine = !baseIsAncestor && branch !== input.battleBranch
  // Unrelated or unreadable history falls back to the base rather than losing the result.
  const forkPoint = leftBaseLine
    ? yield* mergeBase(git, root, frozenHead, rawHead).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : undefined
  const start = forkPoint
    ? yield* startWithUncommittedWork(git, root, {
        forkPoint,
        frozenHead,
        baseSHA: input.baseSHA,
        permanentRef: input.permanentRef,
      })
    : undefined
  const changesFrom = start?.commit ?? input.baseSHA
  const stats = yield* read(git, root, "read_diff_stats", [
    "diff",
    "--no-ext-diff",
    "--no-renames",
    "--numstat",
    changesFrom,
    finalCommit,
    "--",
    ".",
  ])
  const statusAfter = yield* read(git, root, "read_status_after", statusArgs, statusOptions)
  const fullyCommitted = statusBefore.length === 0
  const agentCommit = agentCommits.at(-1)

  return {
    rawHead,
    ...(branch ? { branch } : {}),
    statusBefore,
    statusAfter,
    wrapperCreated,
    finalCommit,
    finalTree,
    ...(agentCommit ? { agentCommit } : {}),
    agentCommits,
    commitChain: agentCommits,
    finalIndexTree,
    finalIndexRef,
    unmergedPaths,
    ...(openOperation ? { openOperation } : {}),
    leftOutPaths,
    fullyCommitted,
    baseIsAncestor,
    changesFrom,
    ...(start?.ref ? { changesFromRef: start.ref } : {}),
    permanentRef: input.permanentRef,
    diff: parseStats(stats),
  } satisfies FinalizedResult
})

export const applyFastForward = Effect.fn("ArenaGit.applyFastForward")(function* (input: ApplyInput) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_canonical_root")
  const previousHead = yield* read(git, root, "read_canonical_head", ["rev-parse", "--verify", "HEAD"])
  if (previousHead !== input.expectedBaseSHA) {
    return yield* Effect.fail(
      new OperationError(
        "verify_canonical_head",
        `Canonical HEAD changed from ${input.expectedBaseSHA} to ${previousHead}`,
      ),
    )
  }

  const status = yield* read(git, root, "read_canonical_status", [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--no-renames",
    "--",
    ".",
  ])
  if (status) {
    return yield* Effect.fail(new OperationError("verify_canonical_status", "Canonical checkout has local changes"))
  }

  const branch = yield* readBranch(git, root)
  if (branch !== input.expectedBranch) {
    return yield* Effect.fail(
      new OperationError(
        "verify_canonical_branch",
        `Canonical branch changed from ${input.expectedBranch ?? "a detached HEAD"} to ${branch ?? "a detached HEAD"}`,
      ),
    )
  }
  if (!(yield* isAncestor(git, root, input.expectedBaseSHA, input.resultCommit))) {
    return yield* Effect.fail(
      new OperationError("verify_result_ancestry", "Contestant result does not descend from base"),
    )
  }
  if (input.selectedRef) yield* preserveRef(git, root, input.selectedRef, input.resultCommit)

  yield* run(git, root, "apply_fast_forward", ["merge", "--ff-only", "--no-edit", input.resultCommit])
  const resultingHead = yield* read(git, root, "verify_applied_head", ["rev-parse", "--verify", "HEAD"])
  if (resultingHead !== input.resultCommit) {
    return yield* Effect.fail(new OperationError("verify_applied_head", "Fast-forward did not reach contestant result"))
  }

  return { previousHead, resultingHead, branch } satisfies ApplyResult
})

export const applySnapshot = Effect.fn("ArenaGit.applySnapshot")(function* (input: ApplySnapshotInput) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_canonical_root")
  const previousHead = yield* read(git, root, "read_canonical_head", ["rev-parse", "--verify", "HEAD"])
  const branch = yield* readBranch(git, root)
  if (!(yield* isAncestor(git, root, input.expectedBaseCommit, input.resultCommit))) {
    return yield* Effect.fail(
      new OperationError("verify_result_ancestry", "Contestant result does not descend from snapshot base"),
    )
  }
  if (input.selectedRef) yield* preserveRef(git, root, input.selectedRef, input.resultCommit)

  const indexTree = yield* readIndexTree(git, root, "read_canonical_index")
  const currentTree = yield* readWorkingTree(git, root)
  const resultTree = yield* read(git, root, "read_result_tree", ["rev-parse", `${input.resultCommit}^{tree}`])
  if (currentTree === resultTree) return { previousHead, resultingHead: previousHead, branch } satisfies ApplyResult
  const merged =
    currentTree === input.expectedBaseTree
      ? { tree: resultTree, conflicts: [] as string[] }
      : yield* mergeIntoWorkingTree(git, root, {
          baseCommit: input.expectedBaseCommit,
          currentTree,
          resultCommit: input.resultCommit,
        })

  const patch = yield* run(git, root, "read_snapshot_result_patch", patchArgs(currentTree, merged.tree), {
    maxOutputBytes: 100 * 1024 * 1024,
  })
  if (patch.truncated) {
    return yield* Effect.fail(new OperationError("read_snapshot_result_patch", "Selected result patch is too large"))
  }
  if (patch.stdout.length > 0) {
    yield* run(git, root, "apply_snapshot_result", ["apply", "--binary", "--whitespace=nowarn", "-"], {
      stdin: Stream.make(new TextEncoder().encode(patch.text())),
    })
  }
  const appliedTree = yield* readWorkingTree(git, root)
  if (appliedTree !== merged.tree) {
    return yield* Effect.fail(
      new OperationError("verify_applied_snapshot", "Applied working tree does not match the selected result"),
    )
  }
  const resultingIndex = yield* readIndexTree(git, root, "verify_canonical_index")
  if (resultingIndex !== indexTree) {
    return yield* Effect.fail(
      new OperationError("verify_canonical_index", "Applying the selected result changed the canonical index"),
    )
  }
  return {
    previousHead,
    resultingHead: previousHead,
    branch,
    ...(merged.conflicts.length > 0 ? { conflicts: merged.conflicts } : {}),
  } satisfies ApplyResult
})

const mergeIntoWorkingTree = Effect.fn("ArenaGit.mergeIntoWorkingTree")(function* (
  git: Git.Interface,
  root: string,
  input: { readonly baseCommit: string; readonly currentTree: string; readonly resultCommit: string },
) {
  // The result descends from the base (the caller checked), so parenting the checkout's tree on
  // the base leaves the base as the merge's only merge base.
  const currentCommit = yield* read(
    git,
    root,
    "create_current_commit",
    ["commit-tree", input.currentTree, "-p", input.baseCommit, "-m", "Arena canonical snapshot"],
    {
      env: {
        GIT_AUTHOR_NAME: "OpenCode Arena",
        GIT_AUTHOR_EMAIL: "arena@localhost",
        GIT_AUTHOR_DATE: wrapperDate,
        GIT_COMMITTER_NAME: "OpenCode Arena",
        GIT_COMMITTER_EMAIL: "arena@localhost",
        GIT_COMMITTER_DATE: wrapperDate,
      },
    },
  )
  const result = yield* git.run(["merge-tree", "--write-tree", currentCommit, input.resultCommit], {
    cwd: root,
    maxOutputBytes: 16 * 1024 * 1024,
  })
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    const detail = result.stderr.toString("utf8").trim() || "git merge-tree failed"
    return yield* Effect.fail(new OperationError("merge_result_into_canonical", detail))
  }
  const [tree, ...rest] = output(result).split(/\r?\n/)
  if (!tree) {
    return yield* Effect.fail(
      new OperationError("merge_result_into_canonical", "git merge-tree returned no merged tree"),
    )
  }
  return { tree, conflicts: result.exitCode === 0 ? [] : conflictedPaths(rest) }
})

function conflictedPaths(lines: readonly string[]): string[] {
  const paths = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) break
    const path = line.split("\t").slice(1).join("\t").trim()
    if (path) paths.add(path)
  }
  return [...paths]
}

export const repositoryKey = Effect.fn("ArenaGit.repositoryKey")(function* (directory: string) {
  const git = yield* Git.Service
  return yield* read(git, directory, "read_common_git_dir", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])
})

/** Check repository lineage without requiring the commit to be reachable from a branch. */
export const containsCommit = Effect.fn("ArenaGit.containsCommit")(function* (input: {
  readonly repository: string
  readonly commit: string
}) {
  const git = yield* Git.Service
  const result = yield* git.run(["cat-file", "-e", `${input.commit}^{commit}`], { cwd: input.repository })
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString("utf8")
    if (ArenaGitCorruption.isCorruption(detail) || ArenaGitCorruption.accessFailed(detail)) {
      return yield* Effect.fail(new OperationError("check_commit", detail))
    }
  }
  return result.exitCode === 0
})

/**
 * The branch named by the checkout's HEAD file, or `undefined` when only Git can tell: a HEAD that
 * is not a plain branch or commit, a reftable repository (`refs/heads/.invalid`), or a read error.
 * A detached HEAD answers `{ branch: undefined }`, as `symbolic-ref --quiet` does.
 */
export async function branchFromHeadFile(root: string): Promise<{ branch: string | undefined } | undefined> {
  try {
    const dotGit = join(root, ".git")
    let gitDirectory = dotGit
    if ((await stat(dotGit)).isFile()) {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"))
      if (!pointer) return undefined
      gitDirectory = resolve(root, pointer[1])
    }
    const head = (await readFile(join(gitDirectory, "HEAD"), "utf8")).trim()
    const ref = /^ref: refs\/heads\/(.+)$/.exec(head)
    if (ref) return ref[1] === ".invalid" ? undefined : { branch: ref[1] }
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return { branch: undefined }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * The canonical checkout's branch and nothing else, for the stream poll, which asks every second
 * while a ready chat is open. Reading HEAD costs no process; on Windows a Git start is tens of
 * milliseconds, which made an idle open chat use a steady share of a core. Git answers only what
 * the file cannot.
 */
export const readCanonicalBranch = Effect.fn("ArenaGit.readCanonicalBranch")(function* (root: string) {
  const known = yield* Effect.promise(() => branchFromHeadFile(root))
  if (known) return known.branch
  const git = yield* Git.Service
  return yield* readBranch(git, root)
})

/**
 * A vote passes `newFiles: false`, since looking for untracked files is slow in a big project. A new worktree or
 * repository that is damaged isn't refused then, but the snapshot before the winner is written still refuses it.
 */
export const inspectCanonical = Effect.fn("ArenaGit.inspectCanonical")(function* (
  directory: string,
  options?: { readonly newFiles?: boolean },
) {
  const git = yield* Git.Service
  const { root, commonGitDir, excluded } = yield* prepareCanonicalScan(git, directory, "inspect")
  // Given the root, every question is independent, and on Windows each is a process start of tens
  // of milliseconds, so they are asked at once. A failure still surfaces in the order they were
  // asked one by one. The index tree is read beside them and kept only when nothing is unmerged,
  // the one case where `write-tree` can answer.
  const asked = yield* Effect.all(
    {
      head: Effect.exit(read(git, root, "read_canonical_head", ["rev-parse", "--verify", "HEAD"])),
      branch: Effect.exit(readBranch(git, root)),
      // Only its failure counts, as when HEAD or a submodule is damaged. Without the new files Git doesn't look for
      // them in a submodule either, so a project that has one gets the full look.
      status: Effect.exit(
        Effect.gen(function* () {
          const index =
            options?.newFiles === false ? yield* git.run(["ls-files", "--stage", "-z"], { cwd: root }) : undefined
          const plain = index?.exitCode === 0 && gitlinks(index.text()).size === 0
          const untracked = `--untracked-files=${plain ? "no" : "normal"}`
          const args = ["status", "--porcelain=v1", "-z", untracked, "--no-renames", "--", "."]
          return yield* run(git, root, "read_canonical_status", args)
        }),
      ),
      conflicts: Effect.exit(conflictPaths(git, root)),
      // write-tree may need to create objects. Viewing a read-only checkout does not require them.
      indexTree: Effect.exit(excluded ? readIndexTree(git, root, "read_canonical_index") : Effect.succeed(undefined)),
    },
    { concurrency: "unbounded" },
  )
  const head = yield* settled(asked.head)
  const branch = yield* settled(asked.branch)
  yield* settled(asked.status)
  const conflicts = yield* settled(asked.conflicts)
  return {
    root,
    commonGitDir,
    head,
    branch,
    detached: branch === undefined,
    ...(conflicts.length > 0 ? {} : { indexTree: yield* settled(asked.indexTree) }),
    conflicts,
  } satisfies CanonicalState
})

/** What an exit held, as the effect that produced it would have ended. */
const settled = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)

const conflictPaths = Effect.fn("ArenaGit.conflictPaths")(function* (git: Git.Interface, root: string) {
  const files = yield* read(git, root, "read_conflicts", ["diff", "--name-only", "--diff-filter=U"])
  return files.split(/\r?\n/).filter(Boolean)
})

/** A replayed winner commit is not applied until Git's cherry-pick has been continued. */
export const hasCherryPickInProgress = Effect.fn("ArenaGit.hasCherryPickInProgress")(function* (canonical: string) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, canonical, "find_cherry_pick_root")
  const result = yield* git.run(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], { cwd: root })
  if (result.exitCode === 0) return true
  if (result.exitCode === 1) return false
  const detail = result.stderr.toString("utf8").trim() || "Failed to inspect cherry-pick state"
  return yield* Effect.fail(new OperationError("inspect_cherry_pick", detail))
})

/**
 * The Git operation the checkout is part way through, if any. A promotion writes HEAD, the index,
 * and the files, so it waits until the developer finishes or aborts a merge, rebase, cherry-pick,
 * or revert rather than writing under it.
 */
export const repositoryOperation = Effect.fn("ArenaGit.repositoryOperation")(function* (canonical: string) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, canonical, "find_operation_root")
  const states = [
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ] as const
  // One process answers every location, one line each in the order asked.
  const locations = (yield* read(git, root, "locate_operation_state", [
    "rev-parse",
    ...states.flatMap(([path]) => ["--git-path", path]),
  ])).split(/\r?\n/)
  if (locations.length !== states.length) {
    return yield* Effect.fail(new OperationError("locate_operation_state", "git rev-parse returned the wrong number of paths"))
  }
  for (const [index, [, operation]] of states.entries()) {
    const present = yield* Effect.promise(() =>
      lstat(resolve(root, locations[index]!)).then(
        () => true,
        () => false,
      ),
    )
    if (present) return operation
  }
  return undefined
})

/** Keep conflict markers as ordinary dirty files so a completed turn never blocks later work. */
/**
 * Which of a promotion's conflicted paths still carry markers.
 *
 * The promotion writes its whole result in one step, so a conflicted path ends as an ordinary
 * dirty file: the index entry is HEAD's, nothing is unmerged, and no sequencer is left open.
 * `git diff --diff-filter=U` therefore cannot tell a checkout someone has resolved from one
 * nobody has touched. The markers can, and they are the only durable record of the work left,
 * so they are what the parked turn waits on.
 *
 * A path that is gone was resolved by deleting it, which is an answer like any other.
 */
export const unresolvedConflictPaths = Effect.fn("ArenaGit.unresolvedConflictPaths")(function* (input: {
  readonly canonical: string
  readonly paths: readonly string[]
}) {
  if (input.paths.length === 0) return [] as readonly string[]
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_conflict_marker_root")
  const unresolved = yield* Effect.forEach(
    input.paths,
    (path) =>
      Effect.tryPromise({
        try: async () => {
          const content = await readFile(join(root, path), "utf8").catch(() => null)
          if (content === null) return null
          return /^<<<<<<< /m.test(content) && /^>>>>>>> /m.test(content) ? path : null
        },
        catch: (cause) =>
          new OperationError("inspect_conflict_markers", cause instanceof Error ? cause.message : String(cause)),
      }),
    { concurrency: 8 },
  )
  return unresolved.filter((path): path is string => path !== null)
})

export const acceptWinnerConflicts = Effect.fn("ArenaGit.acceptWinnerConflicts")(function* (input: {
  readonly canonical: string
  /** Conflicts the promotion reported. They are already ordinary dirty files with markers. */
  readonly reported?: readonly string[]
  /**
   * Rewrite each unmerged path from the index's three stages before clearing it. Only safe while
   * those files are untouched: it overwrites whatever is on disk, so a resolution in progress
   * would go with it. Off when the caller is settling an index whose markers the user may
   * already have worked through.
   */
  readonly materialize?: boolean
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_accepted_conflict_root")
  const conflicts = yield* conflictPaths(git, root)

  // Some conflicts originate from cached-only patches, so explicitly materialize the
  // three-way result before clearing the unmerged index.
  if (conflicts.length > 0 && input.materialize !== false) {
    yield* run(git, root, "materialize_winner_conflicts", ["checkout", "--conflict=merge", "--", ...conflicts])
  }
  const cherryPick = yield* git.run(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], { cwd: root })
  if (cherryPick.exitCode === 0) {
    yield* run(git, root, "quit_conflicted_winner_replay", ["cherry-pick", "--quit"])
  } else if (cherryPick.exitCode !== 1) {
    const detail = cherryPick.stderr.toString("utf8").trim() || "Failed to inspect cherry-pick state"
    return yield* Effect.fail(new OperationError("inspect_cherry_pick", detail))
  }
  if (conflicts.length > 0) {
    yield* run(git, root, "clear_winner_conflict_index", ["reset", "--mixed", "HEAD"])
  }

  const remaining = yield* conflictPaths(git, root)
  if (remaining.length > 0) {
    return yield* Effect.fail(
      new OperationError("accept_winner_conflicts", `Unresolved index entries remain: ${remaining.join(", ")}`),
    )
  }
  return { conflicts: [...new Set([...(input.reported ?? []), ...conflicts])] } as const
})

// Keep the index snapshot as a sibling ref. A child ref would make Git reject the pair
// because a ref cannot simultaneously be both an object and a directory.
const safetyIndexRef = (safetyRef: string) => `${safetyRef}-index`

const snapshotCommit = Effect.fn("ArenaGit.snapshotCommit")(function* (
  git: Git.Interface,
  root: string,
  tree: string,
  parent: string,
  message: string,
  options?: { readonly second?: string; readonly renames?: readonly CaseRename[] },
) {
  const parents = ["-p", parent, ...(options?.second ? ["-p", options.second] : [])]
  return yield* read(git, root, "create_promotion_snapshot", ["commit-tree", tree, ...parents], {
    stdin: withCaseRenames(message, options?.renames),
    env: {
      GIT_AUTHOR_NAME: "OpenCode Arena",
      GIT_AUTHOR_EMAIL: "arena@localhost",
      GIT_AUTHOR_DATE: wrapperDate,
      GIT_COMMITTER_NAME: "OpenCode Arena",
      GIT_COMMITTER_EMAIL: "arena@localhost",
      GIT_COMMITTER_DATE: wrapperDate,
    },
  })
})

/**
 * A tree-to-tree patch `git apply` reads back. Plumbing, because porcelain `git diff` follows the
 * developer's diff config: `diff.noprefix` and the prefix settings break apply's path stripping,
 * `color.ui=always` and textconv drivers put bytes in the patch that no blob holds, and
 * `diff.submodule` or `diff.ignoreSubmodules` rewrite or drop gitlink changes. The flags pin what
 * `diff-tree` already defaults to, so its output is the porcelain patch under default config.
 */
function patchArgs(from: string, to: string) {
  return [
    "diff-tree",
    "-r",
    "-p",
    "--binary",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--ignore-submodules=none",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    from,
    to,
  ]
}

const diffTrees = Effect.fn("ArenaGit.diffTrees")(function* (
  git: Git.Interface,
  root: string,
  from: string,
  to: string,
) {
  const patch = yield* run(git, root, "read_tree_delta", patchArgs(from, to), {
    maxOutputBytes: 100 * 1024 * 1024,
  })
  if (patch.truncated) return yield* Effect.fail(new OperationError("read_tree_delta", "Git tree delta is too large"))
  return patch.text()
})

/** Return the selected result's patch without creating a public commit. */
export const resultPatch = Effect.fn("ArenaGit.resultPatch")(function* (input: {
  readonly canonical: string
  readonly baseCommit: string
  readonly resultCommit: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_result_patch_root")
  return yield* diffTrees(git, root, input.baseCommit, input.resultCommit)
})

/** Import an isolated contestant ref into the canonical repository without moving its branch. */
export const importResultRef = Effect.fn("ArenaGit.importResultRef")(function* (input: {
  readonly canonical: string
  readonly sourceRepository: string
  readonly sourceRef: string
  readonly destinationRef: string
  readonly expectedCommit: string
  readonly objectType?: "commit" | "tree"
  /** Previous admitted destination value when finalization is continuing the same run. */
  readonly expectedDestinationCommit?: string
}) {
  return yield* importPrivateRef({
    canonical: input.canonical,
    sourceRepository: input.sourceRepository,
    sourceRef: input.sourceRef,
    destinationRef: input.destinationRef,
    expected: input.expectedCommit,
    objectType: input.objectType ?? "commit",
    previous: input.expectedDestinationCommit,
  })
})

/**
 * Save the exact public state, clear the checkout, and apply the selected result. The two
 * snapshot commits are reachable only through private refs: they are recovery objects, never
 * commits on the user's branch. The index snapshot is separate so staged and unstaged changes
 * can be reconstructed after a promotion.
 */
export const preparePromotion = Effect.fn("ArenaGit.preparePromotion")(function* (input: {
  readonly canonical: string
  readonly expectedBranch?: string
  readonly baseCommit: string
  readonly resultCommit: string
  readonly safetyRef: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_promotion_root")
  const branch = yield* readBranch(git, root)
  if (input.expectedBranch !== undefined && branch !== input.expectedBranch) {
    return yield* Effect.fail(
      new OperationError(
        "verify_canonical_branch",
        `Public branch changed from ${input.expectedBranch} to ${branch ?? "a detached HEAD"}`,
      ),
    )
  }
  const previousHead = yield* read(git, root, "read_promotion_head", ["rev-parse", "--verify", "HEAD"])
  if (!(yield* isAncestor(git, root, input.baseCommit, previousHead))) {
    return yield* Effect.fail(
      new OperationError("verify_public_ancestry", "The public branch no longer descends from the battle base"),
    )
  }
  yield* run(git, root, "validate_public_safety_ref", ["check-ref-format", input.safetyRef])
  const status = yield* read(git, root, "read_public_status", [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--no-renames",
    "--",
    ".",
  ])
  const indexTree = yield* readIndexTree(git, root, "read_public_index")
  const workingTree = status
    ? yield* readWorkingTree(git, root)
    : yield* read(git, root, "read_public_head_tree", ["rev-parse", `${previousHead}^{tree}`])
  const safety = yield* snapshotCommit(git, root, workingTree, previousHead, "Agent Duel public safety snapshot")
  const indexSnapshot = yield* snapshotCommit(git, root, indexTree, previousHead, "Agent Duel public index snapshot")
  const indexRef = safetyIndexRef(input.safetyRef)
  yield* preserveRef(git, root, input.safetyRef, safety)
  yield* preserveRef(git, root, indexRef, indexSnapshot)
  yield* run(git, root, "clear_public_for_promotion", ["reset", "--hard", previousHead])
  yield* run(git, root, "clean_public_for_promotion", ["clean", "-fd", "--", "."])

  const patch = yield* diffTrees(git, root, input.baseCommit, input.resultCommit)
  if (patch) {
    const applied = yield* git.run(["apply", "--3way", "--index", "--binary", "--whitespace=nowarn", "-"], {
      cwd: root,
      stdin: Stream.make(new TextEncoder().encode(patch)),
    })
    if (applied.exitCode !== 0) {
      const conflicts = yield* conflictPaths(git, root)
      if (conflicts.length > 0) return { previousHead, branch, safetyRef: input.safetyRef, safetyIndexRef: indexRef, conflicts }
      const detail = applied.stderr.toString("utf8").trim() || "Failed to apply the selected result"
      return yield* Effect.fail(new OperationError("apply_selected_result", detail))
    }
  }
  return { previousHead, branch, safetyRef: input.safetyRef, safetyIndexRef: indexRef, conflicts: [] } satisfies PromotionPreparation
})

const applyPatch = Effect.fn("ArenaGit.applyPatch")(function* (
  git: Git.Interface,
  root: string,
  patch: string,
  cached: boolean,
) {
  if (!patch) return [] as string[]
  const args = cached
    ? ["apply", "--3way", "--cached", "--binary", "--whitespace=nowarn", "-"]
    : ["apply", "--3way", "--binary", "--whitespace=nowarn", "-"]
  const applied = yield* git.run(args, {
    cwd: root,
    stdin: Stream.make(new TextEncoder().encode(patch)),
  })
  if (applied.exitCode !== 0) {
    const conflicts = yield* conflictPaths(git, root)
    if (conflicts.length > 0) return conflicts
    const detail = applied.stderr.toString("utf8").trim() || "Failed to apply saved Git state"
    return yield* Effect.fail(new OperationError("apply_saved_state", detail))
  }
  return [] as string[]
})

// Recovery starts from a clean checkout. Restoring a saved index therefore has to materialize
// that index in the working tree too: `--cached` alone leaves a staged new file absent on disk.
const applyIndexAndWorktreePatch = Effect.fn("ArenaGit.applyIndexAndWorktreePatch")(function* (
  git: Git.Interface,
  root: string,
  patch: string,
) {
  if (!patch) return [] as string[]
  const applied = yield* git.run(["apply", "--3way", "--index", "--binary", "--whitespace=nowarn", "-"], {
    cwd: root,
    stdin: Stream.make(new TextEncoder().encode(patch)),
  })
  if (applied.exitCode !== 0) {
    const conflicts = yield* conflictPaths(git, root)
    if (conflicts.length > 0) return conflicts
    const detail = applied.stderr.toString("utf8").trim() || "Failed to restore saved index"
    return yield* Effect.fail(new OperationError("restore_saved_index", detail))
  }
  return [] as string[]
})

const applyPlainWorktreePatch = Effect.fn("ArenaGit.applyPlainWorktreePatch")(function* (
  git: Git.Interface,
  root: string,
  patch: string,
) {
  if (!patch) return [] as string[]
  const applied = yield* git.run(["apply", "--binary", "--whitespace=nowarn", "-"], {
    cwd: root,
    stdin: Stream.make(new TextEncoder().encode(patch)),
  })
  if (applied.exitCode === 0) return [] as string[]
  const detail = applied.stderr.toString("utf8").trim() || "Failed to apply exact Git state"
  return yield* Effect.fail(new OperationError("apply_exact_worktree_state", detail))
})

const promotionBranchMarkerRef = (safetyRef: string) => `${safetyRef}-created-branch`
// An existing target branch is restored from these two refs. The `-target-existing` ref is
// the marker that the branch predated the promotion; `-target-tip` is where it pointed.
const targetTipRef = (safetyRef: string) => `${safetyRef}-target-tip`
const targetExistingRef = (safetyRef: string) => `${safetyRef}-target-existing`
/** The commit the promotion moved an existing target branch to, so recovery knows it as its own. */
const targetWrittenRef = (safetyRef: string) => `${safetyRef}-target-written`
// What the apply writes, recorded before it writes it: the working tree and the index it leaves, each
// on the commit HEAD ends on. Until then they hold the safety snapshot, which reads as nothing written.
// Where the apply leaves out paths the checkout already holds (`occupiedPaths`), the working tree's commit
// has a second parent, the result with them in it, so what the two trees differ on is what was left out.
// A restore after a quit puts back only what still holds what the apply wrote (`undoApply`).
const appliedRef = (safetyRef: string) => `${safetyRef}-applied`
const appliedIndexRef = (safetyRef: string) => `${safetyRef}-applied-index`
const recordApplied = (git: Git.Interface, root: string, safetyRef: string, worktree: string, index: string) =>
  updateRefs(git, root, "record_applied_state", [
    `update ${appliedRef(safetyRef)} ${worktree}`,
    `update ${appliedIndexRef(safetyRef)} ${index}`,
  ])

/** Promote real contestant commits, preserving their OIDs when the frozen branch is unchanged. */
export const applyPromotionState = Effect.fn("ArenaGit.applyPromotionState")(function* (input: {
  readonly canonical: string
  readonly expectedHead: string
  readonly baseCommit: string
  readonly frozenHead?: string
  readonly agentCommit?: string
  readonly agentCommits?: readonly string[]
  readonly resultCommit?: string
  readonly finalIndexTree?: string
  readonly fullyCommitted?: boolean
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_promotion_state_root")
  const head = yield* read(git, root, "read_precommit_head", ["rev-parse", "--verify", "HEAD"])
  if (head !== input.expectedHead) {
    return yield* Effect.fail(
      new OperationError("verify_precommit_head", `Public HEAD changed from ${input.expectedHead} to ${head}`),
    )
  }
  const conflicts = yield* conflictPaths(git, root)
  if (conflicts.length > 0) {
    return yield* Effect.fail(new OperationError("verify_conflicts", `Unresolved files: ${conflicts.join(", ")}`))
  }
  const commits = [...(input.agentCommits ?? (input.agentCommit ? [input.agentCommit] : []))]
  if (commits.length === 0) {
    // The selected patch is intentionally left as ordinary working-tree state. No wrapper
    // commit is introduced for a zero-commit contestant.
    yield* run(git, root, "leave_selected_result_uncommitted", ["reset", "--mixed", "HEAD"])
    return { resultingHead: head, conflicts: [] } satisfies PromotionApplyResult
  }

  const tip = commits[commits.length - 1]!
  const firstParent = yield* read(git, root, "read_first_agent_parent", ["rev-parse", `${commits[0]}^`])
  const branchResult = yield* git.run(["symbolic-ref", "--quiet", "HEAD"], { cwd: root })
  // `HEAD` itself is an updateable ref when the canonical checkout is detached. Updating it
  // retains exact OIDs just as updating the branch ref does.
  const branchRef = branchResult.exitCode === 0 ? output(branchResult) : "HEAD"
  const frozenHead = input.frozenHead ?? input.baseCommit
  const exact = head === frozenHead && firstParent === frozenHead
  if (exact) {
    // Discard the prepared patch and move the branch ref atomically to the contestant's
    // actual tip. This is the only path that can retain every original commit OID.
    yield* run(git, root, "install_agent_commit", ["update-ref", branchRef, tip, head])
    yield* run(git, root, "checkout_agent_commit", ["reset", "--hard", tip])
  } else {
    // A canonical branch that advanced after the battle started gets the ordered chain
    // replayed. Git's normal cherry-pick machinery is intentionally used so conflicts remain
    // visible in the index and worktree for the caller to resolve.
    yield* run(git, root, "reset_before_agent_replay", ["reset", "--hard", head])
    const replayEnv = yield* replayCommitterEnv(git, root)
    for (const commit of commits) {
      const replayed = yield* git.run(
        ["cherry-pick", "--allow-empty", "--keep-redundant-commits", commit],
        { cwd: root, ...(Object.keys(replayEnv).length > 0 ? { env: replayEnv } : {}) },
      )
      if (replayed.exitCode !== 0) {
        const replayConflicts = yield* conflictPaths(git, root)
        if (replayConflicts.length > 0) {
          return { resultingHead: head, conflicts: replayConflicts } satisfies PromotionApplyResult
        }
        const detail = replayed.stderr.toString("utf8").trim() || "Failed to replay contestant commit"
        return yield* Effect.fail(new OperationError("replay_agent_commit", detail))
      }
    }
  }

  if (input.fullyCommitted !== false || !input.resultCommit) {
    const resultingHead = yield* read(git, root, "read_promoted_head", ["rev-parse", "HEAD"])
    return { resultingHead, conflicts: [] } satisfies PromotionApplyResult
  }

  // Restore only the residual state after the real commit chain. The final index tree and
  // final commit tree are separate, so staged, unstaged, and untracked files stay distinct.
  const promoted = yield* read(git, root, "read_promoted_tip", ["rev-parse", "HEAD"])
  // Materialize the complete final worktree first. A cached-only patch would create an index
  // entry without creating the corresponding staged file in the worktree.
  const worktreePatch = yield* diffTrees(git, root, promoted, input.resultCommit)
  const worktreeConflicts = yield* applyPatch(git, root, worktreePatch, false)
  if (worktreeConflicts.length > 0) return { resultingHead: promoted, conflicts: worktreeConflicts } satisfies PromotionApplyResult
  const indexTree = input.finalIndexTree
    ? yield* diffTrees(git, root, promoted, input.finalIndexTree)
    : ""
  const stagedConflicts = yield* applyPatch(git, root, indexTree, true)
  if (stagedConflicts.length > 0) return { resultingHead: promoted, conflicts: stagedConflicts } satisfies PromotionApplyResult
  return { resultingHead: promoted, conflicts: [] } satisfies PromotionApplyResult
})

/**
 * Promote one complete contestant result while keeping the public baseline separate from the
 * contestant's private commit history. Public edits are merged as deltas; the frozen baseline is
 * never restored on top of a winner that already committed it.
 */
export const promoteWinnerState = Effect.fn("ArenaGit.promoteWinnerState")(function* (
  input: PromoteWinnerStateInput,
) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_winner_promotion_root")
  const branch = yield* readBranch(git, root)
  if (
    (input.expectedBranch !== undefined && branch !== input.expectedBranch) ||
    (input.expectedDetached === true && branch !== undefined)
  ) {
    return yield* Effect.fail(
      new OperationError(
        "verify_canonical_branch",
        `Public branch changed from ${input.expectedBranch ?? "a detached HEAD"} to ${branch ?? "a detached HEAD"}`,
      ),
    )
  }
  const targetBranchRef =
    input.targetBranch !== undefined && input.targetBranch !== branch
      ? `refs/heads/${input.targetBranch}`
      : undefined
  let existingTargetTip: string | undefined
  const targetWorktrees: string[] = []
  if (targetBranchRef) {
    yield* run(git, root, "validate_winner_target_branch", ["check-ref-format", targetBranchRef])
    const existingTarget = yield* git.run(["rev-parse", "--verify", "--quiet", targetBranchRef], { cwd: root })
    if (existingTarget.exitCode !== 0 && existingTarget.exitCode !== 1) {
      return yield* Effect.fail(
        new OperationError("inspect_target_branch", `Failed to inspect winning branch ${input.targetBranch}`),
      )
    }
    if (existingTarget.exitCode === 0) {
      existingTargetTip = output(existingTarget)
      const taken = new Set((input.takeTargetFrom ?? []).map((path) => resolve(path)))
      for (const item of yield* inspectWorktrees(git, root)) {
        if (item.branch !== input.targetBranch) continue
        if (!taken.has(resolve(item.path))) {
          return yield* Effect.fail(
            new OperationError(
              "target_branch_checked_out",
              `${input.targetBranch} is checked out at ${item.path}. Switch that worktree away from the branch, then retry.`,
            ),
          )
        }
        targetWorktrees.push(item.path)
      }
    }
  }
  const currentHead = yield* read(git, root, "read_winner_promotion_head", ["rev-parse", "--verify", "HEAD"])
  // One process for the four trees, one line each in the order asked.
  const [baseWorkingTree, baseIndexTree, resultTree, finalIndexTree] = (yield* read(git, root, "verify_winner_trees", [
    "rev-parse",
    `${input.baseWorkingTree}^{tree}`,
    `${input.baseIndexTree}^{tree}`,
    `${input.resultCommit}^{tree}`,
    `${input.finalIndexTree}^{tree}`,
  ])).split(/\r?\n/)
  if (!baseWorkingTree || !baseIndexTree || !resultTree || !finalIndexTree) {
    return yield* Effect.fail(new OperationError("verify_winner_trees", "git rev-parse returned too few trees"))
  }
  const publicIndexTree = yield* readIndexTree(git, root, "read_public_winner_index")
  const publicWorkingTree = yield* readWorkingTree(git, root)
  const currentHeadTree = yield* read(git, root, "read_public_head_tree", ["rev-parse", `${currentHead}^{tree}`])

  yield* run(git, root, "validate_winner_safety_ref", ["check-ref-format", input.safetyRef])
  const indexSafetyRef = safetyIndexRef(input.safetyRef)
  if (!input.dryRun) {
    const safetyCommit = yield* snapshotCommit(
      git,
      root,
      publicWorkingTree,
      currentHead,
      "Agent Duel public safety snapshot",
    )
    const safetyIndexCommit = yield* snapshotCommit(
      git,
      root,
      publicIndexTree,
      currentHead,
      "Agent Duel public index snapshot",
    )
    // Until the planned trees are known, the record describes a checkout with nothing to undo.
    // Publish it with the snapshots so a refused write cannot leave a snapshot without its record.
    const refs = [
      `create ${input.safetyRef} ${safetyCommit}`,
      `create ${indexSafetyRef} ${safetyIndexCommit}`,
      `create ${appliedRef(input.safetyRef)} ${safetyCommit}`,
      `create ${appliedIndexRef(input.safetyRef)} ${safetyIndexCommit}`,
    ]
    if (existingTargetTip) {
      refs.push(
        `create ${targetTipRef(input.safetyRef)} ${existingTargetTip}`,
        `create ${targetExistingRef(input.safetyRef)} ${existingTargetTip}`,
      )
    }
    yield* updateRefs(git, root, "create_apply_snapshots", refs)
  }

  // ---------------------------------------------------------------------------------------
  // Everything below computes the promoted state as trees in the object store. The checkout
  // is not touched until the final trees are known, so a failure anywhere before the write
  // step leaves the developer's files exactly as they were.
  // ---------------------------------------------------------------------------------------
  // While HEAD is frozen, W0/I0 already hold the developer's dirty state from the freeze, so their
  // edits are deltas from W0/I0; once HEAD moved, committed movement is in the branch and its tree
  // is the base. Setting the edits aside makes the public side equal its base, so the merges below
  // carry nothing of the developer's; the safety refs above still hold what was set aside.
  const frozen = currentHead === input.frozenHead
  const publicBase = frozen ? baseWorkingTree : currentHeadTree
  const publicIndexBase = frozen ? baseIndexTree : currentHeadTree
  const choice = input.publicChoice
  const chosen = new Set(choice?.paths ?? [])
  let publicWorktreeSide = publicWorkingTree
  let publicIndexSide = publicIndexTree
  if (choice?.action === "agent") {
    const baseAt = yield* treeEntries(
      git,
      root,
      [...chosen].flatMap((path) => [publicBase, publicIndexBase].map((tree) => ({ tree, path }))),
    )
    const setAside = (base: string) => new Map([...chosen].map((path) => [path, baseAt(base, path)]))
    publicWorktreeSide = yield* editTree(git, root, publicWorkingTree, setAside(publicBase))
    publicIndexSide = yield* editTree(git, root, publicIndexTree, setAside(publicIndexBase))
  }

  // 1. The winner's real commits land on the branch they belong to.
  let resultingHead = currentHead
  // Trees the residual merge starts from: the last winner commit that reached the branch, or
  // the battle baseline for a winner that never committed.
  let residualBase = baseWorkingTree
  let residualIndexBase = baseIndexTree
  let residualOurs: string | undefined
  if (input.checkoutAction) {
    // The review decided this branch. `yours` is the checkout's own tip, or the target branch's
    // when the checkout switches; the winner's leftover edits are measured from its own tip.
    const { action, start, agent } = input.checkoutAction
    const yours = targetBranchRef ? existingTargetTip : currentHead
    residualBase = agent
    residualIndexBase = agent
    if (action === "agent") {
      resultingHead = agent
    } else if (!yours) {
      return yield* Effect.fail(new OperationError("promote_checkout_branch", "The checkout branch no longer exists"))
    } else if (action === "yours") {
      resultingHead = yours
    } else if (action === "combine") {
      // The branch keeps the developer's tip and the agent's changes, committed ones included,
      // land as edits in the files, with markers where the two clash.
      resultingHead = yours
      residualBase = start ?? (yield* read(git, root, "read_checkout_merge_base", ["merge-base", yours, agent]))
      residualIndexBase = residualBase
    } else {
      const onto = action === "agent_on_yours" ? yours : agent
      const tip = action === "agent_on_yours" ? agent : yours
      const base = start ?? (yield* read(git, root, "read_checkout_merge_base", ["merge-base", onto, tip]))
      const chain = (yield* read(git, root, "read_checkout_replay_chain", ["rev-list", "--first-parent", "--reverse", `${base}..${tip}`]))
        .split(/\r?\n/)
        .filter(Boolean)
      const replayed = yield* replayCommits(git, root, onto, chain, true)
      if (replayed.conflict) {
        return yield* Effect.fail(
          new OperationError("promote_checkout_branch", "The checkout branch no longer combines cleanly", replayed.conflict),
        )
      }
      resultingHead = replayed.head
    }
  } else if (targetBranchRef && existingTargetTip) {
    // Switching to an existing branch nobody decided on keeps it where it is; only the files move.
    resultingHead = existingTargetTip
  } else if (frozen) {
    // A winner that made no commits on a frozen branch is measured from W0/I0, and so is the branch.
    residualOurs = baseWorkingTree
  }
  const headTree =
    resultingHead === currentHead
      ? currentHeadTree
      : yield* read(git, root, "read_resulting_head_tree", ["rev-parse", `${resultingHead}^{tree}`])
  // Every id here was read as a tree or written as one; only a commit (the review's residual
  // base) still needs resolving.
  const trees = new Set([
    baseWorkingTree,
    baseIndexTree,
    resultTree,
    finalIndexTree,
    publicIndexTree,
    publicWorkingTree,
    publicWorktreeSide,
    publicIndexSide,
    currentHeadTree,
    headTree,
  ])

  // 2. The winner's uncommitted residual (and any commit the replay could not land) merges
  //    onto the new head. Conflicts here are the winner against the moved branch.
  const style = input.baseMarkers ? "zdiff3" : undefined
  const winnerWorktree = yield* mergeTrees(git, root, residualBase, residualOurs ?? headTree, resultTree, trees, style)
  const winnerIndex = yield* mergeTrees(
    git,
    root,
    residualIndexBase,
    residualOurs !== undefined ? baseIndexTree : headTree,
    finalIndexTree,
    trees,
    style,
  )
  trees.add(winnerWorktree.tree)
  trees.add(winnerIndex.tree)

  // 3. The developer's uncommitted work merges on top.
  const mergedWorktree = yield* mergeTrees(git, root, publicBase, publicWorktreeSide, winnerWorktree.tree, trees)
  const mergedIndex = yield* mergeTrees(git, root, publicIndexBase, publicIndexSide, winnerIndex.tree, trees)

  // A file the winner already conflicted on cannot take the developer's edit on top of its
  // markers. Merge it once more with the developer's own copy as the "ours" side instead, so
  // it ends with one set of markers that includes their edit.
  // The edits to the merged trees are collected first and written in one pass per tree; a later
  // edit to a path replaces an earlier one, as it would when written one by one.
  const worktreeEdits = new Map<string, string | undefined>()
  const indexEdits = new Map<string, string | undefined>()
  const remergeAt = yield* treeEntries(
    git,
    root,
    winnerWorktree.conflicts.flatMap((path) =>
      [publicWorktreeSide, publicBase, residualBase, resultTree].map((tree) => ({ tree, path })),
    ),
  )
  const remerges = winnerWorktree.conflicts.filter(
    (path) => remergeAt(publicWorktreeSide, path) !== remergeAt(publicBase, path),
  )
  const remerged = yield* mergeBlobs(
    git,
    root,
    remerges.map((path) => ({
      base: remergeAt(residualBase, path),
      ours: remergeAt(publicWorktreeSide, path),
      theirs: remergeAt(resultTree, path),
    })),
  )
  for (const [index, path] of remerges.entries()) worktreeEdits.set(path, remerged[index])
  const conflicts = [
    ...new Set([...winnerWorktree.conflicts, ...mergedWorktree.conflicts, ...winnerIndex.conflicts, ...mergedIndex.conflicts]),
  ].filter((path) => !chosen.has(path))

  // Conflicted index entries go back to HEAD; their markers live in the working tree. The one
  // exception is a staged copy the developer had not written to the working tree as well: that
  // copy exists nowhere else, so it stays in the index with its own markers against the winner.
  const conflictAt = yield* treeEntries(
    git,
    root,
    conflicts.flatMap((path) =>
      [publicIndexSide, publicIndexBase, publicWorktreeSide, headTree, residualIndexBase, finalIndexTree, winnerIndex.tree].map(
        (tree) => ({ tree, path }),
      ),
    ),
  )
  const stagedCopiesKept = new Set(
    conflicts.filter((path) => {
      const staged = conflictAt(publicIndexSide, path)
      return (
        staged !== undefined && staged !== conflictAt(publicIndexBase, path) && staged !== conflictAt(publicWorktreeSide, path)
      )
    }),
  )
  const kept = [...stagedCopiesKept]
  const keptMerged = yield* mergeBlobs(
    git,
    root,
    kept.map((path) => {
      const winnerConflicted = winnerIndex.conflicts.includes(path)
      return {
        base: conflictAt(winnerConflicted ? residualIndexBase : publicIndexBase, path),
        ours: conflictAt(publicIndexSide, path),
        theirs: conflictAt(winnerConflicted ? finalIndexTree : winnerIndex.tree, path),
      }
    }),
  )
  for (const path of conflicts) indexEdits.set(path, conflictAt(headTree, path))
  for (const [index, path] of kept.entries()) indexEdits.set(path, keptMerged[index])

  // The files the developer answered for. `agent`: their edits are already out of the public
  // side, so what is left to settle is the winner against their commits, and the winner's copy
  // wins. `yours`: the file stays as it is on disk; its index entry follows the new HEAD unless
  // the developer had staged something of their own.
  const chosenAt = yield* treeEntries(
    git,
    root,
    [...chosen].flatMap((path) =>
      [resultTree, headTree, publicWorkingTree, publicIndexTree, currentHeadTree].map((tree) => ({ tree, path })),
    ),
  )
  for (const path of chosen) {
    if (choice?.action === "agent") {
      worktreeEdits.set(path, chosenAt(resultTree, path))
      if (winnerIndex.conflicts.includes(path)) indexEdits.set(path, chosenAt(headTree, path))
      continue
    }
    worktreeEdits.set(path, chosenAt(publicWorkingTree, path))
    const staged = chosenAt(publicIndexTree, path)
    const unstaged = staged === chosenAt(currentHeadTree, path)
    indexEdits.set(path, unstaged ? chosenAt(headTree, path) : staged)
  }
  const planned = yield* editTree(git, root, mergedWorktree.tree, worktreeEdits)
  // What stands on disk where the result adds a path, and is in no snapshot, stays as it is. Out of the
  // tree that is recorded and written, it is neither replaced now nor removed by a restore. The index
  // still follows the winner, so a file it tracks there shows as modified where the two differ.
  const occupied = yield* occupiedPaths(git, root, publicWorkingTree, planned)
  const worktreeTree = yield* editTree(git, root, planned, new Map(occupied.kept.map((path) => [path, undefined])))
  // Git reads a file outside a sparse checkout's folders, marked as left off the disk, as unchanged. A
  // deletion the winner left unstaged would be lost behind that mark, so it is staged. What the developer
  // had staged at such a path stays, the index may be the only place that holds it.
  const deleted = new Set(yield* changedPaths(git, root, publicWorkingTree, worktreeTree, "D"))
  if (deleted.size > 0 && (yield* isSparseCheckout(git, root))) {
    const flags = yield* run(git, root, "read_index_flags", ["ls-files", "-v", "-z"])
    const staged = new Set(yield* changedPaths(git, root, currentHeadTree, publicIndexSide))
    for (const entry of flags.text().split("\0")) {
      const path = entry.slice(2)
      if (entry.startsWith("S ") && deleted.has(path) && !staged.has(path)) indexEdits.set(path, undefined)
    }
  }
  const indexTree = yield* editTree(git, root, mergedIndex.tree, indexEdits)

  // Safety net: every developer edit must be reachable in the state about to be written. A
  // case this design does not handle yet stops here, with the checkout untouched, instead of
  // silently dropping work. The safety refs made above snapshot a state that still exists on
  // disk, so they go too; a retry after the developer commits or stashes starts clean.
  // Edits set aside are not "at risk" -- the safety refs are the answer to them. The check runs
  // against the substituted side, where it still catches a winner delta this design cannot place.
  const publicConflicts = [...new Set([...mergedWorktree.conflicts, ...mergedIndex.conflicts])].filter((path) => !chosen.has(path))
  const atRisk = yield* unrecoverablePublicEdits(git, root, {
    publicBase,
    publicWorkingTree: publicWorktreeSide,
    publicIndexBase,
    publicIndexTree: publicIndexSide,
    winnerWorktree: winnerWorktree.tree,
    winnerIndex: winnerIndex.tree,
    worktreeTree,
    indexTree,
    conflicts,
    stagedCopiesKept,
  })
  if (input.dryRun) {
    return {
      resultingHead,
      conflicts,
      publicConflicts,
      atRisk: atRisk.map((item) => item.path),
      safetyRef: input.safetyRef,
    } satisfies PromoteWinnerStateResult
  }
  // Nothing can be written beside what is in the way, and leaving the result's paths out there would apply
  // half of a change, a folder's tracked files gone and nothing in their place.
  const refused =
    atRisk.length > 0
      ? new PublicEditsAtRiskError(
          atRisk.map((item) => item.path),
          publicEditsAtRiskMessage(atRisk),
        )
      : occupied.blocked.length > 0
        ? new OperationError(
            "write_over_ignored_files",
            `Agent Duel did not apply the winner. Your workspace has ignored files in the way of its files: ` +
              `${occupied.blocked.join(", ")}. Move them out, then retry. The workspace was not changed.`,
            occupied.blocked,
          )
        : undefined
  if (refused) {
    for (const ref of [
      input.safetyRef,
      indexSafetyRef,
      targetTipRef(input.safetyRef),
      targetExistingRef(input.safetyRef),
      targetWrittenRef(input.safetyRef),
      appliedRef(input.safetyRef),
      appliedIndexRef(input.safetyRef),
    ]) {
      yield* run(git, root, "drop_unused_safety_ref", ["update-ref", "-d", ref])
    }
    return yield* Effect.fail(refused)
  }

  // The names wait in the record for `finishWinnerPromotion`: until then this can be undone, and the undo
  // finds each file by the name it had. A file gets its new name only when the developer's own is still the one
  // the battle started from, and a folder when such a file, or one the winner added, is in it.
  // With no list at all, no name on the disk is changed. An empty list still lets the finish correct the
  // names Git already has right.
  const renames = yield* Effect.gen(function* () {
    // Keeping their branch without the winner's commits keeps its names too.
    const { action, agent } = input.checkoutAction ?? {}
    if (action === "yours" && agent && !(yield* isAncestor(git, root, agent, resultingHead))) return undefined
    const noted = yield* readCaseRenames(git, root, input.resultCommit)
    if (!noted) return []
    const changed = new Set<string>()
    for (const theirs of existingTargetTip ? [publicWorkingTree, existingTargetTip] : [publicWorkingTree]) {
      const args = ["diff-tree", "-r", "-z", "--no-renames", "--name-only", baseWorkingTree, theirs]
      for (const path of (yield* run(git, root, "read_changed_files", args)).text().split("\0")) changed.add(path)
    }
    // Only names the result has, since a side can write the note itself.
    const result = yield* treeFiles(git, root, resultTree)
    const files = new Set(result.filter((path) => (chosen.has(path) ? choice?.action === "agent" : !changed.has(path))))
    const folders = trackedLayout(files, []).names
    return noted.filter(([path]) => (path.endsWith("/") ? folders.has(path.slice(0, -1)) : files.has(path)))
  }).pipe(
    // Without the names the vote ends with the old ones. That is no reason to refuse it.
    Effect.catch((cause) =>
      Effect.logWarning("Arena could not check the winner's names", { cause }).pipe(Effect.as(undefined)),
    ),
  )
  const unwritten =
    occupied.kept.length > 0
      ? yield* snapshotCommit(git, root, planned, resultingHead, "Agent Duel planned state")
      : undefined
  yield* recordApplied(
    git,
    root,
    input.safetyRef,
    yield* snapshotCommit(git, root, worktreeTree, resultingHead, "Agent Duel applied state", {
      second: unwritten,
      renames,
    }),
    yield* snapshotCommit(git, root, indexTree, resultingHead, "Agent Duel applied index"),
  )

  // 4. Write the result. This is the only step that changes the checkout. A worktree the target
  // branch is taken from is detached at its own commit, which leaves its index and files alone.
  for (const path of targetWorktrees) {
    const head = yield* read(git, path, "read_taken_worktree_head", ["rev-parse", "--verify", "HEAD"])
    yield* run(git, path, "detach_taken_worktree", ["update-ref", "--no-deref", "HEAD", head, head])
  }
  if (targetBranchRef && existingTargetTip) {
    // Recorded before the move, and overwritten by a retry that writes another commit: recovery
    // accepts the branch at this commit, which a rewrite does not put above the saved tip.
    yield* run(git, root, "record_written_target_tip", ["update-ref", targetWrittenRef(input.safetyRef), resultingHead])
    yield* run(git, root, "move_existing_branch", ["update-ref", targetBranchRef, resultingHead, existingTargetTip])
    yield* run(git, root, "switch_to_existing_branch", ["symbolic-ref", "HEAD", targetBranchRef])
  } else if (targetBranchRef) {
    // The marker distinguishes a branch Arena created from one that predated a recovery.
    // Keep it with the safety refs until the service durably records the promotion.
    yield* preserveRef(git, root, promotionBranchMarkerRef(input.safetyRef), currentHead)
    yield* run(git, root, "create_winner_branch", ["branch", input.targetBranch!, resultingHead])
    yield* run(git, root, "switch_to_winner_branch", ["symbolic-ref", "HEAD", targetBranchRef])
  } else if (resultingHead !== currentHead) {
    const headRef = branch ? `refs/heads/${branch}` : "HEAD"
    yield* run(git, root, "advance_public_head", ["update-ref", headRef, resultingHead, currentHead])
  }
  // A one-tree merge keeps the flags of unchanged entries. Replacing the whole index would
  // expose unrelated local edits on Retry and make verification fail after the writes.
  yield* run(git, root, "write_promoted_index", ["read-tree", "-i", "-m", indexTree])
  const written = yield* writeTreeToWorktree(git, root, publicWorkingTree, worktreeTree)
  yield* git.run(["update-index", "-q", "--refresh"], { cwd: root })

  const verifiedHead = yield* read(git, root, "verify_winner_promotion_head", ["rev-parse", "HEAD"])
  const holds = yield* holdsApplied(git, root, publicWorkingTree, worktreeTree, written)
  if (verifiedHead !== resultingHead || !holds) {
    return yield* Effect.fail(new OperationError("verify_winner_promotion", "Promoted winner state could not be verified"))
  }
  if (!input.retainSafetyRef) {
    yield* deleteRefs(git, root, "delete_winner_safety_refs", [
      input.safetyRef,
      indexSafetyRef,
      targetTipRef(input.safetyRef),
      targetExistingRef(input.safetyRef),
      targetWrittenRef(input.safetyRef),
      appliedRef(input.safetyRef),
      appliedIndexRef(input.safetyRef),
    ])
  }
  return { resultingHead, conflicts, publicConflicts, atRisk: [], safetyRef: input.safetyRef } satisfies PromoteWinnerStateResult
})

const arenaCommitterEnv = {
  GIT_COMMITTER_NAME: "OpenCode Arena",
  GIT_COMMITTER_EMAIL: "arena@localhost",
  GIT_COMMITTER_DATE: wrapperDate,
}

/**
 * Replaying the winner's commits makes the developer their committer. With no Git identity and an
 * empty full name in passwd, common on Linux, Git refuses ("Committer identity unknown"), so the
 * replay falls back to the identity Add Project uses for its first commit. Empty when Git has one.
 */
const replayCommitterEnv = Effect.fn("ArenaGit.replayCommitterEnv")(function* (git: Git.Interface, root: string) {
  const committer = yield* git.run(["var", "GIT_COMMITTER_IDENT"], { cwd: root })
  const env: Record<string, string> =
    committer.exitCode === 0 ? {} : { GIT_COMMITTER_NAME: "Agent Duel", GIT_COMMITTER_EMAIL: "agent-duel@localhost" }
  return env
})

/**
 * Wrap a tree in a commit so merge-tree and friends can name it. Wrapping both sides of a merge
 * as children of its base makes that base their only merge base, which is how the merge picks
 * its base without `merge-tree --merge-base` (see MIN_BATTLE_GIT).
 */
const treeCommit = Effect.fn("ArenaGit.treeCommit")(function* (
  git: Git.Interface,
  root: string,
  tree: string,
  parent?: string,
  date = wrapperDate,
) {
  const parentArgs = parent ? ["-p", parent] : []
  return yield* read(
    git,
    root,
    "wrap_tree_commit",
    ["commit-tree", tree, ...parentArgs, "-m", "Agent Duel merge input"],
    {
      env: {
        GIT_AUTHOR_NAME: "OpenCode Arena",
        GIT_AUTHOR_EMAIL: "arena@localhost",
        GIT_AUTHOR_DATE: date,
        ...arenaCommitterEnv,
        GIT_COMMITTER_DATE: date,
      },
    },
  )
})

/**
 * Three-way merge of trees in the object store with git's own merge engine. Conflicted files
 * come back with markers inside the tree, and their paths in `conflicts`. Nothing on disk moves.
 *
 * `trees` holds ids the caller already knows are trees, which are their own tree. The rest are
 * resolved in one `rev-parse`: a promotion runs four merges and is planned more than once per
 * vote, and each process start costs tens of milliseconds on Windows.
 */
const mergeTrees = Effect.fn("ArenaGit.mergeTrees")(function* (
  git: Git.Interface,
  root: string,
  base: string,
  ours: string,
  theirs: string,
  trees?: ReadonlySet<string>,
  /** Overrides the checkout's merge.conflictStyle for this merge. */
  style?: "zdiff3",
) {
  const inputs = [base, ours, theirs]
  const unresolved = [...new Set(inputs.filter((ref) => !trees?.has(ref)))]
  const resolved = new Map(inputs.filter((ref) => trees?.has(ref)).map((ref) => [ref, ref]))
  if (unresolved.length > 0) {
    const lines = (yield* read(git, root, "resolve_merge_input", [
      "rev-parse",
      ...unresolved.map((ref) => `${ref}^{tree}`),
    ])).split(/\r?\n/)
    if (lines.length !== unresolved.length) {
      return yield* Effect.fail(new OperationError("resolve_merge_input", "git rev-parse returned the wrong number of trees"))
    }
    unresolved.forEach((ref, index) => resolved.set(ref, lines[index]!))
  }
  const [baseTree, oursTree, theirsTree] = inputs.map((ref) => resolved.get(ref)!)
  if (oursTree === baseTree) return { tree: theirsTree, conflicts: [] as string[] }
  if (theirsTree === baseTree || theirsTree === oursTree) return { tree: oursTree, conflicts: [] as string[] }
  const baseCommit = yield* treeCommit(git, root, baseTree)
  const [oursCommit, theirsCommit] = [
    yield* treeCommit(git, root, oursTree, baseCommit),
    yield* treeCommit(git, root, theirsTree, baseCommit),
  ]
  const config = style ? ["-c", `merge.conflictStyle=${style}`] : []
  const merged = yield* git.run(
    [...config, "merge-tree", "--write-tree", "-z", "--name-only", oursCommit, theirsCommit],
    { cwd: root, maxOutputBytes: 16 * 1024 * 1024 },
  )
  if (merged.exitCode !== 0 && merged.exitCode !== 1) {
    const detail = merged.stderr.toString("utf8").trim() || "git merge-tree failed"
    return yield* Effect.fail(new OperationError("merge_trees", detail))
  }
  const fields = merged.stdout.toString("utf8").split("\0")
  const tree = fields[0]?.trim()
  if (!tree) return yield* Effect.fail(new OperationError("merge_trees", "git merge-tree returned no tree"))
  const conflicts: string[] = []
  if (merged.exitCode === 1) {
    for (const field of fields.slice(1)) {
      if (field === "") break
      if (!conflicts.includes(field)) conflicts.push(field)
    }
  }
  // merge-tree labels the markers with the wrapper commits it was given, and the diff3 base (when
  // the checkout's merge.conflictStyle asks for one) with an abbreviation of the base wrapper. Name
  // the sides instead.
  const isBaseLabel = (line: string) => {
    const label = line.startsWith("||||||| ") ? line.slice("||||||| ".length) : ""
    return label.length >= 4 && baseCommit.startsWith(label)
  }
  const relabel = (line: string) => {
    if (line === `<<<<<<< ${oursCommit}`) return "<<<<<<< ours"
    if (line === `>>>>>>> ${theirsCommit}`) return ">>>>>>> theirs"
    if (isBaseLabel(line)) return "||||||| base"
    return line
  }
  const entryAt = yield* treeEntries(git, root, conflicts.map((path) => ({ tree, path })))
  const present = conflicts.flatMap((path) => {
    const blob = entryAt(tree, path)
    return blob ? [{ path, blob }] : []
  })
  const contents = yield* readBlobs(git, root, present.map((item) => item.blob))
  const relabelled = present.flatMap(({ path, blob }) => {
    const content = contents.get(blob)!.toString("utf8")
    const next = content.split("\n").map(relabel).join("\n")
    return next === content ? [] : [{ path, content: next }]
  })
  const encoder = new TextEncoder()
  const written = yield* writeBlobs(git, root, relabelled.map((item) => encoder.encode(item.content)))
  const labelled = yield* editTree(git, root, tree, new Map(relabelled.map((item, index) => [item.path, written[index]])))
  return { tree: labelled, conflicts }
})

/** Replay commits one by one onto `onto` without a working tree; stop at the first conflict. */
const replayCommits = Effect.fn("ArenaGit.replayCommits")(function* (
  git: Git.Interface,
  root: string,
  onto: string,
  commits: readonly string[],
  firstParentOnly: boolean,
) {
  let head = onto
  let lastOriginal: string | undefined
  const committerEnv = yield* replayCommitterEnv(git, root)
  for (const commit of commits) {
    const parents = (yield* read(git, root, "read_replay_parents", ["rev-list", "--parents", "-n", "1", commit]))
      .split(/\s+/)
      .slice(1)
    const parent = parents[0]
    if (!parent) return yield* Effect.fail(new OperationError("replay_winner_commit", "A winner commit has no parent"))
    if (!firstParentOnly && parents.length > 1) {
      return yield* Effect.fail(new OperationError("replay_winner_commit", "A winner merge commit cannot be replayed"))
    }
    const merged = yield* mergeTrees(git, root, parent, head, commit)
    if (merged.conflicts.length > 0) return { head, lastOriginal, conflict: merged.conflicts }
    if (merged.tree === (yield* read(git, root, "read_replay_head_tree", ["rev-parse", `${head}^{tree}`]))) {
      // The commit adds nothing on top of the moved branch; keep it as an empty commit.
    }
    const [name, email, date, ...message] = (yield* read(git, root, "read_replay_author", [
      "log",
      "-1",
      "--format=%an%x00%ae%x00%aI%x00%B",
      commit,
    ])).split("\0")
    head = yield* read(git, root, "replay_winner_commit", ["commit-tree", merged.tree, "-p", head, "-m", message.join("\0")], {
      env: {
        GIT_AUTHOR_NAME: name ?? "OpenCode Arena",
        GIT_AUTHOR_EMAIL: email ?? "arena@localhost",
        GIT_AUTHOR_DATE: date ?? wrapperDate,
        ...committerEnv,
      },
    })
    lastOriginal = commit
  }
  return { head, lastOriginal, conflict: undefined }
})

/** The blob OID at `path` in `tree`, or undefined when the path is absent. */
type PublicEditLayer = "working" | "staged"
export type PublicEditAtRisk = { readonly path: string; readonly layers: readonly PublicEditLayer[] }

export function publicEditsAtRiskMessage(items: readonly PublicEditAtRisk[]): string {
  const describe = (item: PublicEditAtRisk) => {
    const copies = item.layers.includes("working") && item.layers.includes("staged")
      ? "staged and working copies"
      : item.layers.includes("staged")
        ? "staged copy"
        : "working copy"
    return `${item.path} (${copies})`
  }
  const count = items.length === 1 ? "one file" : `${items.length} files`
  return (
    `Agent Duel did not apply the winner. Your uncommitted work in ${count} would not survive the merge: ` +
    `${items.map(describe).join(", ")}. Commit or stash that work, then retry. The workspace was not changed.`
  )
}

const isSparseCheckout = Effect.fn("ArenaGit.isSparseCheckout")(function* (git: Git.Interface, root: string) {
  const value = yield* git.run(["config", "--type=bool", "--get", "core.sparseCheckout"], { cwd: root })
  return output(value) === "true"
})

/** Paths that differ between two trees, renames reported as delete plus add. `D` asks for the deleted ones only. */
const changedPaths = Effect.fn("ArenaGit.changedPaths")(function* (
  git: Git.Interface,
  root: string,
  from: string,
  to: string,
  only?: "D",
) {
  if (from === to) return [] as string[]
  const filter = only ? [`--diff-filter=${only}`] : []
  // Not trimmed, a name can start with a space.
  const listing = yield* run(git, root, "list_changed_paths", [
    "diff-tree", "-r", "-z", "--no-renames", "--name-only", ...filter, from, to, "--",
  ])
  return listing.text().split("\0").filter(Boolean)
})

/** Every blob OID reachable from a tree, at any path. */
const treeBlobs = Effect.fn("ArenaGit.treeBlobs")(function* (git: Git.Interface, root: string, tree: string) {
  const listing = yield* run(git, root, "list_tree_blobs", ["ls-tree", "-r", "-z", tree], { maxOutputBytes: 64 * 1024 * 1024 })
  const blobs = new Set<string>()
  for (const entry of listing.stdout.toString("utf8").split("\0")) {
    const [meta] = entry.split("\t")
    const [, type, oid] = (meta ?? "").split(" ")
    if (type === "blob" && oid) blobs.add(oid)
  }
  return blobs
})

/**
 * Developer edits that the promoted state would not carry. An edit survives when the written
 * tree holds the developer's blob at its path (or anywhere, after a rename), when the path is a
 * reported conflict whose markers carry the developer's side, or when the merge combined it
 * cleanly. A path whose result is exactly the winner's side while the developer's copy differs
 * has been dropped; a staged copy that neither the index (with markers) nor the worktree keeps
 * has been dropped too. A deletion is never lost content, so it is not reported.
 */
export const unrecoverablePublicEdits = Effect.fn("ArenaGit.unrecoverablePublicEdits")(function* (
  git: Git.Interface,
  root: string,
  input: {
    readonly publicBase: string
    readonly publicWorkingTree: string
    readonly publicIndexBase: string
    readonly publicIndexTree: string
    readonly winnerWorktree: string
    readonly winnerIndex: string
    readonly worktreeTree: string
    readonly indexTree: string
    readonly conflicts: readonly string[]
    /** Conflicted paths whose index entry was rebuilt with the developer's staged copy as its own side. */
    readonly stagedCopiesKept: ReadonlySet<string>
  },
) {
  const conflicted = new Set(input.conflicts)
  const surviving = yield* treeBlobs(git, root, input.worktreeTree)
  const worktreePaths = yield* changedPaths(git, root, input.publicBase, input.publicWorkingTree)
  const indexPaths = yield* changedPaths(git, root, input.publicIndexBase, input.publicIndexTree)
  const at = yield* treeEntries(git, root, [
    ...worktreePaths.flatMap((path) =>
      [input.publicWorkingTree, input.worktreeTree, input.winnerWorktree].map((tree) => ({ tree, path })),
    ),
    ...indexPaths.flatMap((path) =>
      [input.publicIndexTree, input.indexTree, input.publicWorkingTree, input.winnerIndex].map((tree) => ({ tree, path })),
    ),
  ])
  const flagged = new Map<string, Set<PublicEditLayer>>()
  const flag = (path: string, layer: PublicEditLayer) => {
    const layers = flagged.get(path) ?? new Set<PublicEditLayer>()
    layers.add(layer)
    flagged.set(path, layers)
  }
  for (const path of worktreePaths) {
    const developer = at(input.publicWorkingTree, path)
    if (developer === undefined) continue
    const written = at(input.worktreeTree, path)
    if (written === developer) continue
    if (conflicted.has(path) || surviving.has(developer)) continue
    const winner = at(input.winnerWorktree, path)
    if (written !== winner || winner === developer) continue
    flag(path, "working")
  }
  for (const path of indexPaths) {
    const developer = at(input.publicIndexTree, path)
    if (developer === undefined) continue
    const written = at(input.indexTree, path)
    if (written === developer || surviving.has(developer)) continue
    if (conflicted.has(path)) {
      if (!input.stagedCopiesKept.has(path) && at(input.publicWorkingTree, path) !== developer) flag(path, "staged")
      continue
    }
    const winner = at(input.winnerIndex, path)
    if (written !== winner || winner === developer) continue
    flag(path, "staged")
  }
  return [...flagged].map(([path, layers]) => ({ path, layers: [...layers] })) satisfies PublicEditAtRisk[]
})

interface TreePath {
  readonly tree: string
  readonly path: string
}

/** The OID at `path` in `tree`, undefined where the path is absent. */
type TreeEntryLookup = (tree: string, path: string) => string | undefined

/**
 * Looks up every `tree:path` in one `cat-file --batch-check`. A `rev-parse` per lookup started
 * thousands of git processes for a promotion over a few hundred conflicted files: minutes of
 * process startup on Windows.
 */
const treeEntries = Effect.fn("ArenaGit.treeEntries")(function* (
  git: Git.Interface,
  root: string,
  lookups: readonly TreePath[],
) {
  const entries = new Map<string, string | undefined>()
  const names = [...new Set(lookups.map(({ tree, path }) => `${tree}:${path}`))]
  // The batch reads one name per line and drops a trailing CR, so such a path is asked alone.
  const alone = names.filter((name) => name.includes("\n") || name.includes("\r"))
  const batched = names.filter((name) => !alone.includes(name))
  for (const name of alone) {
    const result = yield* git.run(["rev-parse", "--verify", "--quiet", name], { cwd: root })
    entries.set(name, result.exitCode === 0 ? output(result) : undefined)
  }
  if (batched.length > 0) {
    const listing = yield* read(git, root, "read_tree_entries", ["cat-file", "--batch-check=%(objectname)"], {
      stdin: Stream.make(new TextEncoder().encode(`${batched.join("\n")}\n`)),
      maxOutputBytes: 64 * 1024 * 1024,
    })
    const lines = listing.split("\n")
    if (lines.length !== batched.length) {
      return yield* Effect.fail(
        new OperationError("read_tree_entries", `Git answered ${lines.length} of ${batched.length} tree lookups`),
      )
    }
    for (const [index, name] of batched.entries()) {
      const line = lines[index]!
      if (line === `${name} missing`) entries.set(name, undefined)
      else if (/^[0-9a-f]+$/.test(line)) entries.set(name, line)
      else return yield* Effect.fail(new OperationError("read_tree_entries", `Git could not look up ${name}: ${line}`))
    }
  }
  return ((tree, path) => {
    const name = `${tree}:${path}`
    if (!entries.has(name)) throw new Error(`Tree entry ${name} was not looked up`)
    return entries.get(name)
  }) satisfies TreeEntryLookup
})

/** Blob contents by OID, from batched `cat-file --batch` reads. */
const readBlobs = Effect.fn("ArenaGit.readBlobs")(function* (git: Git.Interface, root: string, oids: readonly string[]) {
  const unique = [...new Set(oids)]
  const sizes = yield* readBlobSizes(git, root, unique)
  const pending = unique.map((oid) => ({ oid }))
  const blobs = new Map<string, Buffer>()
  for (let start = 0; start < pending.length; ) {
    const batch = nextBlobBatch(pending, start, sizes)
    for (const [oid, blob] of yield* readBlobBatch(git, root, batch, sizes)) blobs.set(oid, blob)
    start += batch.length
  }
  return blobs
})

/** The largest file a worktree write accepts, as when each blob was read by its own call. */
const MAX_WORKTREE_BLOB_BYTES = 200 * 1024 * 1024
/** How many blob bytes one `cat-file --batch` call may buffer. A larger blob is read alone. */
const WORKTREE_BLOB_BATCH_BYTES = 64 * 1024 * 1024

/**
 * Sizes of the blobs a worktree write needs, from one `cat-file --batch-check`. Each blob used to be
 * read by a `cat-file` process of its own, and starting one costs ~10 ms: a 3,000-file winner spent
 * half a minute in process startup before the vote finished.
 */
const readBlobSizes = Effect.fn("ArenaGit.readBlobSizes")(function* (
  git: Git.Interface,
  root: string,
  oids: readonly string[],
) {
  const sizes = new Map<string, number>()
  const unique = [...new Set(oids)]
  if (unique.length === 0) return sizes
  const listing = yield* read(git, root, "read_worktree_blob_sizes", ["cat-file", "--batch-check"], {
    stdin: Stream.make(new TextEncoder().encode(`${unique.join("\n")}\n`)),
    maxOutputBytes: 64 * 1024 * 1024,
  })
  for (const line of listing.split("\n")) {
    const [oid, type, size] = line.split(" ")
    const bytes = Number(size)
    if (!oid || type !== "blob" || !Number.isSafeInteger(bytes)) {
      return yield* Effect.fail(new OperationError("read_worktree_blob", `Git could not read blob ${oid || line}`))
    }
    if (bytes > MAX_WORKTREE_BLOB_BYTES) {
      return yield* Effect.fail(new OperationError("read_worktree_blob", `Blob ${oid} is larger than 200 MB`))
    }
    sizes.set(oid, bytes)
  }
  const missing = unique.find((oid) => !sizes.has(oid))
  if (missing) return yield* Effect.fail(new OperationError("read_worktree_blob", `Git could not read blob ${missing}`))
  return sizes
})

/** The blobs of the changes from `start` on that fit in one batch; always at least the first. */
function nextBlobBatch(changes: readonly { oid?: string }[], start: number, sizes: ReadonlyMap<string, number>) {
  const batch = new Set<string>()
  let bytes = 0
  for (const change of changes.slice(start)) {
    if (!change.oid || batch.has(change.oid)) continue
    const size = sizes.get(change.oid) ?? 0
    if (batch.size > 0 && bytes + size > WORKTREE_BLOB_BATCH_BYTES) break
    batch.add(change.oid)
    bytes += size
  }
  return [...batch]
}

const readBlobBatch = Effect.fn("ArenaGit.readBlobBatch")(function* (
  git: Git.Interface,
  root: string,
  oids: readonly string[],
  sizes: ReadonlyMap<string, number>,
) {
  // Each answer is `<oid> blob <size>\n<content>\n`.
  const expected = oids.reduce((total, oid) => total + oid.length + 32 + (sizes.get(oid) ?? 0), 0)
  const result = yield* run(git, root, "read_worktree_blob", ["cat-file", "--batch"], {
    stdin: Stream.make(new TextEncoder().encode(`${oids.join("\n")}\n`)),
    maxOutputBytes: expected,
  })
  const output = result.stdout
  const blobs = new Map<string, Buffer>()
  let offset = 0
  for (const oid of oids) {
    const newline = output.indexOf(0x0a, offset)
    const [name, type, size] = newline < 0 ? [] : output.toString("utf8", offset, newline).split(" ")
    const end = newline + 1 + Number(size)
    if (result.truncated || name !== oid || type !== "blob" || Number(size) !== sizes.get(oid) || end > output.length) {
      return yield* Effect.fail(new OperationError("read_worktree_blob", `Git could not read blob ${oid}`))
    }
    blobs.set(oid, output.subarray(newline + 1, end))
    offset = end + 1
  }
  return blobs
})

/** Writes each content as a blob with one `hash-object`; the OIDs come back in the same order. */
const writeBlobs = Effect.fn("ArenaGit.writeBlobs")(function* (
  git: Git.Interface,
  root: string,
  contents: readonly Uint8Array[],
) {
  if (contents.length === 0) return [] as string[]
  const scratch = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "opencode-arena-blobs-")))
  return yield* Effect.gen(function* () {
    const files = contents.map((_, index) => join(scratch, String(index)))
    yield* Effect.promise(() => Promise.all(files.map((file, index) => writeFile(file, contents[index]!))))
    // The bytes are already what the tree holds; the scratch paths must not pick up any filter.
    const listing = yield* read(git, root, "write_blobs", ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
      stdin: Stream.make(new TextEncoder().encode(`${files.join("\n")}\n`)),
    })
    const oids = listing.split("\n")
    if (oids.length !== contents.length) {
      return yield* Effect.fail(new OperationError("write_blobs", `Git wrote ${oids.length} of ${contents.length} blobs`))
    }
    return oids
  }).pipe(Effect.ensuring(Effect.promise(() => rm(scratch, { recursive: true, force: true }).catch(() => undefined))))
})

interface BlobMerge {
  readonly base: string | undefined
  readonly ours: string | undefined
  readonly theirs: string | undefined
}

/**
 * Three-way merges of blobs; returns the merged blob OIDs in order. `git merge-file` takes one
 * file, so each merge is a process of its own; the blobs are read and written in batches.
 */
const mergeBlobs = Effect.fn("ArenaGit.mergeBlobs")(function* (
  git: Git.Interface,
  root: string,
  merges: readonly BlobMerge[],
) {
  if (merges.length === 0) return [] as string[]
  const blobs = yield* readBlobs(
    git,
    root,
    merges.flatMap((merge) => [merge.base, merge.ours, merge.theirs].filter((oid) => oid !== undefined)),
  )
  const content = (oid: string | undefined) => (oid ? blobs.get(oid)! : Buffer.alloc(0))
  const scratch = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "opencode-arena-merge-")))
  const merged = yield* Effect.gen(function* () {
    const files = { ours: join(scratch, "ours"), base: join(scratch, "base"), theirs: join(scratch, "theirs") }
    const results: Buffer[] = []
    for (const merge of merges) {
      yield* Effect.promise(() =>
        Promise.all([
          writeFile(files.ours, content(merge.ours)),
          writeFile(files.base, content(merge.base)),
          writeFile(files.theirs, content(merge.theirs)),
        ]),
      )
      const result = yield* git.run(
        ["merge-file", "-p", "-L", "ours", "-L", "base", "-L", "theirs", files.ours, files.base, files.theirs],
        { cwd: root, maxOutputBytes: 100 * 1024 * 1024 },
      )
      // merge-file exits with the conflict count, capped at 127; anything else is an error.
      if (result.exitCode < 0 || result.exitCode > 127) {
        const detail = result.stderr.toString("utf8").trim() || "git merge-file failed"
        return yield* Effect.fail(new OperationError("merge_blobs", detail))
      }
      results.push(result.stdout)
    }
    return results
  }).pipe(Effect.ensuring(Effect.promise(() => rm(scratch, { recursive: true, force: true }).catch(() => undefined))))
  return yield* writeBlobs(git, root, merged)
})

/**
 * Sets several paths of a tree in one scratch index, so the tree is read and written once however
 * many paths change. A path keeps its mode, a new path is 100644, and undefined removes the path.
 */
const editTree = Effect.fn("ArenaGit.editTree")(function* (
  git: Git.Interface,
  root: string,
  tree: string,
  edits: ReadonlyMap<string, string | undefined>,
) {
  if (edits.size === 0) return tree
  const index = join(tmpdir(), `opencode-arena-index-${randomUUID()}`)
  return yield* Effect.gen(function* () {
    const env = { GIT_INDEX_FILE: index }
    const encoder = new TextEncoder()
    yield* run(git, root, "load_tree_for_edit", ["read-tree", tree], { env })
    const listing = yield* run(git, root, "read_tree_entry_modes", ["ls-files", "--stage", "-z"], {
      env,
      maxOutputBytes: 64 * 1024 * 1024,
    })
    const modes = new Map<string, string>()
    for (const entry of listing.stdout.toString("utf8").split("\0")) {
      const tab = entry.indexOf("\t")
      const path = entry.slice(tab + 1)
      if (tab >= 0 && edits.has(path)) modes.set(path, entry.slice(0, 6))
    }
    const removed = [...edits].filter(([, blob]) => blob === undefined).map(([path]) => `${path}\0`)
    const replaced = [...edits].flatMap(([path, blob]) =>
      blob === undefined ? [] : [`${modes.get(path) ?? "100644"} ${blob} 0\t${path}\0`],
    )
    if (removed.length > 0) {
      yield* run(git, root, "remove_tree_entries", ["update-index", "-z", "--force-remove", "--stdin"], {
        env,
        stdin: Stream.make(encoder.encode(removed.join(""))),
      })
    }
    if (replaced.length > 0) {
      yield* run(git, root, "replace_tree_entries", ["update-index", "-z", "--index-info"], {
        env,
        stdin: Stream.make(encoder.encode(replaced.join(""))),
      })
    }
    return yield* read(git, root, "write_edited_tree", ["write-tree"], { env })
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        Promise.all([unlink(index).catch(() => undefined), unlink(`${index}.lock`).catch(() => undefined)]),
      ),
    ),
  )
})

/**
 * The paths `to` adds to the snapshot `from` where the checkout already holds something `from` does not,
 * an ignored file mostly. A contestant starts with a copy of the developer's ignored files, so a winner
 * that stops ignoring `.env` has it in its result, and the developer's own reads as a file the winner
 * adds. Writing such a path would replace what nothing can put back. `kept` has a file or link at the path
 * itself, and stays as it is when the path is left out of the write. `blocked` names what no path can be
 * left out for, a file or link where the result needs a folder, a folder holding more than the write
 * removes where it has a file, and what cannot be read. A submodule is never written, so a folder in its
 * place is kept too. What the write removes it may replace, also under another name the disk takes for the
 * same entry, as after a rename by capitals alone.
 */
const occupiedPaths = Effect.fn("ArenaGit.occupiedPaths")(function* (
  git: Git.Interface,
  root: string,
  from: string,
  to: string,
) {
  if (from === to) return { kept: [], blocked: [] }
  const listed = yield* run(git, root, "read_planned_delta", ["diff-tree", "-r", "-z", "--no-renames", from, to])
  const fields = listed.text().split("\0")
  const added: string[] = []
  const gone = new Set<string>()
  const submodules = new Set<string>()
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , , status] = fields[i]!.split(" ")
    const path = fields[i + 1]!
    if (status === "D") gone.add(path)
    else if (status === "A") added.push(path)
    if (mode === "160000") submodules.add(path)
  }
  const twins = Map.groupBy(gone, entryKey)
  const removes = async (path: string) => {
    if (gone.has(path)) return true
    for (const twin of twins.get(entryKey(path)) ?? [])
      if (await sameEntry(join(root, path), join(root, twin))) return true
    return false
  }
  // Whether a directory stands at `path`, undefined where nothing does. Folders are shared by many paths.
  const seen = new Map<string, Promise<boolean | undefined>>()
  const look = async (path: string) => (await lstat(join(root, path)).catch(() => undefined))?.isDirectory()
  const directory = (path: string) => seen.get(path) ?? seen.set(path, look(path)).get(path)!
  const kept: string[] = []
  const blocked = new Set<string>()
  const check = async (path: string) => {
    for (let end = path.indexOf("/"); ; end = path.indexOf("/", end + 1)) {
      const place = end < 0 ? path : path.slice(0, end)
      const folder = await directory(place)
      if (folder === undefined || (await removes(place))) return
      if (folder && end >= 0) continue
      // A folder holding a repository is `writeTreeToWorktree`'s to refuse.
      if (folder && !((await holdsOther(root, place, removes)) && !(await holdsRepository(join(root, place))))) return
      if (end < 0 && (!folder || submodules.has(path))) kept.push(path)
      else blocked.add(place)
      return
    }
  }
  // A twin or folder that cannot be read may hold anything, so the path it was read for is in the way.
  yield* Effect.promise(() => Promise.all(added.map((path) => check(path).catch(() => blocked.add(path)))))
  return { kept, blocked: [...blocked].sort() }
})

/** Whether `folder` holds a file the write does not remove. */
async function holdsOther(root: string, folder: string, removes: (path: string) => Promise<boolean>): Promise<boolean> {
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    const path = `${folder}/${entry.name}`
    if (entry.isDirectory() ? await holdsOther(root, path, removes) : !(await removes(path))) return true
  }
  return false
}

/** Whether `path` is a directory with a `.git` entry somewhere inside it. */
async function holdsRepository(path: string): Promise<boolean> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => undefined)
  if (!entries) return false
  if (entries.some((entry) => entry.name === ".git")) return true
  for (const entry of entries) {
    if (entry.isDirectory() && (await holdsRepository(join(path, entry.name)))) return true
  }
  return false
}

/**
 * Bring the working tree from one snapshot to another by touching only the paths that differ.
 * Untracked files in the snapshots are ordinary entries; ignored files are in neither and are
 * never touched.
 *
 * Git writes the files, from a scratch index holding `to`, so each one is checked out the way a
 * `git checkout` would write it: line endings under `core.autocrlf` or `eol`, smudge filters such
 * as LFS, the executable bit, and links per `core.symlinks`. The blobs hold normalized content, so
 * writing them as they are turned a Windows checkout's CRLF files into LF ones. It also runs two
 * processes however many files change. Answers the paths it wrote.
 */
const writeTreeToWorktree = Effect.fn("ArenaGit.writeTreeToWorktree")(function* (
  git: Git.Interface,
  root: string,
  from: string,
  to: string,
) {
  if (from === to) return []
  const listing = yield* read(git, root, "read_worktree_delta", ["diff-tree", "-r", "-z", "--no-renames", from, to])
  const fields = listing.split("\0")
  const removed: string[] = []
  const written: string[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i]
    const path = fields[i + 1]
    if (!meta || !path) continue
    const [, dstMode, , dstOid, status] = meta.slice(1).split(" ")
    if (status === "D" || !dstMode || !dstOid) removed.push(path)
    else if (dstMode !== "160000") written.push(path)
  }
  // A file written where a directory stands replaces the whole directory. An embedded repository's
  // files are plain files in a snapshot, but its `.git` is not, so nothing would bring it back.
  const repositories = yield* Effect.promise(() =>
    Promise.all(written.map((path) => holdsRepository(join(root, path)).then((held) => (held ? path : undefined)))),
  )
  const overwritten = repositories.filter((path): path is string => path !== undefined)
  if (overwritten.length > 0) {
    return yield* Effect.fail(
      new OperationError(
        "write_over_embedded_repository",
        `A file would replace a directory holding a Git repository: ${overwritten.join(", ")}`,
        overwritten,
      ),
    )
  }
  // Removals first: a file that replaces a directory, or the reverse, finds the old entry gone,
  // and `checkout-index --force` clears whatever is still in its way.
  for (const path of removed) {
    yield* Effect.promise(() => rm(join(root, path), { force: true, recursive: false }).catch(() => undefined))
  }
  if (written.length === 0) return written
  const index = join(tmpdir(), `opencode-arena-index-${randomUUID()}`)
  yield* Effect.gen(function* () {
    const env = { GIT_INDEX_FILE: index }
    yield* run(git, root, "load_worktree_tree", ["read-tree", to], { env })
    yield* run(git, root, "write_worktree_files", ["checkout-index", "--force", "-z", "--stdin"], {
      env,
      stdin: Stream.make(new TextEncoder().encode(`${written.join("\0")}\0`)),
    })
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        Promise.all([unlink(index).catch(() => undefined), unlink(`${index}.lock`).catch(() => undefined)]),
      ),
    ),
  )
  return written
})

/**
 * Whether the checkout holds `to` now that it was written over `from`: every file of `to` as written, and
 * none of `from` that should be gone and Git still lists. Other files are not the apply's. Git may list the
 * developer's ignored ones as new, since the winner can drop the rule that hid them, as when a folder moves
 * with its .gitignore. Files left in the folder of a submodule the winner removed or turned into files stay
 * too.
 */
const holdsApplied = Effect.fn("ArenaGit.holdsApplied")(function* (
  git: Git.Interface,
  root: string,
  from: string,
  to: string,
  written: readonly string[],
) {
  const index = join(tmpdir(), `opencode-arena-index-${randomUUID()}`)
  return yield* Effect.gen(function* () {
    const env = { GIT_INDEX_FILE: index }
    const after = yield* seedSnapshotIndex({ git, root, index, trackedTree: to })
    // Without a pathspec, which Git refuses when it matches no file, as after the winner deleted them all.
    yield* run(git, root, "stage_applied_files", ["add", "-u"], { env: { ...env, ...MESSAGES_UNTRANSLATED } })
    if ((yield* read(git, root, "write_applied_tree", ["write-tree"], { env })) !== to) return false
    const only = ["--no-renames", "--ignore-submodules=none", "--diff-filter=D"]
    const args = ["diff-tree", "-r", "-z", "--name-only", ...only, from, to, "--"]
    const deleted = (yield* run(git, root, "list_removed_files", args)).text().split("\0").filter(Boolean)
    // A name that isn't UTF-8 can read like another one once decoded. A name the result still has isn't removed.
    const removed = deleted.filter((path) => !after.paths.has(path))
    // Only these are looked for below, and listing the untracked files opens every folder that isn't ignored. With a
    // rule changed it still runs, since Git may fail on a folder that was ignored before.
    if (removed.length === 0 && !written.some((path) => /(^|\/)\.gitignore$/i.test(path))) return true
    const listed = yield* run(git, root, "list_extra_files", ["ls-files", "-z", "--others", "--exclude-standard"], {
      env,
    })
    const extra = new Set(listed.text().split("\0").filter(Boolean))
    // By name first: the `lstat` below can't find a file whose name isn't UTF-8, since the name was decoded.
    if (removed.some((path) => extra.has(path))) return false
    // Git names an extra file as the disk spells it, and a repository by its folder alone.
    const spelled = new Set([...extra].map(foldName))
    const repositories = [...spelled].filter((name) => name.endsWith("/"))
    const suspects = removed.filter((path) => {
      const name = foldName(path)
      return spelled.has(name) || repositories.some((folder) => name.startsWith(folder))
    })
    const left = yield* Effect.promise(() =>
      Promise.all(
        suspects.map((path) =>
          lstat(join(root, path)).then(
            (entry) => !entry.isDirectory(),
            (cause) => !isMissingPath(cause),
          ),
        ),
      ),
    )
    return !left.includes(true)
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        Promise.all([unlink(index).catch(() => undefined), unlink(`${index}.lock`).catch(() => undefined)]),
      ),
    ),
    retrySnapshot,
  )
})

/**
 * What the apply leaves to do once nothing undoes it any more: remove the folders it emptied, as `git
 * checkout` does, and give the index and the disk the capitals of the winner's names.
 */
const tidyApplied = Effect.fn("ArenaGit.tidyApplied")(function* (
  git: Git.Interface,
  root: string,
  safety: string,
  applied: string,
  chatFolders: Effect.Effect<readonly string[], unknown>,
) {
  const delta = yield* run(git, root, "read_applied_names", [
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    safety,
    applied,
  ])
  const fields = delta.text().split("\0")
  const paths = (change: RegExp) => fields.filter((_, i) => i % 2 === 1 && change.test(fields[i - 1]))
  const names = yield* readCaseRenames(git, root, applied)
  // Most winners only edit files.
  if (!names?.length && paths(/[AD]$/).length === 0) return
  const result = yield* treeFiles(git, root, applied)
  const submodules = paths(/^:\d+ 160000 .*A$/)
  const readIndex = run(git, root, "read_index_names", ["ls-files", "-s", "-v", "-z"]).pipe(
    Effect.map((listing) => listedEntries(listing.text())),
  )
  const folders = [...trackedLayout(paths(/D$/), []).names.keys()].filter(Boolean)
  // Not one that still has files in the result: if it is empty now, the developer emptied it.
  const kept = trackedLayout(result, []).names
  const emptied = new Set(folders.filter((folder) => !kept.has(folder)))
  // The winner's new submodules, and those the developer staged while the vote waited.
  const staged = (emptied.size > 0 ? yield* readIndex : [])
    .filter(({ fields: [, mode] }) => mode === "160000")
    .map(({ path }) => path)
  const links = new Set([...submodules, ...staged].map(foldName))
  // Read last, so a chat opened a moment ago counts.
  const chats =
    emptied.size > 0
      ? yield* chatFolders.pipe(
          // A read that dies too: the names still have to change.
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Arena could not read the folders chats are open in", { cause }).pipe(Effect.as([])),
          ),
        )
      : []
  yield* Effect.promise(async () => {
    if (!chats.length) return
    // Not through a link the winner put in place of a folder.
    const real = new Set(["."])
    for (const folder of folders.sort((a, b) => a.length - b.length)) {
      if (!real.has(dirname(folder))) continue
      const entry = await lstat(join(root, folder)).catch(() => undefined)
      if (entry?.isDirectory()) real.add(folder)
    }
    // Deepest first. `rmdir` refuses a folder that holds anything, ignored files and repositories included.
    // A submodule's, in any capitals, stays though it is empty. So does one a program runs in, as Git keeps
    // its own, and one a chat is open in: after a restart the chat can't load without it.
    const place = (path: string) => realpath(path).catch(() => undefined)
    const open = new Set(await Promise.all(chats.map(place)))
    const programs = await processDirectories({ timeout: 1_000 })
    if (!programs) return
    // These are real paths already, and one can be on a drive that doesn't answer.
    for (const { directory } of programs) open.add(directory)
    const spelled = new Map([...kept.keys()].map((folder) => [foldName(folder), folder]))
    for (const folder of [...real].reverse()) {
      if (!emptied.has(folder)) continue
      const path = join(root, folder)
      // The result has it under other capitals, so this is also one the developer emptied.
      const twin = spelled.get(foldName(folder))
      if (twin !== undefined && (await sameEntry(path, join(root, twin)).catch(() => true))) continue
      if (!links.has(foldName(folder)) && !open.has(await place(path))) await rmdir(path).catch(() => undefined)
    }
  })

  if (!names) return
  const renames = new Map(names)
  const respell = (path: string) => {
    const parts = path.split("/")
    const at = (i: number) => parts.slice(0, i + 1).join("/") + (i < parts.length - 1 ? "/" : "")
    return parts.map((part, i) => renames.get(at(i)) ?? part).join("/")
  }
  const readMoves = Effect.gen(function* () {
    if (renames.size === 0) return []
    const entries = yield* readIndex
    // Writing an entry evicts the one with its name, the ones it lies in and the ones that lie in it, even if
    // they are the only copy. A new name differs only in capitals, so if no two entries meet without them, none
    // is evicted. If two do, every name stays.
    const folded = entries.map(({ path }) => foldName(path))
    const folders = trackedLayout(folded, []).names
    if (new Set(folded).size < folded.length || folded.some((path) => folders.has(path))) return undefined
    return entries.flatMap(({ fields, path }) => {
      const to = respell(path)
      return to === path ? [] : [{ fields, path, to }]
    })
  })
  // Only where this disk holds both names as one file, and the developer didn't delete it or put a folder there.
  const moves = yield* readMoves
  if (!moves) return
  const same = yield* Effect.promise(() =>
    Promise.all(
      moves.map(async ({ fields: [, mode], path, to }) => {
        const entry = await lstat(join(root, path)).catch(() => undefined)
        if (!entry || (entry.isDirectory() && mode !== "160000")) return false
        return sameEntry(join(root, path), join(root, to)).catch(() => false)
      }),
    ),
  )
  const held = new Set(moves.filter((_, i) => same[i]).map(({ path }) => path))
  // Read again right before the write: with many files the look at the disk takes long enough to stage an edit.
  const latest = held.size > 0 ? yield* readMoves : []
  if (!latest) return
  const renamed = latest.filter(({ path }) => held.has(path))
  // The names stay when an entry has a flag that hides the developer's edits, which writing it again would
  // drop, or is a submodule, whose old path `.gitmodules` still has.
  if (renamed.some(({ fields: [tag, mode] }) => tag !== "H" || mode === "160000")) return
  if (renamed.length > 0) {
    const zero = "0".repeat(renamed[0].fields[2].length)
    const lines = [
      ...renamed.map(({ path }) => `0 ${zero}\t${path}\0`),
      ...renamed.map(({ fields, to }) => `${fields.slice(1).join(" ")}\t${to}\0`),
    ]
    yield* run(git, root, "write_renamed_index", ["update-index", "-z", "--index-info"], {
      stdin: Stream.make(new TextEncoder().encode(lines.join(""))),
    })
    yield* git.run(["update-index", "-q", "--refresh"], { cwd: root })
  }

  // Writing to `Lib/a.ts` where the disk has `lib` leaves the folder `lib`, so names Git had right are looked
  // at too. The disk's name is an old one if the project had it before or the apply wrote it, and the result
  // doesn't have it. Any other is the developer's own, and so is a folder in the place of a file.
  const written = [...paths(/A$/), ...result.filter((path) => respell(path) !== path)].map(respell)
  if (written.length === 0) return
  const layout = trackedLayout(written, submodules)
  const isFolder = (path: string) => layout.names.has(path) || layout.gitlinks.has(path)
  const findings = (yield* reconcileLayout(root, layout, false))
    .filter(respelled)
    .filter(({ path, folder }) => folder === isFolder(path))
  if (findings.length === 0) return
  const before = nameKeys([...(yield* treeFiles(git, root, safety)), ...result])
  const after = nameKeys(result.map(respell))
  const isOld = (name: string) => before.has(name) && !after.has(name)
  yield* Effect.forEach(
    findings.filter(({ path, found }) => isOld(nameKey(`${dirname(path)}/${found}`))),
    ({ path, found }) =>
      Effect.tryPromise({
        try: () => rename(join(root, dirname(path), found), join(root, path)),
        catch: (cause) => new OperationError("rename_applied_file", String(cause)),
      }).pipe(Effect.catch((cause) => Effect.logWarning("Arena could not rename a file", { cause }))),
    { discard: true },
  )
})

/** Complete a successful promotion after its result has been durably persisted by the service. */
export const finishWinnerPromotion = Effect.fn("ArenaGit.finishWinnerPromotion")(function* (input: {
  readonly canonical: string
  readonly safetyRef: string
  /**
   * Keep the safety refs after a successful promotion. A discarded promotion is the one case
   * where they are the only copy of work the user had: deleting them would make the discard
   * unrecoverable, so they outlive the turn and the UI hands out the ref name.
   */
  readonly retainSafetyRef?: boolean
  /**
   * The folders of this repository that chats are open in. They stay when the winner empties them. The chat
   * that runs the battle is always one, so an empty list means they aren't known, and then every folder stays.
   */
  readonly chatFolders?: Effect.Effect<readonly string[], unknown>
  /**
   * Copies the winner's ignored files. It runs once nothing can fail the vote any more, and before the
   * emptied folders go, as such a file can be all that is left in one.
   */
  readonly copyIgnored?: Effect.Effect<unknown>
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_finish_winner_root")
  const conflicts = yield* conflictPaths(git, root)
  if (conflicts.length > 0) {
    return yield* Effect.fail(new OperationError("verify_winner_conflicts", `Unresolved files: ${conflicts.join(", ")}`))
  }
  const commit = (ref: string) =>
    git.run(["rev-parse", "--verify", "--quiet", ref], { cwd: root }).pipe(Effect.map((result) => result.text().trim()))
  const safety = yield* commit(input.safetyRef)
  const applied = yield* commit(appliedRef(input.safetyRef))
  yield* deleteRefs(git, root, "delete_winner_safety_refs", [
    ...(input.retainSafetyRef
      ? []
      : [
          input.safetyRef,
          safetyIndexRef(input.safetyRef),
          targetTipRef(input.safetyRef),
          targetExistingRef(input.safetyRef),
          targetWrittenRef(input.safetyRef),
        ]),
    promotionBranchMarkerRef(input.safetyRef),
    appliedRef(input.safetyRef),
    appliedIndexRef(input.safetyRef),
  ])
  // Nothing fails the vote from here on. After a restart in between the refs are gone, but the copy still runs.
  yield* input.copyIgnored ?? Effect.void
  if (!safety || !applied) return
  yield* tidyApplied(trackingStat(git), root, safety, applied, input.chatFolders ?? Effect.succeed([])).pipe(
    Effect.catch((cause) => Effect.logWarning("Arena could not finish the winner's names", { cause })),
  )
})

/** Restore the exact pre-promotion state from the private safety refs. */
export const restorePublicChanges = Effect.fn("ArenaGit.restorePublicChanges")(function* (input: {
  readonly canonical: string
  readonly safetyRef: string
  readonly safetyIndexRef?: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_restore_root")
  const indexRef = input.safetyIndexRef ?? safetyIndexRef(input.safetyRef)
  const originalHead = yield* read(git, root, "read_public_safety_parent", ["rev-parse", `${input.safetyRef}^`])
  const indexTree = yield* read(git, root, "read_public_index_snapshot", ["rev-parse", `${indexRef}^{tree}`])
  const stagedPatch = yield* diffTrees(git, root, originalHead, indexTree)
  const stagedConflicts = yield* applyIndexAndWorktreePatch(git, root, stagedPatch)
  if (stagedConflicts.length > 0) return stagedConflicts
  const worktreePatch = yield* diffTrees(git, root, indexTree, input.safetyRef)
  return yield* applyPlainWorktreePatch(git, root, worktreePatch)
})

export const finishPublicRestore = Effect.fn("ArenaGit.finishPublicRestore")(function* (input: {
  readonly canonical: string
  readonly safetyRef: string
  readonly safetyIndexRef?: string
  readonly retainSafetyRef?: boolean
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_finish_restore_root")
  const conflicts = yield* conflictPaths(git, root)
  if (conflicts.length > 0) {
    return yield* Effect.fail(new OperationError("verify_public_restore", `Unresolved files: ${conflicts.join(", ")}`))
  }
  if (!input.retainSafetyRef) {
    yield* deleteRefs(git, root, "delete_public_safety_refs", [
      input.safetyRef,
      input.safetyIndexRef ?? safetyIndexRef(input.safetyRef),
    ])
  }
})

export const recoverFailedPromotion = Effect.fn("ArenaGit.recoverFailedPromotion")(function* (input: {
  readonly canonical: string
  readonly safetyRef: string
  readonly safetyIndexRef?: string
  readonly expectedBranch?: string
  readonly expectedDetached?: boolean
  readonly targetBranch?: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_failed_promotion_root")
  const { safetyRef } = input
  const indexRef = input.safetyIndexRef ?? safetyIndexRef(safetyRef)
  const required = [safetyRef, indexRef, appliedRef(safetyRef), appliedIndexRef(safetyRef)]
  const created = promotionBranchMarkerRef(safetyRef)
  const existing = targetExistingRef(safetyRef)
  const tip = targetTipRef(safetyRef)
  const written = targetWrittenRef(safetyRef)
  const recordRefs = [...required, created, existing, tip, written]
  const refs = new Set(
    (yield* read(git, root, "inspect_failed_promotion", ["for-each-ref", "--format=%(refname)", ...recordRefs]))
      .split(/\r?\n/)
      .filter(Boolean),
  )
  if (refs.size === 0) return false

  // Older applies only saved the original checkout. A snapshot alone cannot distinguish the
  // winner's writes from later edits, even when HEAD has not moved.
  if (refs.has(existing) || refs.has(tip) || refs.has(written)) required.push(existing, tip)
  const missing = required.filter((ref) => !refs.has(ref))
  if (missing.length > 0) {
    return yield* Effect.fail(
      new PublicEditsAtRiskError(
        [],
        `The apply record is incomplete. Arena left your workspace and remaining refs untouched. Review ${safetyRef} and recover your changes manually. The missing refs are ${missing.join(", ")}.`,
      ),
    )
  }
  const switched = refs.has(created) || refs.has(existing)
  if (switched && !input.targetBranch) {
    return yield* Effect.fail(
      new PublicEditsAtRiskError(
        [],
        `Arena could not identify the winning branch. Your workspace and ${safetyRef} were left untouched.`,
      ),
    )
  }
  const originalHead = yield* read(git, root, "read_failed_promotion_parent", ["rev-parse", `${safetyRef}^`])
  return yield* undoApply(git, root, {
    ...input,
    indexRef,
    recordRefs,
    originalHead,
    targetBranch: switched ? input.targetBranch : undefined,
    movedExistingBranch: refs.has(existing),
  })
})

// A Git tree omits ignored children, and on a case-insensitive disk a different spelling can
// resolve to the very file checkout-index will replace. Inspect only directories on the undo paths.
async function restoreObstructions(
  root: string,
  changes: ReadonlyMap<string, string | undefined>,
  folders: readonly string[],
) {
  const { names } = trackedLayout([...changes.keys(), ...folders], [])
  const blocked: string[] = []
  async function visit(directory: string, replacing: boolean) {
    const absolute = join(root, directory)
    const entries = await readdir(absolute, { withFileTypes: true })
    const expected = names.get(directory) ?? new Set<string>()
    const present = new Set(entries.map((entry) => entry.name))
    const absent = new Map<string, string>()
    for (const name of expected) if (!present.has(name)) absent.set(foldName(name), name)
    for (const entry of entries) {
      const name = entry.name
      const path = directory ? `${directory}/${name}` : name
      if (!expected.has(name)) {
        const alias = absent.get(foldName(name))
        if (replacing || (alias && (await sameEntry(join(absolute, name), join(absolute, alias))))) blocked.push(path)
        continue
      }
      const target = changes.get(path)
      const replace = replacing || (!!target && !target.startsWith("160000"))
      if (entry.isDirectory()) {
        if (replace || names.has(path)) await visit(path, replace)
      } else if (names.has(path) && (!changes.has(path) || entry.isSymbolicLink())) {
        // A removal through a symlink would reach outside the checkout.
        blocked.push(path)
      }
    }
  }
  if (changes.size > 0) await visit("", false)
  return blocked
}

/**
 * Put back what a cut-off apply wrote, by its record, and nothing else: no reset and no clean. Each
 * path it wrote must hold, in the working tree and in the index, what the snapshot has or what the
 * apply wrote, and each ref it moved its old value or the apply's. Either is fine, so a quit before
 * the apply reached a file, or during an earlier restore, changes nothing. Anything else was changed
 * after the quit: nothing is written, the refs stay, and the error names what changed.
 */
const undoApply = Effect.fn("ArenaGit.undoApply")(function* (
  git: Git.Interface,
  root: string,
  input: {
    readonly safetyRef: string
    readonly indexRef: string
    readonly recordRefs: readonly string[]
    readonly originalHead: string
    readonly expectedBranch?: string
    readonly expectedDetached?: boolean
    /** The branch the apply switched to, created or moved; absent when it switched to none. */
    readonly targetBranch?: string
    readonly movedExistingBranch: boolean
  },
) {
  const { safetyRef, originalHead } = input
  const [resultingHead, appliedTree, appliedIndexTree, snapshotTree, snapshotIndexTree] = (yield* read(
    git,
    root,
    "read_applied_state",
    [
      "rev-parse",
      `${appliedRef(safetyRef)}^`,
      `${appliedRef(safetyRef)}^{tree}`,
      `${appliedIndexRef(safetyRef)}^{tree}`,
      `${safetyRef}^{tree}`,
      `${input.indexRef}^{tree}`,
    ],
  )).split(/\r?\n/)
  if (!resultingHead || !appliedTree || !appliedIndexTree || !snapshotTree || !snapshotIndexTree) {
    return yield* Effect.fail(new OperationError("read_applied_state", "git rev-parse returned too few objects"))
  }
  const tip = (ref: string) =>
    git
      .run(["rev-parse", "--verify", "--quiet", ref], { cwd: root })
      .pipe(Effect.map((found) => (found.exitCode === 0 ? output(found) : undefined)))

  // The refs the apply moved, each back only while it holds what the apply wrote.
  const branch = yield* readBranch(git, root)
  const source = input.expectedBranch ? `refs/heads/${input.expectedBranch}` : undefined
  const undo: string[][] = []
  const moved: string[] = []
  // Branches the restore switches this checkout back to or moves while it is not on them.
  const others: string[] = []
  if (input.targetBranch) {
    const target = `refs/heads/${input.targetBranch}`
    if (branch === input.targetBranch) {
      if (source && (yield* tip(source)) === originalHead) {
        undo.push(["symbolic-ref", "HEAD", source])
        others.push(input.expectedBranch!)
      } else if (source) moved.push(input.expectedBranch!)
      else if (input.expectedDetached) undo.push(["update-ref", "--no-deref", "HEAD", originalHead])
      else
        return yield* Effect.fail(new OperationError("restore_winner_branch", "Original checkout identity is missing"))
    }
    const before = input.movedExistingBranch
      ? yield* read(git, root, "read_saved_target_tip", ["rev-parse", "--verify", targetTipRef(safetyRef)])
      : undefined
    const now = yield* tip(target)
    if (now === resultingHead) {
      undo.push(before ? ["update-ref", target, before, resultingHead] : ["update-ref", "-d", target, resultingHead])
      if (branch !== input.targetBranch) others.push(input.targetBranch)
    } else if (now !== before) moved.push(input.targetBranch)
  } else if (resultingHead !== originalHead) {
    // The branch the apply started on, or its detached HEAD, moved to the winner's commits.
    const now = source ? yield* tip(source) : branch === undefined ? yield* tip("HEAD") : undefined
    if (now === resultingHead) undo.push(["update-ref", "--no-deref", source ?? "HEAD", originalHead, resultingHead])
    else if (now !== originalHead) moved.push(input.expectedBranch ?? "HEAD")
  }

  const refuse = (paths: readonly string[], changed: string, first: string) =>
    Effect.fail(
      new PublicEditsAtRiskError(
        paths,
        `Arena stopped while applying the winning changes, and ${changed} after that. Your workspace was left as it is so nothing is lost, and your work from before the apply is saved in ${safetyRef}. To restore the workspace, or to discard the winning changes, first ${first}.`,
      ),
    )
  // The message reaches the developer as a toast and on the battle card, so it names the first five
  // files and counts the rest, as the service's conflict list does. The error's paths stay complete.
  const listed = (files: readonly string[], ...also: string[]) => {
    const names = [...files.slice(0, 5), ...also].join(", ")
    return files.length > 5 ? `${names}, and ${files.length - 5} more` : names
  }
  // A merge stopped on a conflict cannot be read as a tree, and it is the developer's to finish.
  const unmerged = yield* conflictPaths(git, root)
  if (unmerged.length > 0) {
    return yield* refuse(unmerged, `a merge left conflicts in ${listed(unmerged)}`, "finish or abort that merge")
  }
  // Recovery writes only to a checkout that is where the apply left it. Under another Git operation,
  // with the index locked, on another branch or a detached HEAD, or with a branch it would move checked
  // out in another worktree, it cannot be sure what it would undo, so it writes nothing.
  const operation = yield* repositoryOperation(root).pipe(Effect.provideService(Git.Service, git))
  if (operation) return yield* refuse([], `a ${operation} was started`, `finish or abort that ${operation}`)
  // Git can update the files and index before finding a locked ref. Ask Git where each
  // lock lives because a linked worktree shares branches but has its own HEAD and index.
  const locks = ["index.lock", "HEAD.lock", "packed-refs.lock", ...input.recordRefs.map((ref) => `${ref}.lock`)]
  if (source) locks.push(`${source}.lock`)
  if (input.targetBranch) locks.push(`refs/heads/${input.targetBranch}.lock`)
  const locations = (yield* read(git, root, "find_restore_locks", [
    "rev-parse",
    "--path-format=absolute",
    ...locks.flatMap((path) => ["--git-path", path]),
  ])).split(/\r?\n/)
  if (locations.length !== locks.length) {
    return yield* Effect.fail(
      new OperationError("find_restore_locks", "git rev-parse returned the wrong number of paths"),
    )
  }
  const locked = yield* Effect.promise(() =>
    Promise.all(
      locations.map((path) =>
        lstat(path).then(
          () => true,
          (cause) => !isMissingPath(cause),
        ),
      ),
    ),
  )
  const lock = locks.find((_, i) => locked[i])
  if (lock) {
    return yield* refuse([], `Git may still be using ${lock}`, "wait for Git to finish and check the lock")
  }
  const home = input.expectedBranch || (input.expectedDetached ? undefined : branch)
  if (branch !== home && (!input.targetBranch || branch !== input.targetBranch)) {
    return yield* refuse(
      [],
      `the checkout was switched to ${branch ?? "a detached HEAD"}`,
      `switch back to ${home ?? "the detached HEAD"}`,
    )
  }
  const elsewhere =
    others.length > 0
      ? (yield* inspectWorktrees(git, root)).find((item) => item.branch && others.includes(item.branch))?.branch
      : undefined
  if (elsewhere) {
    return yield* refuse(
      [],
      `the branch ${elsewhere} is checked out in another worktree`,
      `switch that worktree away from ${elsewhere}`,
    )
  }

  // The paths the apply wrote, read with both trees: a path the winner's half-written rules
  // ignore is still read, and so is a snapshot file they now ignore.
  const current = yield* readWorkingTree(git, root, { trackedTree: appliedTree, keepFilesOf: snapshotTree })
  const currentIndex = yield* readIndexTree(git, root, "read_restore_index")
  // The paths two trees differ on, each with the second tree's entry; undefined where it has none.
  const differing = (from: string, to: string) =>
    run(git, root, "read_applied_delta", ["diff-tree", "-r", "-z", "--no-renames", from, to]).pipe(
      Effect.map((listed) => {
        const fields = listed.text().split("\0")
        const entries = new Map<string, string | undefined>()
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const [, mode, , oid] = fields[i]!.slice(1).split(" ")
          entries.set(fields[i + 1]!, mode === "000000" ? undefined : `${mode} ${oid}`)
        }
        return entries
      }),
    )
  const wrote = yield* differing(appliedTree, snapshotTree)
  const wroteIndex = yield* differing(appliedIndexTree, snapshotIndexTree)
  const sinceApplied = yield* differing(current, appliedTree)
  const sinceSnapshot = yield* differing(current, snapshotTree)
  const sinceAppliedIndex = yield* differing(currentIndex, appliedIndexTree)
  const sinceSnapshotIndex = yield* differing(currentIndex, snapshotIndexTree)
  // Where the restore leaves HEAD where it is, a commit since that took in a path it writes would be
  // left with that path's change staged in reverse, so the path counts as changed.
  const headStays = input.targetBranch ? branch !== input.targetBranch : resultingHead === originalHead
  const committed = headStays ? yield* differing(originalHead, "HEAD") : new Map<string, string | undefined>()
  // What the apply left as it was (`occupiedPaths`) is not the apply's, and the restore leaves it too, so a
  // change there since does not count. The path alone is not enough to go by: a file the winner staged and
  // then deleted is in neither tree either, and what stands there now was made since.
  const planned = yield* tip(`${appliedRef(safetyRef)}^2`)
  const leftAsIs = planned ? yield* differing(appliedTree, planned) : new Map<string, string | undefined>()
  // The winner may have only such files under its new name for a folder the restore writes in. The disk can take
  // both names for one folder, so the new one is checked too. The slash makes each a folder in `trackedLayout`,
  // and a submodule is one too.
  const passed = new Set(Array.from(trackedLayout(wrote.keys(), []).names.keys(), entryKey))
  const left = [...leftAsIs].map(([path, entry]) => (entry?.startsWith("160000") ? `${path}/` : path))
  const renamed = [...trackedLayout(left, []).names.keys()]
    .filter((folder) => passed.has(entryKey(folder)))
    .map((folder) => `${folder}/`)
  // Restoring an index entry evicts its descendants, even if their only copy is staged.
  const paths = new Set([...wrote.keys(), ...wroteIndex.keys()])
  const { names: parents } = trackedLayout([...paths, ...renamed], [])
  const inTheWay = (path: string) => {
    if (parents.has(path)) return true
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const parent = path.slice(0, end)
      if (wrote.get(parent) || wroteIndex.get(parent)) return true
    }
    return false
  }
  // The snapshot copies the index. Skip-worktree and assume-unchanged entries can therefore
  // match the applied tree even when the file on disk contains a later edit.
  const flags = yield* run(git, root, "read_restore_flags", ["ls-files", "-v", "-z"])
  const hidden = flaggedPaths(flags.text()).filter((path) => paths.has(path) || inTheWay(path))
  if (hidden.length > 0) {
    return yield* refuse(
      hidden,
      `Git index flags may have hidden edits to ${listed(hidden)}`,
      "save any local edits elsewhere and clear the skip-worktree or assume-unchanged flags on those files",
    )
  }
  for (const delta of [sinceApplied, sinceAppliedIndex, committed]) {
    for (const path of delta.keys()) if (inTheWay(path)) paths.add(path)
  }
  const blocked = yield* Effect.tryPromise({
    try: () => restoreObstructions(root, wrote, renamed),
    catch: (cause) =>
      new PublicEditsAtRiskError(
        [],
        `Arena could not check the workspace before restoring ${safetyRef}. ${String(cause)}`,
      ),
  })
  for (const path of paths) {
    if (
      (!leftAsIs.has(path) && sinceApplied.has(path) && sinceSnapshot.has(path)) ||
      (sinceAppliedIndex.has(path) && sinceSnapshotIndex.has(path)) ||
      committed.has(path)
    ) {
      blocked.push(path)
    }
  }
  const kept = [...new Set(blocked)].sort()
  if (kept.length > 0 || moved.length > 0) {
    const changed = listed(kept, ...moved.map((name) => (name === "HEAD" ? name : `the branch ${name}`)))
    return yield* refuse(kept, `${changed} changed`, "put those back as they were before the apply")
  }

  // Files first: their write refuses before it changes anything. Every step can run again, so an index
  // lock taken after the check above stops a restore the next run finishes.
  yield* writeTreeToWorktree(git, root, appliedTree, snapshotTree)
  const removed = [...wroteIndex].filter(([, entry]) => !entry).map(([path]) => `${path}\0`)
  const replaced = [...wroteIndex].flatMap(([path, entry]) => (entry ? [`${entry} 0\t${path}\0`] : []))
  if (removed.length > 0) {
    yield* run(git, root, "restore_index_removals", ["update-index", "-z", "--force-remove", "--stdin"], {
      stdin: Stream.make(new TextEncoder().encode(removed.join(""))),
    })
  }
  if (replaced.length > 0) {
    yield* run(git, root, "restore_index_entries", ["update-index", "-z", "--index-info"], {
      stdin: Stream.make(new TextEncoder().encode(replaced.join(""))),
    })
  }
  for (const args of undo) yield* run(git, root, "restore_applied_ref", args)
  yield* git.run(["update-index", "-q", "--refresh"], { cwd: root })
  yield* deleteRefs(git, root, "delete_failed_promotion_refs", input.recordRefs)
  return true
})

// One changed run as git reports it with --unified=0: where it sits in the base file and
// where the same content sits in the side's file. A pure insertion has baseCount 0 and is
// anchored after baseStart; a pure deletion has sideCount 0.
export type PatchHunk = {
  readonly baseStart: number
  readonly baseCount: number
  readonly sideStart: number
  readonly sideCount: number
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parseHunks(patch: string): PatchHunk[] {
  return patch.split(/\r?\n/).flatMap((line) => {
    const match = line.match(HUNK_HEADER)
    if (!match) return []
    return [
      {
        baseStart: Number.parseInt(match[1] ?? "0", 10),
        baseCount: match[2] === undefined ? 1 : Number.parseInt(match[2], 10),
        sideStart: Number.parseInt(match[3] ?? "0", 10),
        sideCount: match[4] === undefined ? 1 : Number.parseInt(match[4], 10),
      },
    ]
  })
}

type LineRange = { start: number; end: number }

function hunkBaseEnd(hunk: PatchHunk): number {
  return hunk.baseCount === 0 ? hunk.baseStart : hunk.baseStart + hunk.baseCount - 1
}

function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start)
  const merged: LineRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    // Touching counts as overlapping: two windows a line apart would render as an
    // omission band with nothing in it.
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

// Where a base line lands in a side's file. `inclusive` counts a hunk that ends exactly at
// the line, which is what a window's last line wants; a window's first line wants the
// count before it. Both round outward, so a window never loses a line it should have kept.
function mapBaseLine(hunks: readonly PatchHunk[], line: number, inclusive: boolean): number {
  let delta = 0
  for (const hunk of hunks) {
    const anchor = inclusive ? hunk.baseStart : hunkBaseEnd(hunk) + 1
    if (anchor > line) break
    delta += hunk.sideCount - hunk.baseCount
  }
  return line + delta
}

function clampRange(range: LineRange, lines: number): LineRange {
  return { start: Math.max(1, Math.min(range.start, lines || 1)), end: Math.max(0, Math.min(range.end, lines)) }
}

// Turns the changed runs of both sides into windows over the base file, then carries each
// window into A's and B's own line numbering. The three sides come out with the same
// number of windows in the same order, which is what lets the viewer line them up: window
// k of A, base, and B all describe the same part of the file.
export function planWindows(input: {
  readonly hunksA: readonly PatchHunk[]
  readonly hunksB: readonly PatchHunk[]
  readonly baseLines: number
  readonly aLines: number
  readonly bLines: number
  readonly context?: number
}): { base: LineRange[]; a: LineRange[]; b: LineRange[] } {
  const context = input.context ?? WINDOW_CONTEXT_LINES
  const seeds = [...input.hunksA, ...input.hunksB].map((hunk) => ({
    start: hunk.baseStart - context,
    end: hunkBaseEnd(hunk) + context,
  }))
  let base = mergeRanges(seeds).map((range) => clampRange(range, input.baseLines))

  // Mapping rounds outward, so two base windows that do not touch can still produce
  // overlapping windows on a side. Overlap would duplicate lines, so fold them together in
  // base space and map again until every side comes out disjoint.
  for (let pass = 0; pass < 8; pass += 1) {
    const a = base.map((range) => mapWindow(input.hunksA, range, input.aLines))
    const b = base.map((range) => mapWindow(input.hunksB, range, input.bLines))
    const collision = base.findIndex(
      (_, index) => index > 0 && (a[index]!.start <= a[index - 1]!.end + 1 || b[index]!.start <= b[index - 1]!.end + 1),
    )
    if (collision === -1) return { base, a, b }
    base = mergeRanges([
      ...base.slice(0, collision - 1),
      { start: base[collision - 1]!.start, end: Math.max(base[collision - 1]!.end, base[collision]!.end) },
      ...base.slice(collision + 1),
    ])
  }
  return {
    base,
    a: base.map((range) => mapWindow(input.hunksA, range, input.aLines)),
    b: base.map((range) => mapWindow(input.hunksB, range, input.bLines)),
  }
}

export function mapWindows(hunks: readonly PatchHunk[], ranges: readonly LineRange[], lines: number): LineRange[] {
  return ranges.map((range) => mapWindow(hunks, range, lines))
}

function mapWindow(hunks: readonly PatchHunk[], range: LineRange, lines: number): LineRange {
  return clampRange({ start: mapBaseLine(hunks, range.start, false), end: mapBaseLine(hunks, range.end, true) }, lines)
}

// Slices a side's text down to the planned windows. Windows are dropped from the tail
// once the retained text passes the wire budget, and the caller drops the same ones from
// every side so the three stay in step.
export function countLines(text: string): number {
  if (text.length === 0) return 0
  const lines = text.split("\n")
  // A file ending in a newline splits to a trailing empty entry that git does not number.
  return text.endsWith("\n") ? lines.length - 1 : lines.length
}

export function retainWindows(text: string, ranges: readonly LineRange[]): FileContent {
  const lines = text.split("\n")
  const kept: string[] = []
  const regions: FileRegion[] = []
  for (const range of ranges) {
    if (range.end < range.start) continue
    const slice = lines.slice(range.start - 1, range.end)
    if (slice.length === 0) continue
    kept.push(...slice)
    regions.push({ start: range.start, lines: slice.length })
  }
  return { content: kept.join("\n"), truncated: false, missing: false, regions }
}

// The degenerate retention: no shared axis to plan windows on, so keep as much of the head
// of this side as the budget allows, cut on a line boundary.
function headWindow(side: FileContent, budget: number): FileContent {
  if (side.missing || side.content.length <= budget) return side
  const lines = side.content.split("\n")
  let kept = 0
  let bytes = 0
  while (kept < lines.length && bytes + lines[kept]!.length + (kept > 0 ? 1 : 0) <= budget) {
    bytes += lines[kept]!.length + (kept > 0 ? 1 : 0)
    kept += 1
  }
  return {
    content: lines.slice(0, kept).join("\n"),
    truncated: true,
    missing: false,
    regions: kept > 0 ? [{ start: 1, lines: kept }] : [],
    lines: countLines(side.content),
  }
}

// One retention decision for a whole file: the same windows are kept on every side, and
// the same ones are dropped when the wire budget runs out, so the three columns can never
// disagree about which part of the file the reader is looking at. A side that does not
// have the file at all keeps its missing marker and no windows.
export function windowFile(input: {
  readonly base: FileContent
  readonly a: FileContent
  readonly b: FileContent
  readonly hunksA: readonly PatchHunk[]
  readonly hunksB: readonly PatchHunk[]
  readonly budget?: number
  readonly context?: number
}): { base: FileContent; a: FileContent; b: FileContent } {
  const budget = input.budget ?? MAX_RETAINED_BYTES
  const baseLines = countLines(input.base.content)
  const aLines = countLines(input.a.content)
  const bLines = countLines(input.b.content)

  // A file added in this turn has no base line numbers to plan over, so there is no shared
  // axis to window on. Each side keeps its head instead, which for a new file is the part
  // worth reading anyway.
  if (input.base.missing) {
    return {
      base: input.base,
      a: headWindow(input.a, budget),
      b: headWindow(input.b, budget),
    }
  }

  // A side that does not have the file reports one hunk covering all of it. That says
  // nothing about where to look, and taking it as a seed would plan a window over the whole
  // file and squeeze out the side that did make a located change.
  const planned = planWindows({
    hunksA: input.a.missing ? [] : input.hunksA,
    hunksB: input.b.missing ? [] : input.hunksB,
    baseLines,
    aLines,
    bLines,
    ...(input.context === undefined ? {} : { context: input.context }),
  })

  const cut = (ranges: readonly LineRange[]) => ({
    base: retainWindows(input.base.content, ranges),
    a: retainWindows(input.a.content, mapWindows(input.hunksA, ranges, aLines)),
    b: retainWindows(input.b.content, mapWindows(input.hunksB, ranges, bLines)),
  })
  const over = (cutting: { base: FileContent; a: FileContent; b: FileContent }) =>
    cutting.base.content.length > budget || cutting.a.content.length > budget || cutting.b.content.length > budget

  // No located change to plan around -- both sides deleted the file, or git reported no
  // hunks at all. The head of the file is all that can honestly be offered, and the shrink
  // below cuts it to fit on a line boundary.
  let ranges = planned.base.length > 0 ? [...planned.base] : [{ start: 1, end: baseLines }]
  let dropped = false
  while (ranges.length > 1 && over(cut(ranges))) {
    ranges = ranges.slice(0, -1)
    dropped = true
  }
  // A single window over budget is a file that was rewritten wholesale. Shrink it from the
  // end in base line numbers and carry the shrink through the mapping, so the three sides
  // still stop at the same point in the file rather than at their own byte counts -- three
  // independent cuts land mid-line in three different places and render as a change no
  // agent made.
  if (over(cut(ranges))) {
    const only = ranges[0]!
    let low = only.start - 1
    let high = only.end
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (over(cut([{ start: only.start, end: middle }]))) high = middle - 1
      else low = middle
    }
    ranges = low >= only.start ? [{ start: only.start, end: low }] : []
    dropped = true
  }

  // The windows ended up covering everything anyway, and nothing was dropped: hand back the
  // file itself rather than an identical copy carrying regions that say "all of it".
  if (!dropped && ranges.length === 1 && ranges[0]!.start === 1 && ranges[0]!.end >= baseLines) {
    return { base: input.base, a: input.a, b: input.b }
  }

  const retained = cut(ranges)
  const mark = (side: FileContent, windowed: FileContent, lines: number): FileContent =>
    side.missing ? side : { ...windowed, truncated: side.truncated || dropped, missing: false, lines }
  return {
    base: mark(input.base, retained.base, baseLines),
    a: mark(input.a, retained.a, aLines),
    b: mark(input.b, retained.b, bLines),
  }
}

const readBlob = Effect.fn("ArenaGit.readBlob")(function* (
  git: Git.Interface,
  cwd: string,
  tree: string,
  file: string,
  maxOutputBytes: number,
) {
  const result = yield* git.run(["show", `${tree}:${file}`], { cwd, maxOutputBytes })
  // A non-zero exit here means the path does not exist in this tree (added or
  // deleted relative to it), not a real git failure -- that is expected for most
  // files in a three-way comparison and must not surface as an error.
  if (result.exitCode !== 0) return { content: "", truncated: false, missing: true } satisfies FileContent
  return { content: result.text(), truncated: result.truncated, missing: false } satisfies FileContent
})

type FileStatsEntry = {
  additionsA: number
  deletionsA: number
  binaryA: boolean
  additionsB: number
  deletionsB: number
  binaryB: boolean
}

function mergeFileStats(statsA: readonly DiffStat[], statsB: readonly DiffStat[]) {
  const merged = new Map<string, FileStatsEntry>()
  for (const stat of statsA) {
    merged.set(stat.file, {
      additionsA: stat.additions,
      deletionsA: stat.deletions,
      binaryA: stat.binary,
      additionsB: 0,
      deletionsB: 0,
      binaryB: false,
    })
  }
  for (const stat of statsB) {
    const existing = merged.get(stat.file)
    if (existing) {
      existing.additionsB = stat.additions
      existing.deletionsB = stat.deletions
      existing.binaryB = stat.binary
    } else {
      merged.set(stat.file, {
        additionsA: 0,
        deletionsA: 0,
        binaryA: false,
        additionsB: stat.additions,
        deletionsB: stat.deletions,
        binaryB: stat.binary,
      })
    }
  }
  return merged
}

export function divergenceStatus(input: {
  readonly binary: boolean
  readonly inA: boolean
  readonly inB: boolean
  readonly differs: boolean
  readonly conflicted: boolean
}): DivergenceStatus {
  if (input.binary) return "binary"
  if (input.conflicted) return "diverging"
  if (input.inA && !input.inB) return "only_a"
  if (input.inB && !input.inA) return "only_b"
  if (!input.differs) return "identical"
  return "compatible"
}

// merge-tree exits 0 for a clean merge and 1 for a conflicted one, both with a tree on
// the first line; anything else is a failure the comparison survives without a merge.
function parseMergeTree(result: Git.Result): MergeCandidates | null {
  if (result.exitCode !== 0 && result.exitCode !== 1) return null
  const [tree, ...rest] = output(result).split(/\r?\n/)
  if (!tree) return null
  return { tree, conflicts: new Set(result.exitCode === 0 ? [] : conflictedPaths(rest)) }
}

type ComparisonInput = {
  readonly canonical: string
  readonly baseCommit: string
  readonly aCommit: string
  readonly bCommit: string
  /** Where each side's changes are measured from (`FinalizedResult.changesFrom`); the base when absent. */
  readonly aFrom?: string
  readonly bFrom?: string
}

type MergeCandidates = { readonly tree: string; readonly conflicts: ReadonlySet<string> }

// The merge is the costly part of reading one file's diff, and a battle's commits never change,
// so the reads after the file list reuse the list's merge. A miss, after a restart or once the
// oldest entries fall out, merges again.
const mergeCache = new Map<string, MergeCandidates>()
const MERGE_CACHE_SIZE = 32

/**
 * git's own verdict on where the two sides disagree. zdiff3 keeps the conflict blocks as small as
 * diff3 can make them and carries the base in the middle. A and B are merged as wrappers on the
 * frozen base so that base is the merge base. Equal trees need no merge: the merge is either side.
 */
const mergeCandidates = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  input: ComparisonInput,
  trees: { readonly a: string; readonly b: string },
) {
  if (trees.a === trees.b) return { tree: trees.a, conflicts: new Set<string>() } satisfies MergeCandidates
  const key = [root, input.baseCommit, input.aCommit, input.bCommit].join("\0")
  const cached = mergeCache.get(key)
  if (cached) return cached
  const a = yield* treeCommit(git, root, trees.a, input.baseCommit)
  const b = yield* treeCommit(git, root, trees.b, input.baseCommit)
  const result = yield* git.run(["-c", "merge.conflictStyle=zdiff3", "merge-tree", "--write-tree", a, b], {
    cwd: root,
    maxOutputBytes: 16 * 1024 * 1024,
  })
  if (result.truncated) {
    return yield* Effect.fail(
      new OperationError("merge_candidates", "Comparison merge metadata exceeds the output limit"),
    )
  }
  const merged = parseMergeTree(result)
  if (!merged) {
    const detail = result.stderr.toString("utf8").trim() || output(result) || "git merge-tree failed"
    return yield* Effect.fail(new OperationError("merge_candidates", detail))
  }
  mergeCache.set(key, merged)
  const oldest = mergeCache.keys().next().value
  if (mergeCache.size > MERGE_CACHE_SIZE && oldest !== undefined) mergeCache.delete(oldest)
  return merged
})

const readComparisonTrees = Effect.fnUntraced(function* (git: Git.Interface, root: string, input: ComparisonInput) {
  const [base, a, b] = yield* Effect.all([
    read(git, root, "read_base_tree", ["rev-parse", `${input.baseCommit}^{tree}`]),
    read(git, root, "read_a_tree", ["rev-parse", `${input.aCommit}^{tree}`]),
    read(git, root, "read_b_tree", ["rev-parse", `${input.bCommit}^{tree}`]),
  ])
  return { base, a, b }
})

/** The base and result trees a comparison names, without its file lists or patches. */
export const comparisonTrees = Effect.fn("ArenaGit.comparisonTrees")(function* (input: ComparisonInput) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_canonical_root")
  return yield* readComparisonTrees(git, root, input)
})

const readDiffMetadata = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  operation: string,
  args: string[],
) {
  const result = yield* run(git, root, operation, args, { maxOutputBytes: 16 * 1024 * 1024 })
  if (result.truncated) {
    return yield* Effect.fail(new OperationError(operation, "Comparison metadata exceeds the 16 MiB output limit"))
  }
  return output(result)
})

const numstat = (from: string, to: string, pathspec: string) => [
  "diff",
  "--no-ext-diff",
  "--no-renames",
  "--numstat",
  from,
  to,
  "--",
  pathspec,
]

/** Each side's numstat against where its changes start and against each other, over `pathspec`. */
const readComparisonStats = Effect.fnUntraced(function* (
  git: Git.Interface,
  root: string,
  input: ComparisonInput,
  pathspec: string,
) {
  const aFrom = input.aFrom ?? input.baseCommit
  const bFrom = input.bFrom ?? input.baseCommit
  const [aToB, baseToA, baseToB] = yield* Effect.all([
    readDiffMetadata(git, root, "read_comparison_stats", numstat(input.aCommit, input.bCommit, pathspec)),
    readDiffMetadata(git, root, "read_base_to_a_stats", numstat(aFrom, input.aCommit, pathspec)),
    readDiffMetadata(git, root, "read_base_to_b_stats", numstat(bFrom, input.bCommit, pathspec)),
  ])
  const statsA = parseStats(baseToA)
  const statsB = parseStats(baseToB)
  return {
    entries: mergeFileStats(statsA, statsB),
    inA: new Set(statsA.map((stat) => stat.file)),
    inB: new Set(statsB.map((stat) => stat.file)),
    differs: new Set(parseStats(aToB).map((stat) => stat.file)),
  } satisfies ComparisonStats
})

type ComparisonStats = {
  readonly entries: ReadonlyMap<string, FileStatsEntry>
  readonly inA: ReadonlySet<string>
  readonly inB: ReadonlySet<string>
  readonly differs: ReadonlySet<string>
}

function statusOf(stats: ComparisonStats, merge: MergeCandidates, file: string, entry: FileStatsEntry) {
  return divergenceStatus({
    binary: entry.binaryA || entry.binaryB,
    inA: stats.inA.has(file),
    inB: stats.inB.has(file),
    differs: stats.differs.has(file),
    conflicted: merge.conflicts.has(file),
  })
}

const listComparisonFiles = Effect.fnUntraced(function* (git: Git.Interface, root: string, input: ComparisonInput) {
  const [trees, stats] = yield* Effect.all([
    readComparisonTrees(git, root, input),
    readComparisonStats(git, root, input, "."),
  ])
  const merge = yield* mergeCandidates(git, root, input, trees)
  // Path order across both sides, so a file only B changed sits among A's rather than after them.
  const entries = Array.from(stats.entries.entries()).sort(([left], [right]) => byPath(left, right))
  const files = entries.map(
    ([file, entry]): ComparisonFile => ({
      file,
      binary: entry.binaryA || entry.binaryB,
      additionsA: entry.additionsA,
      deletionsA: entry.deletionsA,
      additionsB: entry.additionsB,
      deletionsB: entry.deletionsB,
      status: statusOf(stats, merge, file, entry),
    }),
  )
  return { trees, stats, entries, files }
})

function byPath(left: string, right: string) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

// The comparison reads that share `comparisonSlot` time their Git work inside it, not the wait for
// it: at a battle's end the Changes list, its first file and the difference summary queue for the
// slot together, and a summary that counted its wait could run out of time before its own Git
// started. The wait plus the work has its own, longer bound. The Changes list and a file's diff
// answer an HTTP request, which the engine's server drops after 60 s without a reply (`idleTimeout`
// in src/server/server.ts), so they fail first with a clear error; the summary runs in the background
// and gets longer. In `Effect.fn` order them deadline, slot, wait: later ones wrap earlier ones.
// The summary's own Git gets 30 s, the rest 15 s: on slow Windows disks its file list and three
// patches took longer than 15 s, and the summary failed. No more than 30 s, because the Changes list
// queues behind it within its 55 s.
const workDeadline = (seconds: number) =>
  Effect.timeoutOrElse({
    duration: `${seconds} seconds` as const,
    orElse: () =>
      Effect.fail(new OperationError("compare", `Battle comparison exceeded the ${seconds} second time limit`)),
  })

const comparisonDeadline = workDeadline(15)

const comparisonWaitDeadline = (duration: `${number} seconds`) =>
  Effect.timeoutOrElse({
    duration,
    orElse: () =>
      Effect.fail(
        new OperationError(
          "compare",
          `Battle comparison exceeded ${duration}, including the wait for earlier comparisons`,
        ),
      ),
  })

/** The files the Changes list names, with git's status for each pair and no contents. */
export const comparisonFiles = Effect.fn("ArenaGit.comparisonFiles")(
  function* (input: ComparisonInput) {
    const git = yield* Git.Service
    const root = yield* readRoot(git, input.canonical, "find_canonical_root")
    const { trees, files } = yield* listComparisonFiles(git, root, input)
    return { baseTree: trees.base, aTree: trees.a, bTree: trees.b, files } satisfies ComparisonFiles
  },
  comparisonDeadline,
  comparisonSlot.withPermits(1),
  comparisonWaitDeadline("55 seconds"),
)

/**
 * The file list plus the three patches the difference summary reads. A binary file shows as
 * "Binary files … differ": the summary never reads its contents, and with `--binary` git printed all
 * of them (hundreds of MB for a large media file) even though the output cap kept only the first
 * part, which took the summary past its time limit.
 */
export const compare = Effect.fn("ArenaGit.compare")(
  function* (input: ComparisonInput & { readonly maxOutputBytes?: number }) {
    const git = yield* Git.Service
    const root = yield* readRoot(git, input.canonical, "find_canonical_root")
    const patch = (operation: string, from: string, to: string) =>
      run(git, root, operation, ["diff", "--no-ext-diff", "--no-renames", from, to, "--", "."], {
        maxOutputBytes: input.maxOutputBytes ?? 10 * 1024 * 1024,
      })
    const [list, baseToA, baseToB, aToB] = yield* Effect.all([
      listComparisonFiles(git, root, input),
      patch("read_base_to_a_patch", input.aFrom ?? input.baseCommit, input.aCommit),
      patch("read_base_to_b_patch", input.bFrom ?? input.baseCommit, input.bCommit),
      patch("read_comparison_patch", input.aCommit, input.bCommit),
    ])
    const { trees, stats, entries, files } = list
    return {
      baseTree: trees.base,
      aTree: trees.a,
      bTree: trees.b,
      files,
      baseToA: baseToA.text(),
      baseToATruncated: baseToA.truncated,
      baseToB: baseToB.text(),
      baseToBTruncated: baseToB.truncated,
      patch: aToB.text(),
      truncated: aToB.truncated,
      fileFacts: entries.map(([file, entry]) => ({
        file,
        ...entry,
        changedA: stats.inA.has(file),
        changedB: stats.inB.has(file),
        sameResult: !stats.differs.has(file),
      })),
    } satisfies ComparisonEvidence
  },
  workDeadline(30),
  comparisonSlot.withPermits(1),
  comparisonWaitDeadline("90 seconds"),
)

/**
 * The files that differ between an earlier turn's base and a later one's: what the chat changed in
 * between, which is in the later base and is neither contestant's work in that turn.
 */
export const changedBetweenBases = Effect.fn("ArenaGit.changedBetweenBases")(function* (input: {
  readonly canonical: string
  readonly from: string
  readonly to: string
}) {
  const git = yield* Git.Service
  const root = yield* readRoot(git, input.canonical, "find_canonical_root")
  return yield* changedPaths(git, root, input.from, input.to)
}, comparisonDeadline)

/**
 * One changed file's contents at the base and on each side, and git's merge of the two where both
 * touched it. Refuses a path neither side changed, so the read stays inside the battle's diff.
 */
export const readComparisonFile = Effect.fn("ArenaGit.readComparisonFile")(
  function* (input: ComparisonInput & { readonly file: string }) {
    const git = yield* Git.Service
    const root = yield* readRoot(git, input.canonical, "find_canonical_root")
    const [trees, stats] = yield* Effect.all([
      readComparisonTrees(git, root, input),
      readComparisonStats(git, root, input, `:(literal)${input.file}`),
    ])
    const entry = stats.entries.get(input.file)
    if (!entry) {
      return yield* Effect.fail(
        new OperationError("read_comparison_file", `Neither contestant changed ${input.file}`, [input.file]),
      )
    }
    const merge = yield* mergeCandidates(git, root, input, trees)
    const file = input.file
    const status = statusOf(stats, merge, file, entry)
    if (entry.binaryA || entry.binaryB) {
      return {
        file: { file, binary: true, ...entry },
        divergence: { file, status },
      } satisfies ComparisonFileDiff
    }
    const [base, a, b] = yield* Effect.all([
      readBlob(git, root, trees.base, file, MAX_BLOB_READ_BYTES),
      readBlob(git, root, trees.a, file, MAX_BLOB_READ_BYTES),
      readBlob(git, root, trees.b, file, MAX_BLOB_READ_BYTES),
    ])
    if (
      base.content.length <= MAX_WHOLE_FILE_BYTES &&
      a.content.length <= MAX_WHOLE_FILE_BYTES &&
      b.content.length <= MAX_WHOLE_FILE_BYTES
    ) {
      // The merged text is only worth sending where the two sides both touched the
      // file: elsewhere it equals one side's content, which the viewer already has.
      const wantsMerged = status === "compatible" || status === "diverging"
      const mergedBlob = wantsMerged ? yield* readBlob(git, root, merge.tree, file, MAX_MERGED_FILE_BYTES + 1) : null
      const mergedFits =
        mergedBlob && !mergedBlob.missing && !mergedBlob.truncated && mergedBlob.content.length <= MAX_MERGED_FILE_BYTES
      return {
        file: { file, binary: false, ...entry, base, a, b },
        divergence: { file, status, ...(mergedFits ? { merged: mergedBlob } : {}) },
      } satisfies ComparisonFileDiff
    }
    // The view has one original, the base, so contents and hunks stay base-relative even for a side
    // measured from an older commit; only the list's counts and statuses use that commit.
    const hunks = (operation: string, to: string) =>
      run(
        git,
        root,
        operation,
        ["diff", "--no-ext-diff", "--no-renames", "--unified=0", input.baseCommit, to, "--", `:(literal)${file}`],
        { maxOutputBytes: 16 * 1024 * 1024 },
      )
    const [patchA, patchB] = yield* Effect.all([
      hunks("read_file_hunks_a", input.aCommit),
      hunks("read_file_hunks_b", input.bCommit),
    ])
    // These reads include changed lines, so a generated file can exhaust the cap.
    // Incomplete hunk positions cannot align windows safely. Reuse the bounded-head
    // fallback and mark every present side partial instead of failing the comparison.
    const incomplete = patchA.truncated || patchB.truncated
    const windowed = windowFile({
      base: { ...base, truncated: base.truncated || (incomplete && !base.missing) },
      a: { ...a, truncated: a.truncated || (incomplete && !a.missing) },
      b: { ...b, truncated: b.truncated || (incomplete && !b.missing) },
      hunksA: incomplete ? [] : parseHunks(patchA.text()),
      hunksB: incomplete ? [] : parseHunks(patchB.text()),
    })
    return {
      file: { file, binary: false, ...entry, ...windowed },
      divergence: { file, status },
    } satisfies ComparisonFileDiff
  },
  comparisonDeadline,
  comparisonSlot.withPermits(1),
  comparisonWaitDeadline("55 seconds"),
)

export * as ArenaGit from "./git"
