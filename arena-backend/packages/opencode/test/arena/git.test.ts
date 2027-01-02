import { $ } from "bun"
import { describe, expect, spyOn } from "bun:test"
import fs from "fs/promises"
import * as nodeFs from "fs/promises"
import path from "path"
import { pathToFileURL } from "node:url"
import { Cause, Effect, Exit, Layer, Logger } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import {
  applyFastForward,
  acceptWinnerConflicts,
  hasCherryPickInProgress,
  applyPromotionState,
  applySnapshot,
  attachSideBranch,
  battleRefs,
  compare,
  comparisonFiles,
  containsCommit,
  diffHostRefs,
  FilesInUseError,
  finalize,
  OperationError,
  preparePromotion,
  PublicEditsAtRiskError,
  prepareSideBranch,
  readComparisonFile,
  recoverFailedPromotion,
  refLabel,
  refreshAttachedSide,
  removeBrokenPrivateRefs,
  repositoryKey,
  resetSideBranch,
  restorePublicChanges,
  selectResult,
  sideBranchName,
  snapshotBase,
  snapshotHostRefs,
  resultPatch,
  syncContestantState,
  type SyncedContestantState,
  type VerifyContestantStateInput,
  verifyContestantState,
  finishPublicRestore,
  finishWinnerPromotion,
  importResultRef,
  importWinnerRef,
  inspectCanonical,
  mirrorCanonicalRefs,
  inspectBranchTarget,
  observeWinnerRefs,
  reportCheckoutMove,
  type CheckoutMove,
  repositoryOperation,
  writeWinnerRefs,
  holdWinnerRefs,
  editsFingerprint,
  prepareContestantState,
  promoteWinnerState,
  publicEditsAtRiskMessage,
  TRUNK_CONFLICT_OPERATION,
  unrecoverablePublicEdits,
  unresolvedConflictPaths,
} from "../../src/arena/git"
import {
  clearPushReceipt,
  contestantGitEnvironment,
  originTarget,
  publishWinner,
  readPushProposal,
  requestedWinnerPr,
} from "../../src/arena/winner-push"
import { decideRef, type BranchAction } from "../../src/arena/branch-review"
import { prepareEvidence } from "../../src/arena/comparison-evidence"
import * as processes from "../../src/arena/process-directories"
import { ArenaGitCorruption } from "../../src/arena/git-corruption"
import { Git } from "../../src/git"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Git.node])))

const scopedTmpdir = (options?: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const finderMetadata = Buffer.from([0, 0, 0, 1, 66, 117, 100, 49, 255])

/** Collects each log line's message and its fields as one string. */
const collectLogs = () => {
  const logs: string[] = []
  const layer = Logger.layer([Logger.make(({ message }) => void logs.push(JSON.stringify(message)))])
  return { logs, layer }
}

/**
 * A battle whose base holds untracked public files and a committed `config.local`, and whose
 * contestant writes a `.gitignore` that hides all of them, deletes `old.log`, and adds `winner.txt`.
 */
const newlyIgnoredBattle = Effect.gen(function* () {
  const canonical = yield* scopedTmpdir({ git: true })
  const candidate = yield* scopedTmpdir()
  // A global excludes file commonly lists .DS_Store; this case is a checkout without one.
  yield* Effect.promise(() => $`git config core.excludesFile /dev/null`.cwd(canonical.path).quiet())
  yield* Effect.promise(() => fs.writeFile(`${canonical.path}/config.local`, "developer config\n"))
  yield* Effect.promise(() => $`git add config.local && git commit -m config`.cwd(canonical.path).quiet())
  yield* Effect.promise(() => fs.writeFile(`${canonical.path}/.DS_Store`, finderMetadata))
  yield* Effect.promise(() => fs.mkdir(`${canonical.path}/local`))
  yield* Effect.promise(() => fs.writeFile(`${canonical.path}/local/notes.txt`, "developer notes\n"))
  yield* Effect.promise(() => fs.writeFile(`${canonical.path}/old.log`, "stale\n"))
  const base = yield* snapshotBase({ canonical: canonical.path })
  expect(base.clean).toBe(false)
  yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base.frozenHead}`.cwd(canonical.path).quiet())
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
      Effect.ignore,
    ),
  )
  yield* prepareContestantState({
    worktree: candidate.path,
    frozenHead: base.frozenHead,
    indexTree: base.indexTree,
    workingTree: base.baseTree,
  })
  yield* Effect.promise(() => fs.writeFile(`${candidate.path}/.gitignore`, ".DS_Store\nlocal/\n*.log\nconfig.local\n"))
  yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n"))
  yield* Effect.promise(() => fs.rm(`${candidate.path}/old.log`))
  return { canonical, candidate, base }
})

/** A repository with one commit of `files`, created inside `parent` at `name` and not added to it. */
const embeddedRepository = (parent: string, name: string, files: Record<string, string>) =>
  Effect.promise(async () => {
    const directory = `${parent}/${name}`
    await fs.mkdir(directory)
    await $`git init -q`.cwd(directory).quiet()
    for (const [file, content] of Object.entries(files)) await fs.writeFile(`${directory}/${file}`, content, "utf8")
    await $`git add -A && git commit -q -m ${name}`.cwd(directory).quiet()
    return directory
  })

/** A battle whose checkout holds the untracked embedded repository `nested`, set up in a contestant. */
const embeddedRepositoryBattle = Effect.gen(function* () {
  const canonical = yield* scopedTmpdir({ git: true })
  const candidate = yield* scopedTmpdir()
  const nested = yield* embeddedRepository(canonical.path, "nested", { "nested.txt": "nested\n" })
  const base = yield* snapshotBase({ canonical: canonical.path })
  expect(base.clean).toBe(false)
  yield* Effect.promise(() =>
    $`git worktree add --detach ${candidate.path} ${base.frozenHead}`.cwd(canonical.path).quiet(),
  )
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
      Effect.ignore,
    ),
  )
  yield* prepareContestantState({
    worktree: candidate.path,
    frozenHead: base.frozenHead,
    indexTree: base.indexTree,
    workingTree: base.baseTree,
  })
  return { canonical, candidate, base, nested }
})

const expectNewlyIgnoredFilesKept = (root: string) =>
  Effect.promise(async () => {
    expect(await fs.readFile(`${root}/.DS_Store`)).toEqual(finderMetadata)
    expect(await fs.readFile(`${root}/local/notes.txt`, "utf8")).toBe("developer notes\n")
    expect(await fs.readFile(`${root}/config.local`, "utf8")).toBe("developer config\n")
    expect(await fs.readFile(`${root}/winner.txt`, "utf8")).toBe("winner\n")
    expect(await fs.access(`${root}/old.log`).then(() => true, () => false)).toBe(false)
  })

for (const scenario of [
  {
    name: "executable script",
    mode: 0o755,
    gitMode: "100755",
    staged: "developer",
    working: "developer",
    index: "#!/bin/sh\necho developer\n",
    command: "./run [qa].sh",
  },
  {
    name: "non-executable script",
    mode: 0o644,
    gitMode: "100644",
    staged: "developer",
    working: "developer",
    index: "#!/bin/sh\necho developer\n",
    command: "sh",
  },
  {
    name: "additional developer edit",
    mode: 0o755,
    gitMode: "100755",
    staged: "developer",
    working: "working",
    index: "#!/bin/sh\necho developer\n",
    command: "./run [qa].sh",
  },
  {
    name: "distinct staged and working copies",
    mode: 0o755,
    gitMode: "100755",
    staged: "staged",
    working: "working",
    index: "#!/bin/sh\n<<<<<<< ours\necho staged\n=======\necho winner\n>>>>>>> theirs\n",
    command: "./run [qa].sh",
  },
]) {
  it.live(`ArenaGit preserves file mode for a conflict with ${scenario.name}`, () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const script = "run [qa].sh"
      const filename = `${canonical.path}/${script}`
      yield* Effect.promise(() => fs.writeFile(filename, "#!/bin/sh\necho base\n", { mode: scenario.mode }))
      yield* Effect.promise(() => $`git add .`.cwd(canonical.path).quiet())
      // A Windows file has no mode bits, so Git for Windows takes the executable bit from the index.
      if (process.platform === "win32" && scenario.gitMode === "100755") {
        yield* Effect.promise(() =>
          $`git --literal-pathspecs update-index --chmod=+x -- ${script}`.cwd(canonical.path).quiet(),
        )
      }
      yield* Effect.promise(() => $`git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      const cleanup = Effect.promise(() =>
        $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
      ).pipe(Effect.ignore)
      yield* Effect.addFinalizer(() => cleanup)
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/${script}`, "#!/bin/sh\necho winner\n"))
      yield* Effect.promise(() => $`git commit -am winner`.cwd(candidate.path).quiet())
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/mode/a",
      })
      yield* Effect.promise(() => fs.writeFile(filename, "#!/bin/sh\necho developer\n"))
      yield* Effect.promise(() => $`git commit -am developer`.cwd(canonical.path).quiet())
      const currentHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(filename, `#!/bin/sh\necho ${scenario.staged}\n`))
      yield* Effect.promise(() => $`git --literal-pathspecs add -- ${script}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(filename, `#!/bin/sh\necho ${scenario.working}\n`))
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "combine", start: frozenHead, agent: result.rawHead },
        safetyRef: "refs/battles/mode/safety",
      })
      expect(promoted.conflicts).toEqual([script])
      expect(yield* Effect.promise(() => fs.readFile(filename, "utf8"))).toBe(
        `#!/bin/sh\n<<<<<<< ours\necho ${scenario.working}\n=======\necho winner\n>>>>>>> theirs\n`,
      )
      if (process.platform !== "win32") {
        expect((yield* Effect.promise(() => fs.stat(filename))).mode & 0o777).toBe(scenario.mode)
      }
      const index = (yield* Effect.promise(() =>
        $`git --literal-pathspecs ls-files --stage -- ${script}`.cwd(canonical.path).quiet().text(),
      )).trim()
      expect(index.split(" ")[0]).toBe(scenario.gitMode)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(
        currentHead,
      )
      expect(yield* Effect.promise(() => $`git show ${`:${script}`}`.cwd(canonical.path).quiet().text())).toBe(
        scenario.index,
      )
      yield* Effect.promise(() => fs.writeFile(filename, "#!/bin/sh\necho resolved\n"))
      const command = process.platform === "win32" ? "sh" : scenario.command
      expect((yield* Effect.promise(() => $`${command} ${script}`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "resolved",
      )
    }),
  )
}

/**
 * Real Git, except that the result snapshot's `add -A` fails as it does when a process the
 * contestant left running deletes a file between Git listing it and reading it: the file is gone,
 * and Git reports the one it lost. `failures` is how many snapshot attempts lose a file.
 */
const vanishingFileGit = (input: { readonly worktree: string; readonly file: string; readonly failures: number }) =>
  Effect.gen(function* () {
    const real = yield* Git.Service
    const state = { attempts: 0 }
    const layer = Layer.succeed(
      Git.Service,
      Git.Service.of({
        ...real,
        run: (args, opts) => {
          if (args[0] !== "add" || args[1] !== "-A" || opts.cwd !== input.worktree) return real.run(args, opts)
          state.attempts++
          if (state.attempts > input.failures) return real.run(args, opts)
          return Effect.promise(async () => {
            await fs.writeFile(path.join(input.worktree, input.file), "partial download")
            await fs.rm(path.join(input.worktree, input.file))
            const stderr = Buffer.from(`fatal: unable to stat '${input.file}': No such file or directory\n`)
            return { exitCode: 128, stdout: Buffer.alloc(0), stderr, text: () => "", truncated: false }
          })
        },
      }),
    )
    return { layer, state }
  })

/** What Git prints when another program ends it after its warnings: no `error:` or `fatal:` line. */
const LINE_ENDING_WARNING =
  "warning: in the working copy of 'build.txt', LF will be replaced by CRLF the next time Git touches it"

/** Real Git, except that a save's own runs of `command` end with only `stderr` when `fails` says so. */
const failingSnapshotGit = (input: {
  readonly worktree: string
  readonly command: "add" | "write-tree" | "check-ignore"
  readonly stderr: string
  readonly unfinished?: true
  readonly fails: (attempt: number) => boolean
}) =>
  Effect.gen(function* () {
    const real = yield* Git.Service
    const state = { attempts: 0 }
    const git: Git.Interface = {
      ...real,
      run: (args, opts) => {
        // The contestant's own index is not the save's.
        const saving = args[0] === "check-ignore" || opts.env?.GIT_INDEX_FILE !== undefined
        if (args[0] !== input.command || opts.cwd !== input.worktree || !saving) return real.run(args, opts)
        if (!input.fails(++state.attempts)) return real.run(args, opts)
        const stderr = Buffer.from(`${input.stderr}\n`)
        const { unfinished } = input
        return Effect.succeed({
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr,
          text: () => "",
          truncated: false,
          unfinished,
        })
      },
    }
    return { git, state }
  })

/** Real Git, with the arguments of every call it gets. */
const recordingGit = Effect.gen(function* () {
  const real = yield* Git.Service
  const calls: string[][] = []
  const git: Git.Interface = {
    ...real,
    run: (args, opts) => {
      calls.push(args)
      return real.run(args, opts)
    },
  }
  return { git, calls }
})

/** Whether a Git call looks for untracked files, which is slow in a big project. */
const looksForNewFiles = (args: readonly string[]) =>
  (args[0] === "status" && !args.includes("--untracked-files=no")) ||
  args.includes("--others") ||
  (args[0] === "add" && args[1] === "-A")

describe("ArenaGit", () => {
  // A save writes two trees, the staged changes and all of them. Each one fails once here.
  for (const [command, attempts] of [
    ["add", 2],
    ["write-tree", 4],
  ] as const)
    it.live(`saves a result again when git ${command} stopped without giving a reason`, () =>
      Effect.gen(function* () {
        const { path: cwd } = yield* scopedTmpdir({ git: true })
        const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text())).trim()
        yield* Effect.promise(() => fs.writeFile(path.join(cwd, "answer.txt"), "contestant answer"))
        const { git, state } = yield* failingSnapshotGit({
          worktree: cwd,
          command,
          stderr: LINE_ENDING_WARNING,
          fails: (attempt) => attempt % 2 === 1,
        })
        const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/no-reason/a" }).pipe(
          Effect.provideService(Git.Service, git),
        )
        expect(state.attempts).toBe(attempts)
        const answer = yield* Effect.promise(() =>
          $`git show ${result.finalCommit + ":answer.txt"}`.cwd(cwd).quiet().text(),
        )
        expect(answer).toBe("contestant answer")
      }),
    )

  for (const deleted of ["files", "git data", "files while they are read"] as const)
    it.live(`never saves the project around a side as its result: ${deleted} deleted`, () =>
      Effect.gen(function* () {
        const { path: project } = yield* scopedTmpdir({ git: true })
        const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(project).quiet().text())).trim()
        const side = path.join(project, ".agent-duel", "side")
        yield* Effect.promise(() => $`git worktree add --detach ${side} ${baseSHA}`.cwd(project).quiet())
        yield* Effect.promise(() => fs.writeFile(path.join(project, "developer.txt"), "developer"))
        const empty = async () => {
          for (const name of await fs.readdir(side)) await fs.rm(path.join(side, name), { recursive: true })
        }
        if (deleted === "files") yield* Effect.promise(empty)
        if (deleted === "git data") {
          yield* Effect.promise(() => fs.rm(path.join(project, ".git", "worktrees"), { recursive: true }))
        }
        const git = yield* Git.Service
        const emptying: Git.Interface = {
          ...git,
          run: (args, options) =>
            args.includes("write-tree")
              ? git.run(args, options).pipe(Effect.tap(Effect.promise(empty)))
              : git.run(args, options),
        }
        const exit = yield* finalize({
          worktree: side,
          baseSHA,
          canonical: project,
          permanentRef: "refs/battles/deleted/a",
        }).pipe(Effect.provideService(Git.Service, deleted === "files while they are read" ? emptying : git), Effect.exit)
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain("This side’s files were deleted.")
        const refs = yield* Effect.promise(() => $`git for-each-ref refs/battles`.cwd(project).quiet().text())
        expect(refs).toBe("")
      }),
    )

  // `kill -9` has no Windows equivalent the filter could run.
  ;(process.platform === "win32" ? it.live.skip : it.live)("saves a result again when Git is ended partway", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text())).trim()
      const kills = path.join(cwd, ".git", "kills")
      const filter = path.join(cwd, ".git", "kill-git.sh")
      // Git runs this on answer.txt, and it ends that Git as often as `kills` says.
      const script = `#!/bin/sh\nleft=$(cat "${kills}")\n[ "$left" = 0 ] && exec cat\necho $((left - 1)) > "${kills}"\nkill -9 $PPID\n`
      yield* Effect.promise(async () => {
        await fs.writeFile(filter, script, { mode: 0o755 })
        await $`git config filter.kill.clean .git/kill-git.sh`.cwd(cwd).quiet()
        await fs.writeFile(path.join(cwd, ".git", "info", "attributes"), "answer.txt filter=kill\n")
        await fs.writeFile(path.join(cwd, "answer.txt"), "contestant answer")
      })
      const save = (times: number) =>
        Effect.promise(() => fs.writeFile(kills, `${times}`)).pipe(
          Effect.andThen(finalize({ worktree: cwd, baseSHA, permanentRef: `refs/battles/killed/${times}` })),
        )
      const exit = yield* save(3).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) throw new Error("The save should have failed")
      expect((Cause.squash(exit.cause) as Error).message).toEndWith("\ngit add did not finish (stage_snapshot)")
      const result = yield* save(1)
      const answer = yield* Effect.promise(() =>
        $`git show ${result.finalCommit + ":answer.txt"}`.cwd(cwd).quiet().text(),
      )
      expect(answer).toBe("contestant answer")
    }),
  )

  it.live("leaves out an embedded repository's ignored files when Git is ended while it checks them", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text())).trim()
      const nested = path.join(cwd, "nested")
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(cwd, ".gitignore"), "*.log\n")
        await $`git init -q ${nested}`.quiet()
        await fs.writeFile(path.join(nested, "kept.txt"), "kept")
        await fs.writeFile(path.join(nested, "ignored.log"), "ignored")
      })
      const { git, state } = yield* failingSnapshotGit({
        worktree: cwd,
        command: "check-ignore",
        stderr: "",
        unfinished: true,
        fails: (attempt) => attempt === 1,
      })
      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/embedded-ended/a" }).pipe(
        Effect.provideService(Git.Service, git),
      )
      const saved = yield* Effect.promise(() =>
        $`git ls-tree -r --name-only ${result.finalCommit} nested`.cwd(cwd).quiet().text(),
      )
      expect(saved.trim()).toBe("nested/kept.txt")
      expect(state.attempts).toBe(2)
    }),
  )

  it.live("names the Git command and its exit code when Git gave no reason", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text())).trim()
      const failed = (stderr: string) =>
        Effect.gen(function* () {
          const { git, state } = yield* failingSnapshotGit({
            worktree: cwd,
            command: "add",
            stderr,
            fails: () => true,
          })
          const exit = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/named/a" }).pipe(
            Effect.provideService(Git.Service, git),
            Effect.exit,
          )
          if (Exit.isSuccess(exit)) throw new Error("The save should have failed")
          return { attempts: state.attempts, message: (Cause.squash(exit.cause) as Error).message }
        })
      expect(yield* failed(LINE_ENDING_WARNING)).toEqual({
        attempts: 3,
        message: `${LINE_ENDING_WARNING}\ngit add failed with exit code 1 (stage_snapshot)`,
      })
      // Git's own reason stands as it is, and trying again would only fail the same way.
      const reason = `${LINE_ENDING_WARNING}\nerror: insufficient permission for adding an object to repository database`
      expect(yield* failed(reason)).toEqual({ attempts: 1, message: reason })
    }),
  )

  const permissionTest = process.platform === "win32" || process.getuid?.() === 0 ? it.live.skip : it.live
  permissionTest("can inspect a checkout whose Git exclude file is read-only", () =>
    Effect.gen(function* () {
      const { path: root } = yield* scopedTmpdir({ git: true })
      const exclude = path.join(root, ".git", "info", "exclude")
      yield* Effect.promise(async () => {
        await fs.writeFile(exclude, "my-cache\n")
        await fs.mkdir(path.join(root, ".agent-duel"))
        await fs.writeFile(path.join(root, ".agent-duel", "private.txt"), "private")
        await fs.chmod(exclude, 0o444)
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.chmod(exclude, 0o644)))
      const inspection = yield* inspectCanonical(root)
      expect(inspection.head).toBe((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(root).quiet().text())).trim())
      expect(yield* Effect.promise(() => fs.readFile(exclude, "utf8"))).toBe("my-cache\n")
      const snapshot = yield* Effect.exit(snapshotBase({ canonical: root }))
      expect(Exit.isFailure(snapshot)).toBe(true)
      if (Exit.isFailure(snapshot)) expect(Cause.squash(snapshot.cause)).toMatchObject({ operation: "exclude_local_state" })
    }),
  )

  it.live("ignores Arena state before the first scan in a fresh or linked checkout", () =>
    Effect.gen(function* () {
      const checkout = yield* scopedTmpdir({ git: true })
      const linked = yield* scopedTmpdir()
      const exclude = path.join(checkout.path, ".git", "info", "exclude")
      yield* Effect.promise(() => fs.writeFile(exclude, "personal-cache"))
      yield* Effect.promise(() => $`git worktree add --detach ${linked.path} HEAD`.cwd(checkout.path).quiet())
      yield* inspectCanonical(linked.path)
      expect(yield* Effect.promise(() => fs.readdir(linked.path))).not.toContain(".agent-duel")
      const ignored = yield* Effect.promise(() =>
        $`git check-ignore -- .agent-duel/probe`.cwd(linked.path).quiet().nothrow(),
      )
      expect(ignored.exitCode).toBe(0)

      // A previous launch may have created state without finishing setup.
      yield* Effect.promise(() => fs.writeFile(exclude, "personal-cache"))
      yield* Effect.promise(() => fs.mkdir(path.join(checkout.path, ".agent-duel")))
      yield* Effect.promise(() => fs.writeFile(path.join(checkout.path, ".agent-duel", "private.txt"), "private"))
      const base = yield* snapshotBase({ canonical: checkout.path })
      expect(base.clean).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(exclude, "utf8"))).toBe("personal-cache\n/.agent-duel/\n")
      yield* inspectCanonical(checkout.path)
      expect(yield* Effect.promise(() => fs.readFile(exclude, "utf8"))).toBe("personal-cache\n/.agent-duel/\n")
    }),
  )

  const windows = process.platform === "win32"
  // Root reads every file whatever its mode.
  const unreadableTest = process.getuid?.() === 0 ? it.live.skip : it.live
  // Where the test needs a mode, a symlink or a name that Windows does not have.
  const unreadableModeTest = windows ? it.live.skip : unreadableTest
  const windowsTest = windows ? it.live : it.live.skip
  const git = (cwd: string, ...args: string[]) =>
    Effect.promise(() => $`git ${args}`.cwd(cwd).quiet().text()).pipe(Effect.map((text) => text.trim()))
  /**
   * Leave `mode` for one test. The directory cannot be deleted afterwards without the rest. Windows has no
   * modes, so there everyone is denied reading it: with 0 a folder and all in it, else only its listing.
   */
  const lock = (target: string, mode: number, restored = 0o755) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        if (!windows) return fs.chmod(target, mode)
        const rights = !(await fs.stat(target)).isDirectory() ? "(R)" : mode === 0 ? "(OI)(CI)(F)" : "(RD)"
        await $`icacls ${target} /deny ${`*S-1-1-0:${rights}`}`.quiet()
      }),
      () =>
        Effect.promise(async () => {
          if (!windows) return fs.chmod(target, restored)
          await $`icacls ${target} /remove:d ${"*S-1-1-0"}`.quiet()
        }).pipe(Effect.ignore),
    )
  /** Another program has `target` open and shares it with nobody, until `release` or for `ms`. */
  const hold = (target: string, ms?: number) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const wait = ms === undefined ? "[Console]::In.ReadLine() | Out-Null" : `Start-Sleep -Milliseconds ${ms}`
        const script = `$h=[IO.File]::Open('${target}','Open','ReadWrite','None'); 'held'; ${wait}; $h.Close()`
        const program = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", script], {
          stdin: "pipe",
          stdout: "pipe",
        })
        await program.stdout.getReader().read()
        const release = async () => {
          program.stdin.end("\n")
          await program.exited
        }
        return { release }
      }),
      ({ release }) => Effect.promise(release).pipe(Effect.ignore),
    )

  unreadableTest("saves a result without the files its side made unreadable", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      yield* embeddedRepository(cwd, "nested", { "kept.txt": "kept", "locked.txt": "locked" })
      const write = (file: string, content: string) =>
        Effect.promise(async () => {
          await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true })
          await fs.writeFile(path.join(cwd, file), content)
        })
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      yield* write("answer.txt", "contestant answer")
      yield* write("tmp/locked.json", "locked")
      const quoted = windows ? "tmp/a 'quoted' name.json" : "tmp/a 'quoted'\nname.json"
      yield* write(quoted, "locked")
      yield* write("closed/inside.txt", "inside")
      // Listed, but nothing in it can be opened: Git stops on it as it does on an unreadable file.
      yield* write("listed/inside.txt", "inside")
      yield* lock(path.join(cwd, "tmp/locked.json"), 0)
      yield* lock(path.join(cwd, quoted), 0)
      yield* lock(path.join(cwd, "nested/locked.txt"), 0)
      yield* lock(path.join(cwd, "closed"), 0)
      yield* lock(path.join(cwd, "listed"), windows ? 0 : 0o444)

      const { logs, layer } = collectLogs()
      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/unreadable/a" }).pipe(
        Effect.provide(layer),
      )

      expect(yield* git(cwd, "diff", "--name-status", baseSHA, result.finalCommit)).toBe(
        "A\tanswer.txt\nA\tnested/kept.txt",
      )
      const named = logs.join("\n")
      const listed = windows ? "listed" : "listed/inside.txt"
      for (const name of ["tmp/locked.json", "name.json", "nested/locked.txt", "closed", listed]) {
        expect(named).toContain(name)
      }
      // The developer's own checkout is not a contestant's: leaving a file out there would hide it.
      expect(Exit.isFailure(yield* Effect.exit(snapshotBase({ canonical: cwd })))).toBe(true)
    }),
  )

  unreadableTest("keeps the last version of a base file its side made unreadable", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const developer = (file: string) => path.join(canonical.path, file)
      const side = (file: string) => path.join(candidate.path, file)
      const tracked = ["edited.txt", "staged.txt", "closed/tracked.txt", "listed/tracked.txt"]
      const untracked = ["untracked.txt", "closed/untracked.txt", "searched/untracked.txt", "ignored.txt"]
      yield* Effect.promise(async () => {
        for (const directory of ["closed", "listed", "searched"]) await fs.mkdir(developer(directory))
        for (const file of tracked) await fs.writeFile(developer(file), "base\n")
        await $`git add -A && git commit -qm files`.cwd(canonical.path).quiet()
        for (const file of untracked) await fs.writeFile(developer(file), "base\n")
      })
      const base = yield* snapshotBase({ canonical: canonical.path })
      yield* git(canonical.path, "worktree", "add", "--detach", candidate.path, base.frozenHead)
      yield* prepareContestantState({
        worktree: candidate.path,
        frozenHead: base.frozenHead,
        indexTree: base.indexTree,
        workingTree: base.baseTree,
      })
      yield* Effect.promise(async () => {
        await fs.writeFile(side("winner.txt"), "winner\n")
        await fs.writeFile(side(".gitignore"), "ignored.txt\n")
        for (const file of ["edited.txt", "untracked.txt", "ignored.txt"]) await fs.writeFile(side(file), "edited\n")
        await fs.writeFile(side("staged.txt"), "staged\n")
      })
      yield* git(candidate.path, "add", "staged.txt")
      for (const file of ["edited.txt", "staged.txt", "untracked.txt", "ignored.txt"]) yield* lock(side(file), 0)
      yield* lock(side("closed"), 0)
      yield* lock(side("listed"), windows ? 0 : 0o444)
      yield* lock(side("searched"), 0o111)

      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/unreadable-base/a",
      })
      // No file reads as deleted: the vote would take it from the developer's checkout.
      expect(yield* git(canonical.path, "diff", "--name-status", base.baseCommit, winner.finalCommit)).toBe(
        "A\t.gitignore\nM\tstaged.txt\nA\twinner.txt",
      )
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseCommit,
        baseIndexTree: base.indexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/unreadable-base/public-safety",
      })
      expect(promoted.conflicts).toEqual([])
      for (const file of [...tracked, ...untracked]) {
        const content = yield* Effect.promise(() => fs.readFile(developer(file), "utf8"))
        expect([file, content]).toEqual([file, file === "staged.txt" ? "staged\n" : "base\n"])
      }
    }),
  )

  windowsTest("waits for a file another program holds open, and never leaves it out", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const write = (file: string, content: string) => Effect.promise(() => fs.writeFile(path.join(cwd, file), content))
      yield* write("answer.txt", "answer\n")
      yield* write("locked.txt", "locked\n")
      yield* write(".gitignore", ".env\n")
      yield* write(".env", "SECRET=1\n")
      yield* lock(path.join(cwd, "locked.txt"), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const save = (ref: string) => finalize({ worktree: cwd, baseSHA, permanentRef: `refs/battles/${ref}/a` })
      for (const file of ["answer.txt", ".gitignore"]) {
        const held = yield* hold(path.join(cwd, file))
        const refused = yield* Effect.flip(save("held"))
        expect(refused).toBeInstanceOf(FilesInUseError)
        expect((refused as FilesInUseError).paths).toEqual([file])
        yield* Effect.promise(held.release)
        // Let go while the save runs.
        yield* hold(path.join(cwd, file), 1_500)
        const saved = yield* save(`released-${file.replace(".", "")}`)
        expect(yield* git(cwd, "diff", "--name-only", baseSHA, saved.finalCommit)).toBe(".gitignore\nanswer.txt")
        expect(saved.leftOutPaths).toEqual(["locked.txt"])
      }
    }),
  )

  windowsTest("names the file another program holds open in a nested repository", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      yield* embeddedRepository(cwd, "nested", { "held.txt": "held", "kept.txt": "kept" })
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      yield* hold(path.join(cwd, "nested", "held.txt"))
      const refused = yield* Effect.flip(finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/nested/a" }))
      expect(refused).toBeInstanceOf(FilesInUseError)
      expect((refused as FilesInUseError).paths).toEqual(["nested/held.txt"])
    }),
  )

  // One locked file makes `add` fail. A closed folder alone only makes it warn.
  for (const locked of ["file.txt", "folder"])
    unreadableTest(`keeps the developer's unstaged edits when a side locks ${locked}`, () =>
      Effect.gen(function* () {
        const canonical = yield* scopedTmpdir({ git: true })
        const candidate = yield* scopedTmpdir()
        const files = locked === "folder" ? ["folder/one.txt", "folder/two.txt"] : ["file.txt", "two.txt"]
        const [edited, restaged] = files as [string, string]
        const deleted = locked === "folder" ? "folder/deleted.txt" : "deleted.txt"
        const write = (root: string, file: string, content: string) =>
          Effect.promise(async () => {
            await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
            await fs.writeFile(path.join(root, file), content)
          })
        const stage = (content: string) =>
          Effect.gen(function* () {
            for (const file of [...files, deleted]) yield* write(canonical.path, file, content)
            yield* git(canonical.path, "add", "-A")
          })
        yield* stage("committed\n")
        yield* git(canonical.path, "commit", "-qm", "files")
        yield* stage("staged\n")
        for (const file of files) yield* write(canonical.path, file, "unfinished work\n")
        // Deleted without staging it. The index still has it, and in a closed folder nobody can tell.
        yield* Effect.promise(() => fs.rm(path.join(canonical.path, deleted)))
        const base = yield* snapshotBase({ canonical: canonical.path })
        yield* git(canonical.path, "worktree", "add", "--detach", candidate.path, base.frozenHead)
        yield* prepareContestantState({
          worktree: candidate.path,
          frozenHead: base.frozenHead,
          indexTree: base.indexTree,
          workingTree: base.baseTree,
        })
        yield* write(candidate.path, "winner.txt", "winner\n")
        yield* write(candidate.path, restaged, "the side's work\n")
        yield* git(candidate.path, "add", restaged)
        yield* lock(path.join(candidate.path, locked), 0)
        if (locked === "file.txt") yield* lock(path.join(candidate.path, restaged), 0)

        const save = (ref: string, baseIndexTree?: string) =>
          finalize({
            worktree: candidate.path,
            baseSHA: base.baseCommit,
            frozenHead: base.frozenHead,
            ...(baseIndexTree ? { baseIndexTree } : {}),
            permanentRef: `refs/battles/${ref}/a`,
          })
        const winner = yield* save("unstaged-edits", base.indexTree)
        expect(yield* git(canonical.path, "diff", "--name-status", base.baseCommit, winner.finalCommit)).toBe(
          `M\t${restaged}\nA\twinner.txt`,
        )
        expect(winner.leftOutPaths).toContain(edited)
        // A tree the side's repository no longer has does not fail the save.
        const gone = yield* save("unstaged-edits-gone", "0123456789012345678901234567890123456789")
        expect(yield* git(canonical.path, "diff", "--name-status", base.baseCommit, gone.finalCommit)).toBe(
          "A\twinner.txt",
        )

        const promoted = yield* promoteWinnerState({
          canonical: canonical.path,
          frozenHead: base.frozenHead,
          baseWorkingTree: base.baseCommit,
          baseIndexTree: base.indexTree,
          resultCommit: winner.finalCommit,
          finalIndexTree: winner.finalIndexTree,
          safetyRef: "refs/battles/unstaged-edits/public-safety",
        })
        expect(promoted.conflicts).toEqual([])
        const read = (file: string) => Effect.promise(() => fs.readFile(path.join(canonical.path, file), "utf8"))
        expect(yield* read(edited)).toBe("unfinished work\n")
        expect(yield* read(restaged)).toBe("the side's work\n")
        expect(yield* git(canonical.path, "show", `:${edited}`)).toBe("staged")
        expect(yield* Effect.exit(Effect.tryPromise(() => fs.stat(path.join(canonical.path, deleted))))).toSatisfy(
          Exit.isFailure,
        )
      }),
    )

  unreadableTest("does not match a kept winner's worktree that holds something unreadable", () =>
    Effect.gen(function* () {
      const { candidate, base } = yield* newlyIgnoredBattle
      const cwd = candidate.path
      yield* git(cwd, "add", "-A")
      yield* git(cwd, "add", "-f", ".DS_Store", "local/notes.txt")
      yield* git(cwd, "commit", "-qm", "winner")
      const result = yield* finalize({
        worktree: cwd,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/kept-unreadable/a",
      })
      expect(result.leftOutPaths).toEqual([])
      const sideResult = { tree: result.finalTree, unmergedPaths: result.unmergedPaths }
      const matches = snapshotBase({ canonical: cwd, sideResult }).pipe(
        Effect.map((current) => current.baseTree === result.finalTree),
        Effect.catch(() => Effect.succeed(false)),
      )
      expect(yield* matches).toBe(true)
      // Written after the save, so the worktree has the only copy.
      yield* Effect.promise(() => fs.mkdir(path.join(cwd, "later")))
      yield* Effect.promise(() => fs.writeFile(path.join(cwd, "later/new.txt"), "only copy\n"))
      yield* Effect.scoped(lock(path.join(cwd, "later/new.txt"), 0).pipe(Effect.andThen(matches))).pipe(
        Effect.map((same) => expect(same).toBe(false)),
      )
      // Git lists nothing for a closed folder, and the worktree then has a clean status.
      yield* lock(path.join(cwd, "later"), 0)
      expect(yield* git(cwd, "status", "--porcelain")).toBe("")
      expect(yield* matches).toBe(false)
    }),
  )

  unreadableTest("names a closed folder inside an embedded repository", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const outer = yield* embeddedRepository(cwd, "outer", { "kept.txt": "kept" })
      const inner = yield* embeddedRepository(outer, "inner", { "kept.txt": "kept" })
      for (const repository of [outer, inner]) {
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(repository, "private"))
          await fs.writeFile(path.join(repository, "private/answer.txt"), "only copy\n")
        })
        yield* lock(path.join(repository, "private"), 0)
      }
      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/embedded-closed/a" })
      expect(result.leftOutPaths).toEqual(["outer/inner/private/", "outer/private/"])
      expect(yield* git(cwd, "ls-tree", "-r", "--name-only", result.finalCommit, "outer")).toBe(
        "outer/inner/kept.txt\nouter/kept.txt",
      )
      const sideResult = { tree: result.finalTree, unmergedPaths: result.unmergedPaths }
      const kept = yield* Effect.exit(snapshotBase({ canonical: cwd, sideResult }))
      expect(Exit.isFailure(kept)).toBe(true)
    }),
  )

  unreadableTest("keeps a readable conflicted file that is ignored when another file is locked", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const write = (file: string, content: string) =>
        Effect.promise(() => fs.writeFile(path.join(cwd, file), content))
      const branch = yield* git(cwd, "branch", "--show-current")
      yield* write("generated.txt", "base\n")
      yield* git(cwd, "add", "-A")
      yield* git(cwd, "commit", "-qm", "base")
      yield* git(cwd, "checkout", "-qb", "other")
      yield* write("generated.txt", "theirs\n")
      yield* git(cwd, "commit", "-qam", "theirs")
      yield* git(cwd, "checkout", "-q", branch)
      yield* git(cwd, "rm", "-q", "generated.txt")
      yield* write(".gitignore", "generated.txt\n")
      yield* git(cwd, "add", "-A")
      yield* git(cwd, "commit", "-qm", "ours")
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      yield* Effect.promise(() => $`git merge other`.cwd(cwd).quiet().nothrow())
      yield* write("locked.txt", "locked")
      yield* lock(path.join(cwd, "locked.txt"), 0)

      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/ignored-conflict/a" })
      expect(result.unmergedPaths).toEqual(["generated.txt"])
      expect(result.leftOutPaths).toEqual(["locked.txt"])
      expect(yield* git(cwd, "show", `${result.finalCommit}:generated.txt`)).toBe("theirs")
    }),
  )

  /** A side that stopped in a merge with every kind of conflict: both edited, both added, one deleted. */
  const openMergeBattle = Effect.gen(function* () {
    const canonical = yield* scopedTmpdir({ git: true })
    const candidate = yield* scopedTmpdir()
    const side = (file: string) => path.join(candidate.path, file)
    yield* Effect.promise(async () => {
      for (const file of ["edited.txt", "deleted here.txt", "deleted there.txt"]) {
        await fs.writeFile(path.join(canonical.path, file), "base\n")
      }
      await $`git add -A && git commit -qm files`.cwd(canonical.path).quiet()
    })
    const base = yield* snapshotBase({ canonical: canonical.path })
    yield* git(canonical.path, "worktree", "add", "-b", "side", candidate.path, base.frozenHead)
    const commit = (name: string, deleted: string, kept: string) =>
      Effect.promise(async () => {
        await fs.writeFile(side("edited.txt"), `${name}\n`)
        await fs.writeFile(side("added.txt"), `${name}\n`)
        await fs.writeFile(side(kept), `${name}\n`)
        await fs.writeFile(side(`${name}.txt`), `${name}\n`)
        await fs.rm(side(deleted))
        await $`git add -A && git commit -qm ${name}`.cwd(candidate.path).quiet()
      })
    yield* git(candidate.path, "checkout", "-q", "-b", "other")
    yield* commit("theirs", "deleted there.txt", "deleted here.txt")
    yield* git(candidate.path, "checkout", "-q", "side")
    yield* commit("ours", "deleted here.txt", "deleted there.txt")
    const merged = yield* Effect.promise(() => $`git merge other`.cwd(candidate.path).quiet().nothrow())
    expect(merged.exitCode).toBe(1)
    const conflicted = ["added.txt", "deleted here.txt", "deleted there.txt", "edited.txt"]
    return { canonical, candidate, base, side, conflicted }
  })

  it.live("saves and applies a result whose side left a merge unresolved", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base, side, conflicted } = yield* openMergeBattle
      const markers = yield* Effect.promise(() => fs.readFile(side("edited.txt"), "utf8"))
      expect(markers).toContain("<<<<<<< HEAD")
      const status = yield* git(candidate.path, "status", "--porcelain")

      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        battleBranch: "side",
        permanentRef: "refs/battles/open-merge/a",
      })

      expect(winner.unmergedPaths).toEqual(conflicted)
      expect(winner.fullyCommitted).toBe(false)
      expect(`${yield* git(candidate.path, "show", `${winner.finalCommit}:edited.txt`)}\n`).toBe(markers)
      // The staged state holds what merged cleanly. A conflicted file is as HEAD has it, not staged as resolved.
      expect(yield* git(candidate.path, "diff", "--name-status", winner.rawHead, winner.finalIndexTree)).toBe(
        "A\ttheirs.txt",
      )
      // The merge stays open in the side's worktree, for a reply to go on with.
      expect(yield* git(candidate.path, "status", "--porcelain")).toBe(status)
      expect(yield* git(candidate.path, "rev-parse", "MERGE_HEAD")).toBe(yield* git(candidate.path, "rev-parse", "other"))

      yield* git(canonical.path, "update-ref", "refs/battles/open-merge/a", winner.finalCommit)
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseCommit,
        baseIndexTree: base.indexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        checkoutAction: { action: "agent", start: base.frozenHead, agent: winner.rawHead },
        safetyRef: "refs/battles/open-merge/public-safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(winner.rawHead)
      expect(yield* Effect.promise(() => fs.readFile(path.join(canonical.path, "edited.txt"), "utf8"))).toBe(markers)
      expect(yield* git(canonical.path, "status", "--porcelain")).toBe(
        'M added.txt\n M edited.txt\nA  theirs.txt\n?? "deleted here.txt"',
      )
      // The next battle can start from it.
      expect((yield* snapshotBase({ canonical: canonical.path })).clean).toBe(false)
      expect(yield* repositoryOperation(canonical.path)).toBeUndefined()
    }),
  )

  it.live("reports no open merge for a result without one, and saves again after it is resolved", () =>
    Effect.gen(function* () {
      const { candidate, base, conflicted } = yield* openMergeBattle
      const save = (previous?: { readonly finalCommit: string; readonly finalIndexTree: string }) =>
        finalize({
          worktree: candidate.path,
          baseSHA: base.baseCommit,
          frozenHead: base.frozenHead,
          battleBranch: "side",
          permanentRef: "refs/battles/resolved-merge/a",
          ...(previous
            ? { expectedPermanentCommit: previous.finalCommit, expectedFinalIndexTree: previous.finalIndexTree }
            : {}),
        })
      const open = yield* save()
      expect(open.unmergedPaths).toEqual(conflicted)
      // A Retry saves the same state again.
      expect((yield* save(open)).finalCommit).toBe(open.finalCommit)
      expect(open.openOperation).toBe("merge")
      yield* git(candidate.path, "add", "-A")
      // Nothing is in conflict any more, but the merge still waits for its commit.
      const staged = yield* save(open)
      expect([staged.unmergedPaths, staged.openOperation]).toEqual([[], "merge"])
      yield* git(candidate.path, "commit", "-qm", "merged")
      const resolved = yield* save(staged)
      expect([resolved.unmergedPaths, resolved.openOperation]).toEqual([[], undefined])
      expect(resolved.fullyCommitted).toBe(true)
    }),
  )

  it.live("matches a kept winner's worktree with its result while its merge is open", () =>
    Effect.gen(function* () {
      const { candidate, base, side } = yield* openMergeBattle
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/kept-merge/a",
      })
      const sideResult = { tree: result.finalTree, unmergedPaths: result.unmergedPaths }
      const current = () => snapshotBase({ canonical: candidate.path, sideResult })
      const same = yield* current()
      expect([same.frozenHead, same.baseTree, same.indexTree]).toEqual([
        result.rawHead,
        result.finalTree,
        result.finalIndexTree,
      ])
      yield* Effect.promise(() => fs.writeFile(side("edited.txt"), "resolved\n"))
      expect((yield* current()).baseTree).not.toBe(result.finalTree)
      // The developer's checkout is still refused while it has conflicts.
      const refused = yield* Effect.exit(snapshotBase({ canonical: candidate.path }))
      if (Exit.isSuccess(refused)) throw new Error("The snapshot should have been refused")
      expect((Cause.squash(refused.cause) as OperationError).operation).toBe(TRUNK_CONFLICT_OPERATION)
    }),
  )

  it.live("does not match a kept winner's worktree once a new merge is open in it", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const commit = (content: string) =>
        Effect.promise(() => fs.writeFile(path.join(cwd, "logo.bin"), `\0${content}`)).pipe(
          Effect.andThen(git(cwd, "add", "-A")),
          Effect.andThen(git(cwd, "commit", "-qm", content)),
        )
      const branch = yield* git(cwd, "branch", "--show-current")
      yield* commit("base")
      yield* git(cwd, "checkout", "-qb", "other")
      yield* commit("theirs")
      yield* git(cwd, "checkout", "-q", branch)
      yield* commit("ours")
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/later-merge/a" })
      const kept = (unmergedPaths?: readonly string[]) =>
        Effect.exit(snapshotBase({ canonical: cwd, sideResult: { tree: result.finalTree, unmergedPaths } }))
      expect(Exit.isSuccess(yield* kept(result.unmergedPaths))).toBe(true)
      // Git leaves a binary file as it was, so neither the files nor the staged state change.
      yield* Effect.promise(() => $`git merge other`.cwd(cwd).quiet().nothrow())
      expect(yield* git(cwd, "status", "--porcelain")).toBe("UU logo.bin")
      expect(Exit.isSuccess(yield* kept(result.unmergedPaths))).toBe(false)
      // A run saved before conflicts were recorded had none.
      expect(Exit.isSuccess(yield* kept())).toBe(false)
      expect(Exit.isSuccess(yield* kept(["logo.bin"]))).toBe(true)
    }),
  )

  unreadableTest("saves a result whose conflicted file cannot be read", () =>
    Effect.gen(function* () {
      const { candidate, base, side, conflicted } = yield* openMergeBattle
      yield* lock(side("edited.txt"), 0)
      yield* lock(side("deleted here.txt"), 0)
      const save = (ref: string) =>
        finalize({
          worktree: candidate.path,
          baseSHA: base.baseCommit,
          frozenHead: base.frozenHead,
          permanentRef: `refs/battles/${ref}/a`,
        })
      const result = yield* save("unreadable-merge")
      expect(result.unmergedPaths).toEqual(conflicted)
      expect(yield* git(candidate.path, "show", `${result.finalCommit}:edited.txt`)).toBe("ours")
      expect(yield* git(candidate.path, "show", `${result.finalCommit}:added.txt`)).toContain("<<<<<<< HEAD")

      // Git skips a conflicted file in a closed folder with only a warning.
      yield* Effect.promise(async () => {
        await $`git reset -q --hard`.cwd(candidate.path).quiet()
        await fs.mkdir(side("closed"))
        await fs.writeFile(side("closed/file.txt"), "ours\n")
        await $`git add -A && git commit -qm closed && git checkout -q other`.cwd(candidate.path).quiet()
        await fs.mkdir(side("closed"))
        await fs.writeFile(side("closed/file.txt"), "theirs\n")
        await $`git add -A && git commit -qm closed && git checkout -q side`.cwd(candidate.path).quiet()
        await $`git merge other`.cwd(candidate.path).quiet().nothrow()
      })
      yield* lock(side("closed"), 0)
      const closed = yield* save("closed-merge")
      expect(closed.unmergedPaths).toContain("closed/file.txt")
      expect(yield* git(candidate.path, "show", `${closed.finalCommit}:closed/file.txt`)).toBe("ours")
    }),
  )

  unreadableTest("tells what a side staged from what it only unstaged or deleted before a lock", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const write = (root: string, file: string, content: string) =>
        Effect.promise(async () => {
          await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
          await fs.writeFile(path.join(root, file), content)
        })
      const committed = [
        "unstaged.txt",
        "src/obsolete.txt",
        "src/removed.txt",
        "src/keep.txt",
        "src/config.txt",
        "open/untracked.txt",
      ]
      for (const file of committed) yield* write(canonical.path, file, "committed\n")
      yield* git(canonical.path, "add", "-A")
      yield* git(canonical.path, "commit", "-qm", "files")
      // Committed, staged and unstaged versions that all differ, and a new file that is only staged.
      yield* write(canonical.path, "unstaged.txt", "staged\n")
      yield* write(canonical.path, "src/new.txt", "staged\n")
      yield* git(canonical.path, "add", "-A")
      yield* write(canonical.path, "unstaged.txt", "unfinished work\n")
      yield* write(canonical.path, "src/config.txt", "unfinished work\n")
      const base = yield* snapshotBase({ canonical: canonical.path })
      yield* git(canonical.path, "worktree", "add", "--detach", candidate.path, base.frozenHead)
      yield* prepareContestantState({
        worktree: candidate.path,
        frozenHead: base.frozenHead,
        indexTree: base.indexTree,
        workingTree: base.baseTree,
      })
      // One deletion is committed and one only staged. The unstaged files are still on disk.
      yield* git(candidate.path, "restore", "--staged", "unstaged.txt", "src/new.txt")
      yield* git(candidate.path, "rm", "-q", "src/obsolete.txt")
      yield* git(candidate.path, "commit", "-qm", "remove")
      yield* git(candidate.path, "rm", "-q", "src/removed.txt")
      // Out of the index but not deleted. Behind the closed folder that looks the same as a deletion, and
      // only the working tree has the developer's version of this one.
      yield* git(candidate.path, "rm", "-q", "--cached", "open/untracked.txt", "src/config.txt")
      yield* lock(path.join(candidate.path, "unstaged.txt"), 0)
      yield* lock(path.join(candidate.path, "open/untracked.txt"), 0)
      yield* lock(path.join(candidate.path, "src"), 0)

      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        baseIndexTree: base.indexTree,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/unstaged-by-side/a",
      })
      expect(yield* git(canonical.path, "diff", "--name-status", base.baseCommit, result.finalCommit)).toBe(
        "D\tsrc/obsolete.txt\nD\tsrc/removed.txt",
      )
    }),
  )

  // Without its rules, Git lists the ignored files as new ones.
  for (const [locked, rules, folder] of [
    [".gitignore", ".gitignore", "."],
    ["nested/.gitignore", "nested/.gitignore", "nested"],
    ["embedded/.gitignore", "embedded/.gitignore", "embedded"],
    ["embedded/.git/info", "embedded/.git/info/exclude", "embedded"],
    // Named by `core.excludesFile`, once itself and once through its folder.
    [".ignore-rules", ".ignore-rules", "."],
    ["config", "config/ignore-rules", "."],
    ["config", "config/.gitignore", "."],
    [".line\nignore-rules", ".line\nignore-rules", "."],
    [".ignore-rules ", ".ignore-rules ", "."],
    // An embedded repository can name a file of the project around it.
    [".ignore-rules", ".ignore-rules", "embedded"],
  ] as const) {
    // Windows has no such names.
    const rulesTest = /\n| $/.test(rules) ? unreadableModeTest : unreadableTest
    rulesTest(`does not save ignored files when a side locks ${locked} for ${rules} in ${folder}`, () =>
      Effect.gen(function* () {
        const { path: cwd } = yield* scopedTmpdir({ git: true })
        if (folder === "embedded") yield* embeddedRepository(cwd, "embedded", { "kept.txt": "kept" })
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(path.join(cwd, rules)), { recursive: true })
          await fs.writeFile(path.join(cwd, rules), ".env\n")
          await fs.writeFile(path.join(cwd, folder, ".env"), "SECRET=1\n")
        })
        if (rules.includes("ignore-rules") || rules.startsWith("config/"))
          yield* git(path.join(cwd, folder), "config", "core.excludesFile", path.relative(folder, rules))
        const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
        const save = finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/locked-rules/a" })
        const refused = yield* Effect.scoped(
          lock(path.join(cwd, locked), 0).pipe(Effect.andThen(Effect.exit(save))),
        )
        if (Exit.isSuccess(refused)) throw new Error("The save should have been refused")
        expect((Cause.squash(refused.cause) as OperationError).message).toContain(path.normalize(rules))
        // Retry works once the rules can be read again.
        const saved = yield* save
        expect(yield* git(cwd, "ls-tree", "-r", "--name-only", saved.finalCommit)).not.toContain(".env")
      }),
    )
  }

  unreadableModeTest("does not save ignored files when the locked rules are named through a link to the project", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const { path: elsewhere } = yield* scopedTmpdir()
      yield* Effect.promise(async () => {
        await fs.symlink(cwd, path.join(elsewhere, "link"))
        await fs.mkdir(path.join(cwd, "config/rules"), { recursive: true })
        await fs.writeFile(path.join(cwd, "config/rules/ignore"), ".env\n")
        await fs.writeFile(path.join(cwd, ".env"), "SECRET=1\n")
      })
      yield* git(cwd, "config", "core.excludesFile", path.join(elsewhere, "link/config/rules/ignore"))
      yield* lock(path.join(cwd, "config"), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const saved = yield* Effect.exit(
        finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/linked-rules/a" }),
      )
      if (Exit.isSuccess(saved)) throw new Error("The save should have been refused")
      expect((Cause.squash(saved.cause) as OperationError).operation).toBe("read_ignore_rules")
    }),
  )

  unreadableModeTest("does not save ignored files when another ignore file is a link Git does not follow", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(cwd, "sub"))
        // Git warns in the order the system lists the folders, so with several one comes before `sub`.
        for (const folder of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
          await fs.mkdir(path.join(cwd, folder))
          await fs.symlink(".gitignore", path.join(cwd, folder, ".gitignore"))
          await fs.writeFile(path.join(cwd, folder, "file.txt"), "file\n")
        }
        await fs.writeFile(path.join(cwd, "sub/.gitignore"), ".env\n")
        await $`git add sub && git commit -qm rules`.cwd(cwd).quiet()
        await fs.writeFile(path.join(cwd, "sub/.env"), "SECRET=1\n")
      })
      yield* lock(path.join(cwd, "sub/.gitignore"), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const saved = yield* Effect.exit(finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/two-rules/a" }))
      if (Exit.isSuccess(saved)) throw new Error("The save should have been refused")
      expect((Cause.squash(saved.cause) as OperationError).operation).toBe("read_ignore_rules")
    }),
  )

  unreadableTest("leaves copies of ignored files out when some originals cannot be read", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const write = (file: string, content: string) => Effect.promise(() => fs.writeFile(path.join(cwd, file), content))
      yield* write(".gitignore", ".env\nlocked.key\n")
      for (const file of [".env", ".env 2", "locked.key", "locked 2.key"]) yield* write(file, "SECRET=1\n")
      yield* write("report", "aaaa\n")
      yield* write("report 2", "bbbb\n")
      for (const file of ["report", "locked.key"]) yield* lock(path.join(cwd, file), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const saved = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/unread-copies/a" })
      expect(yield* git(cwd, "diff", "--name-only", baseSHA, saved.finalCommit)).toBe(".gitignore\nreport 2")
      expect(saved.leftOutPaths).toEqual(["report"])
    }),
  )

  unreadableTest("saves when a side locks attributes, which Git reports as it does ignore rules", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const write = (file: string) => Effect.promise(() => fs.writeFile(path.join(cwd, file), "*.txt text\n"))
      for (const file of [".gitattributes", "attributes", "answer.txt"]) yield* write(file)
      yield* git(cwd, "config", "core.attributesFile", "attributes")
      for (const file of [".gitattributes", "attributes"]) yield* lock(path.join(cwd, file), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const saved = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/locked-attributes/a" })
      expect(yield* git(cwd, "diff", "--name-only", baseSHA, saved.finalCommit)).toBe("answer.txt")
      expect([...saved.leftOutPaths].sort()).toEqual([".gitattributes", "attributes"])
    }),
  )

  // On Windows `git status` itself fails without that file, so no battle starts.
  unreadableModeTest("saves when the user's own ignore file, outside the project, cannot be read", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const { path: home } = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(path.join(home, "ignore"), ".env\n"))
      yield* git(cwd, "config", "core.excludesFile", path.join(home, "ignore"))
      yield* Effect.promise(() => fs.writeFile(path.join(cwd, "answer.txt"), "answer\n"))
      yield* lock(path.join(home, "ignore"), 0)
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      const saved = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/home-rules/a" })
      expect(yield* git(cwd, "diff", "--name-only", baseSHA, saved.finalCommit)).toBe("answer.txt")
      // Unchanged since, so cleanup may remove the worktree.
      const kept = yield* snapshotBase({ canonical: cwd, sideResult: { tree: saved.finalTree } })
      expect(kept.baseTree).toBe(saved.finalTree)
    }),
  )

  // `add` has listed everything when it reads the new file, and the filter then closes the rules.
  for (const [asked, file] of [
    ["an embedded repository", "embedded/.env"],
    ["a sync conflict copy", ".env 2"],
    ["a file of the base", "kept.env"],
  ] as const)
    unreadableModeTest(`does not save when the rules close before they are asked about ${asked}`, () =>
      Effect.gen(function* () {
        const { path: cwd } = yield* scopedTmpdir({ git: true })
        const { path: tools } = yield* scopedTmpdir()
        const write = (file: string, content: string) =>
          Effect.promise(() => fs.writeFile(path.join(cwd, file), content))
        yield* write(".gitattributes", "z.txt filter=close\n")
        yield* write("kept.env", "public\n")
        yield* git(cwd, "add", "-A")
        yield* git(cwd, "commit", "-qm", "files")
        const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
        yield* write(".gitignore", "*.env\n")
        yield* git(cwd, "add", ".gitignore")
        if (file === "kept.env") yield* git(cwd, "rm", "-q", "--cached", file)
        yield* git(cwd, "commit", "-qm", "rules")
        if (file.startsWith("embedded")) yield* embeddedRepository(cwd, "embedded", { ".env": "SECRET=1\n" })
        if (file === ".env 2") for (const copy of [".env", file]) yield* write(copy, "SECRET=1\n")
        const filter = path.join(tools, "close-rules")
        yield* Effect.promise(() =>
          fs.writeFile(filter, `#!/bin/sh\nchmod 000 '${cwd}/.gitignore'\ncat\n`, { mode: 0o755 }),
        )
        yield* git(cwd, "config", "filter.close.clean", filter)
        yield* write("z.txt", "new\n")
        const saved = yield* Effect.exit(
          finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/late-rules/a" }),
        )
        if (Exit.isSuccess(saved)) throw new Error("The save should have been refused")
        expect((Cause.squash(saved.cause) as OperationError).operation).toBe("read_ignore_rules")
      }),
    )

  // The first listing still reads the rules. The filter closes them once `add` has started.
  for (const [name, locked] of [
    ["", ""],
    [", beside a locked file", "locked.txt"],
  ])
    unreadableModeTest(`does not save ignored files when the rules close during the save${name}`, () =>
      Effect.gen(function* () {
        const { path: cwd } = yield* scopedTmpdir({ git: true })
        const { path: tools } = yield* scopedTmpdir()
        const write = (file: string, content: string) =>
          Effect.promise(() => fs.writeFile(path.join(cwd, file), content))
        const filter = path.join(tools, "close-rules")
        yield* Effect.promise(() => fs.mkdir(path.join(cwd, "sub")))
        // A folder's own rules are read after the tracked files are staged.
        yield* write("sub/.gitignore", ".env\n")
        yield* write("a.txt", "before\n")
        yield* write(".gitattributes", "a.txt filter=close\n")
        yield* git(cwd, "add", "-A")
        yield* git(cwd, "commit", "-qm", "files")
        yield* Effect.promise(() =>
          fs.writeFile(filter, `#!/bin/sh\nchmod 000 '${cwd}/sub/.gitignore'\ncat\n`, { mode: 0o755 }),
        )
        yield* git(cwd, "config", "filter.close.clean", filter)
        yield* write("a.txt", "after\n")
        yield* write("sub/.env", "SECRET=1\n")
        if (locked) {
          yield* write(locked, "locked\n")
          yield* lock(path.join(cwd, locked), 0)
        }
        const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
        const saved = yield* Effect.exit(
          finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/closing-rules/a" }),
        )
        if (Exit.isSuccess(saved)) {
          expect(yield* git(cwd, "ls-tree", "-r", "--name-only", saved.value.finalCommit)).not.toContain(".env")
          throw new Error("The rules did not close during the save")
        }
      }),
    )

  it.live("does not stage conflict markers when both branches renamed the file", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const body = (line: string) => ["one", "two", "three", "four", line, "six", "seven", "eight", ""].join("\n")
      const write = (file: string, line: string) =>
        Effect.promise(() => fs.writeFile(path.join(cwd, file), body(line)))
      const commit = git(cwd, "add", "-A").pipe(Effect.andThen(git(cwd, "commit", "-qm", "change")))
      const branch = yield* git(cwd, "branch", "--show-current")
      for (const file of ["both.txt", "theirs.txt"]) yield* write(file, `base ${file}`)
      yield* commit
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      yield* git(cwd, "checkout", "-qb", "other")
      yield* git(cwd, "mv", "both.txt", "both-theirs.txt")
      yield* git(cwd, "mv", "theirs.txt", "theirs-renamed.txt")
      yield* write("both-theirs.txt", "theirs")
      yield* write("theirs-renamed.txt", "theirs")
      yield* commit
      yield* git(cwd, "checkout", "-q", branch)
      yield* git(cwd, "mv", "both.txt", "both-ours.txt")
      yield* write("both-ours.txt", "ours")
      yield* write("theirs.txt", "ours")
      yield* commit
      yield* Effect.promise(() => $`git merge other`.cwd(cwd).quiet().nothrow())
      // Git's own entry for HEAD's side already holds the markers here.
      expect(yield* git(cwd, "show", ":2:both-ours.txt")).toContain("<<<<<<<")

      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/rename-conflict/a" })
      const staged = (file: string) => git(cwd, "show", `${result.finalIndexTree}:${file}`)
      expect(`${yield* staged("both-ours.txt")}\n`).toBe(body("ours"))
      // Only the other branch renamed this one. HEAD's content is staged at the new name, so it is not lost.
      expect(`${yield* staged("theirs-renamed.txt")}\n`).toBe(body("ours"))
      expect(yield* git(cwd, "show", `${result.finalCommit}:both-ours.txt`)).toContain("<<<<<<<")
    }),
  )

  it.live("finalizes a result whose file a running process deleted while it was staged", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/scraper.py`, "print('scraping')\n"))
      const git = yield* vanishingFileGit({ worktree: candidate.path, file: "audio.webm", failures: 1 })

      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/vanished/a",
      }).pipe(Effect.provide(git.layer))

      expect(git.state.attempts).toBe(2)
      const files = yield* Effect.promise(() =>
        $`git ls-tree -r --name-only ${result.finalCommit}`.cwd(canonical.path).quiet().text(),
      )
      expect(files.split("\n")).toContain("scraper.py")
      expect(files.split("\n")).not.toContain("audio.webm")
    }),
  )

  it.live("saves contestant edits when .agent-duel becomes ignored during the snapshot", () =>
    Effect.gen(function* () {
      const candidate = yield* scopedTmpdir({ git: true })
      const cwd = candidate.path
      const baseSHA = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text())).trim()
      yield* embeddedRepository(cwd, ".agent-duel", { "private.txt": "internal state" })
      yield* Effect.promise(() => fs.writeFile(path.join(cwd, "answer.txt"), "contestant answer"))
      const real = yield* Git.Service
      // Deterministically install Arena's exclusion after discovery and before the real Git add.
      let installed = false
      const git: Git.Interface = {
        ...real,
        run: (args, opts) => {
          if (installed || args[0] !== "add" || !args.includes(":(exclude,literal).agent-duel")) {
            return real.run(args, opts)
          }
          expect(opts.env?.LC_ALL).toBe("C")
          installed = true
          return Effect.promise(() => fs.appendFile(path.join(cwd, ".git/info/exclude"), "\n/.agent-duel/\n")).pipe(
            Effect.andThen(real.run(args, opts)),
          )
        },
      }
      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/ignored/a" }).pipe(
        Effect.provideService(Git.Service, git),
      )
      expect(installed).toBe(true)
      const entries = yield* Effect.promise(() =>
        $`git ls-tree -r --name-only ${result.finalCommit}`.cwd(cwd).quiet().text(),
      )
      expect(entries.split("\n")).toContain("answer.txt")
      expect(entries).not.toContain(".agent-duel")
      const answer = yield* Effect.promise(() => $`git show ${result.finalCommit + ":answer.txt"}`.cwd(cwd).quiet().text())
      expect(answer).toBe("contestant answer")
      expect(yield* Effect.promise(() => fs.readFile(path.join(cwd, ".agent-duel/private.txt"), "utf8"))).toBe("internal state")
    }),
  )

  it.live("stops retrying a result snapshot whose files keep vanishing", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      const git = yield* vanishingFileGit({ worktree: candidate.path, file: "audio.webm", failures: Infinity })

      const exit = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/vanishing/a",
      }).pipe(Effect.provide(git.layer), Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      expect(git.state.attempts).toBe(3)
    }),
  )

  it.live("preserves public untracked files newly ignored by the winner", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const originalIndex = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/.gitignore`, ".DS_Store\nlocal/\n"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n"))
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/new-ignore/a",
      })
      const metadata = Buffer.from([0, 1, 2, 255])
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/.DS_Store`, metadata))
      yield* Effect.promise(() => fs.mkdir(`${canonical.path}/local`))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/local/notes.txt`, "developer notes\n"))

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: originalIndex,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/new-ignore/public-safety",
      })

      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(frozenHead)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/.DS_Store`))).toEqual(metadata)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/local/notes.txt`, "utf8"))).toBe(
        "developer notes\n",
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/winner.txt`, "utf8"))).toBe("winner\n")
      expect((yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()).toBe(
        originalIndex,
      )
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "?? .gitignore\n?? winner.txt",
      )
    }),
  )

  it.live("keeps base files a winner newly ignores without touching them", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base } = yield* newlyIgnoredBattle
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/base-ignore/a",
      })
      // The comparison reads this commit: only the winner's own edits differ from the base.
      expect(
        (yield* Effect.promise(() =>
          $`git diff --name-status ${base.baseCommit} ${winner.finalCommit}`.cwd(canonical.path).quiet().text(),
        )).trim(),
      ).toBe("A\t.gitignore\nD\told.log\nA\twinner.txt")

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseCommit,
        baseIndexTree: base.indexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/base-ignore/public-safety",
      })

      expect(promoted.conflicts).toEqual([])
      yield* expectNewlyIgnoredFilesKept(canonical.path)
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "?? .gitignore\n?? winner.txt",
      )
    }),
  )

  // Exit code 1 is `check-ignore` saying no, and also what stands in for a Git that was ended.
  it.live("keeps base files a winner newly ignores when Git is ended while it checks them", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base } = yield* newlyIgnoredBattle
      const { git, state } = yield* failingSnapshotGit({
        worktree: candidate.path,
        command: "check-ignore",
        stderr: "",
        unfinished: true,
        fails: (attempt) => attempt === 1,
      })
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/base-ignore-ended/a",
      }).pipe(Effect.provideService(Git.Service, git))
      expect(state.attempts).toBe(2)
      expect(
        (yield* Effect.promise(() =>
          $`git diff --name-status ${base.baseCommit} ${winner.finalCommit}`.cwd(canonical.path).quiet().text(),
        )).trim(),
      ).toBe("A\t.gitignore\nD\told.log\nA\twinner.txt")
    }),
  )

  it.live("keeps base files a committing winner newly ignores", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base } = yield* newlyIgnoredBattle
      yield* Effect.promise(() => $`git add -A && git commit -m winner`.cwd(candidate.path).quiet())
      const agentCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/base-ignore-commit/a",
      })
      expect(
        (yield* Effect.promise(() =>
          $`git diff --name-status ${base.baseCommit} ${winner.finalCommit}`.cwd(canonical.path).quiet().text(),
        )).trim(),
      ).toBe("A\t.gitignore\nD\told.log\nA\twinner.txt")

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseCommit,
        baseIndexTree: base.indexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        checkoutAction: { action: "agent", start: base.frozenHead, agent: winner.rawHead },
        safetyRef: "refs/battles/base-ignore-commit/public-safety",
      })

      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(agentCommit)
      yield* expectNewlyIgnoredFilesKept(canonical.path)
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe("")
    }),
  )

  it.live("keeps a file on disk when the winner stops tracking and ignores it", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base } = yield* newlyIgnoredBattle
      yield* Effect.promise(() => $`git rm --cached --quiet config.local`.cwd(candidate.path).quiet())
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/base-untrack/a",
      })

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseCommit,
        baseIndexTree: base.indexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/base-untrack/public-safety",
      })

      expect(promoted.conflicts).toEqual([])
      yield* expectNewlyIgnoredFilesKept(canonical.path)
      // The winner's untracking lands in the index; the developer's copy stays on disk.
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "D  config.local\n?? .gitignore\n?? winner.txt",
      )
    }),
  )

  it.live("prepares staged, unstaged, deleted, and untracked contestant state without changing identity", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/keep.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/delete.txt`, "remove\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add -b contestant ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/keep.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add keep.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/keep.txt`, "staged and unstaged\n", "utf8"))
      yield* Effect.promise(() => $`git rm delete.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/untracked.txt`, "untracked\n", "utf8"))
      const indexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git add -A`.cwd(candidate.path).quiet())
      const workingTree = (yield* Effect.promise(() => $`git write-tree`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git read-tree ${indexTree}`.cwd(candidate.path).quiet())

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/keep.txt`, "wrong\n", "utf8"))
      yield* Effect.promise(() => fs.rm(`${candidate.path}/staged.txt`))
      const prepared = yield* prepareContestantState({ worktree: candidate.path, frozenHead, indexTree, workingTree })
      expect(prepared.branch).toBe("contestant")
      expect(prepared.head).toBe(frozenHead)
      expect(prepared.indexTree).toBe(indexTree)
      expect(prepared.workingTree).toBe(workingTree)
      expect((yield* Effect.promise(() => $`git status --short`.cwd(candidate.path).quiet().text())).trim()).toBe(
        "D  delete.txt\nMM keep.txt\nA  staged.txt\n?? untracked.txt",
      )

      yield* Effect.promise(() => $`git checkout --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/keep.txt`, "detached wrong\n", "utf8"))
      const detached = yield* prepareContestantState({ worktree: candidate.path, frozenHead, indexTree, workingTree })
      expect(detached.branch).toBeUndefined()
      expect(detached.head).toBe(frozenHead)
      expect((yield* Effect.promise(() => $`git status --short`.cwd(candidate.path).quiet().text())).trim()).toBe(
        "D  delete.txt\nMM keep.txt\nA  staged.txt\n?? untracked.txt",
      )
    }),
  )

  it.live("promotes a zero-commit winner over a dirty frozen baseline without changing HEAD", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "baseline\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/baseline.txt`, "baseline\n", "utf8"))
      const baseIndexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git add -A`.cwd(canonical.path).quiet())
      const baseWorkingTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git read-tree ${baseIndexTree}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* prepareContestantState({ worktree: candidate.path, frozenHead, indexTree: baseIndexTree, workingTree: baseWorkingTree })
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/shared.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/concurrent.txt`, "public\n", "utf8"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/high-level/zero" })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree,
        baseIndexTree,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/high-level/zero-safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(frozenHead)
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "MM shared.txt\n?? baseline.txt\n?? concurrent.txt",
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toBe("winner\n")
    }),
  )

  it.live("writes a large winner's files, modes, symlinks, and removals into the checkout", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/remove.txt`, "remove\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/tool`, "a file that becomes a directory\n", "utf8"))
      yield* Effect.promise(() => fs.mkdir(`${canonical.path}/notes`))
      yield* Effect.promise(() =>
        fs.writeFile(`${canonical.path}/notes/old.md`, "a directory that becomes a file\n", "utf8"),
      )
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      const pages = Array.from({ length: 400 }, (_, index) => `pages/page-${String(index).padStart(3, "0")}.html`)
      yield* Effect.promise(async () => {
        await fs.mkdir(`${candidate.path}/pages`)
        for (const [index, page] of pages.entries())
          await fs.writeFile(`${candidate.path}/${page}`, `<p>page ${index}</p>\n`)
        await fs.writeFile(`${candidate.path}/same-a.txt`, "same content\n")
        await fs.writeFile(`${candidate.path}/same-b.txt`, "same content\n")
        await fs.writeFile(`${candidate.path}/run.sh`, "#!/bin/sh\necho run\n", { mode: 0o755 })
        if (FSUtil.canSymlink()) await fs.symlink("pages/page-000.html", `${candidate.path}/latest.html`)
        await fs.rm(`${candidate.path}/remove.txt`)
        await fs.rm(`${candidate.path}/tool`)
        await fs.mkdir(`${candidate.path}/tool`)
        await fs.writeFile(`${candidate.path}/tool/main.txt`, "now a directory\n")
        await fs.rm(`${candidate.path}/notes`, { recursive: true })
        await fs.writeFile(`${candidate.path}/notes`, "now a file\n")
      })
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/large/a",
      })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/large/safety",
      })
      expect(promoted.conflicts).toEqual([])
      const read = (path: string) => Effect.promise(() => fs.readFile(`${canonical.path}/${path}`, "utf8"))
      for (const [index, page] of pages.entries()) expect(yield* read(page)).toBe(`<p>page ${index}</p>\n`)
      expect(yield* read("same-a.txt")).toBe("same content\n")
      expect(yield* read("same-b.txt")).toBe("same content\n")
      if (process.platform !== "win32") {
        expect((yield* Effect.promise(() => fs.stat(`${canonical.path}/run.sh`))).mode & 0o777).toBe(0o755)
      }
      if (FSUtil.canSymlink()) {
        expect(yield* Effect.promise(() => fs.readlink(`${canonical.path}/latest.html`))).toBe("pages/page-000.html")
      }
      expect(yield* read("tool/main.txt")).toBe("now a directory\n")
      expect(yield* read("notes")).toBe("now a file\n")
      expect(
        yield* Effect.promise(() =>
          fs.access(`${canonical.path}/remove.txt`).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)
    }),
  )

  it.live("writes a winner's changed symlink, as a plain file where symlinks are not permitted", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      // Without the privilege a tracked link is checked out the way Git for Windows does it: a plain
      // file holding the target, which an agent edits like any other file.
      const link = (root: string, target: string) =>
        FSUtil.canSymlink()
          ? fs.rm(`${root}/latest.html`, { force: true }).then(() => fs.symlink(target, `${root}/latest.html`))
          : fs.writeFile(`${root}/latest.html`, target)
      yield* Effect.promise(async () => {
        await fs.writeFile(`${canonical.path}/page.html`, "<p>page</p>\n", "utf8")
        await fs.writeFile(`${canonical.path}/other.html`, "<p>other</p>\n", "utf8")
        await $`git add .`.cwd(canonical.path).quiet()
        await link(canonical.path, "page.html")
        if (FSUtil.canSymlink()) await $`git add latest.html`.cwd(canonical.path).quiet()
        else {
          await $`git config core.symlinks false`.cwd(canonical.path).quiet()
          const oid = (await $`git hash-object -w latest.html`.cwd(canonical.path).quiet().text()).trim()
          await $`git update-index --add --cacheinfo 120000,${oid},latest.html`.cwd(canonical.path).quiet()
        }
        await $`git commit -m base`.cwd(canonical.path).quiet()
      })
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => link(candidate.path, "other.html"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/link/a" })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/link/safety",
      })
      expect(promoted.conflicts).toEqual([])
      const entry = yield* Effect.promise(() =>
        $`git ls-tree ${result.finalCommit} latest.html`.cwd(canonical.path).quiet().text(),
      )
      expect(entry.startsWith("120000 ")).toBe(true)
      const written = `${canonical.path}/latest.html`
      if (FSUtil.canSymlink()) expect(yield* Effect.promise(() => fs.readlink(written))).toBe("other.html")
      else expect(yield* Effect.promise(() => fs.readFile(written, "utf8"))).toBe("other.html")
    }),
  )

  it.live("writes a winner's files with the line endings a checkout gives them", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      // LF in the repository and CRLF on disk, as Git for Windows' core.autocrlf keeps text.
      yield* Effect.promise(async () => {
        await fs.writeFile(`${canonical.path}/.gitattributes`, "*.txt text eol=crlf\n", "utf8")
        await fs.writeFile(`${canonical.path}/notes.txt`, "one\r\ntwo\r\n", "utf8")
        await $`git add .`.cwd(canonical.path).quiet()
        await $`git commit -m base`.cwd(canonical.path).quiet()
      })
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(async () => {
        await fs.writeFile(`${candidate.path}/notes.txt`, "one\r\ntwo\r\nthree\r\n", "utf8")
        await fs.writeFile(`${candidate.path}/added.txt`, "new\r\n", "utf8")
      })
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/eol/a" })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/eol/safety",
      })
      expect(promoted.conflicts).toEqual([])
      const read = (name: string) => Effect.promise(() => fs.readFile(`${canonical.path}/${name}`, "utf8"))
      expect(yield* read("notes.txt")).toBe("one\r\ntwo\r\nthree\r\n")
      expect(yield* read("added.txt")).toBe("new\r\n")
      expect(yield* Effect.promise(() => $`git status --porcelain`.cwd(canonical.path).quiet().text())).toBe(
        " M notes.txt\n?? added.txt\n",
      )
    }),
  )

  it.live("promotes committed baseline state without reapplying the frozen baseline", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "staged baseline\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/baseline-untracked.txt`, "baseline\n", "utf8"))
      const baseIndexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git add -A`.cwd(canonical.path).quiet())
      const baseWorkingTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git read-tree ${baseIndexTree}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* prepareContestantState({ worktree: candidate.path, frozenHead, indexTree: baseIndexTree, workingTree: baseWorkingTree })
      yield* Effect.promise(() => $`git add shared.txt && git commit -m "winner baseline"`.cwd(candidate.path).quiet())
      const agentCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/residual-staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add residual-staged.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/residual-unstaged.txt`, "unstaged\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/residual-untracked.txt`, "untracked\n", "utf8"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/high-level/committed" })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree,
        baseIndexTree,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent", start: frozenHead, agent: result.rawHead },
        safetyRef: "refs/battles/high-level/committed-safety",
        retainSafetyRef: true,
      })
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(agentCommit)
      expect((yield* Effect.promise(() => $`git log -1 --format=%s`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "winner baseline",
      )
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toContain(
        "A  residual-staged.txt",
      )
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toContain(
        "?? residual-untracked.txt",
      )
      expect(
        (yield* Effect.promise(() => $`git rev-parse --verify refs/battles/high-level/committed-safety`.cwd(canonical.path).quiet().text())).trim(),
      ).toBeTruthy()
      yield* finishWinnerPromotion({ canonical: canonical.path, safetyRef: "refs/battles/high-level/committed-safety" })
    }),
  )

  it.live("merges disjoint public edits and leaves overlapping edits conflicted", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const baseIndexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      const baseWorkingTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      const winner = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/high-level/merge" })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public.txt`, "public\n", "utf8"))
      const publicIndexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      const publicWorkingTree = (yield* Effect.promise(() => $`git add -A && git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git read-tree ${publicIndexTree}`.cwd(canonical.path).quiet())
      const merged = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree,
        baseIndexTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/high-level/merge-safety",
      })
      expect(merged.conflicts).toEqual([])
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/winner.txt`, "utf8"))).toBe("winner\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/public.txt`, "utf8"))).toBe("public\n")

      const conflictCanonical = yield* scopedTmpdir({ git: true })
      const conflictCandidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${conflictCanonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt && git commit -m base`.cwd(conflictCanonical.path).quiet())
      const conflictHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(conflictCanonical.path).quiet().text())).trim()
      const conflictTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(conflictCanonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${conflictCandidate.path} ${conflictHead}`.cwd(conflictCanonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${conflictCandidate.path}`.cwd(conflictCanonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${conflictCandidate.path}/shared.txt`, "winner\n", "utf8"))
      const conflictWinner = yield* finalize({ worktree: conflictCandidate.path, baseSHA: conflictHead, permanentRef: "refs/battles/high-level/conflict" })
      yield* Effect.promise(() => fs.writeFile(`${conflictCanonical.path}/shared.txt`, "public\n", "utf8"))
      const conflictIndex = (yield* Effect.promise(() => $`git write-tree`.cwd(conflictCanonical.path).quiet().text())).trim()
      const conflictWorking = (yield* Effect.promise(() => $`git add -A && git write-tree`.cwd(conflictCanonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git read-tree ${conflictIndex}`.cwd(conflictCanonical.path).quiet())
      const conflicted = yield* promoteWinnerState({
        canonical: conflictCanonical.path,
        frozenHead: conflictHead,
        baseWorkingTree: conflictTree,
        baseIndexTree: conflictTree,
        resultCommit: conflictWinner.finalCommit,
        finalIndexTree: conflictWinner.finalIndexTree,
        safetyRef: "refs/battles/high-level/conflict-safety",
      })
      expect(conflicted.conflicts).toEqual(["shared.txt"])
      expect(yield* Effect.promise(() => fs.readFile(`${conflictCanonical.path}/shared.txt`, "utf8"))).toContain("<<<<<<<")
      const accepted = yield* acceptWinnerConflicts({ canonical: conflictCanonical.path, reported: conflicted.conflicts })
      expect(accepted.conflicts).toEqual(["shared.txt"])
      expect(yield* Effect.promise(() => fs.readFile(`${conflictCanonical.path}/shared.txt`, "utf8"))).toContain("<<<<<<<")
      expect((yield* Effect.promise(() => $`git status --short`.cwd(conflictCanonical.path).quiet().text())).trim()).toBe(
        "M shared.txt",
      )
      const continued = yield* snapshotBase({ canonical: conflictCanonical.path })
      expect(continued.clean).toBe(false)
      expect(conflictWorking).not.toBe("")
    }),
  )

  it.live("measures a promotion in a dry run without touching the checkout", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/other.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const baseTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/shared.txt`, "winner\n", "utf8"))
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/high-level/preview",
      })
      const input = {
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: baseTree,
        baseIndexTree: baseTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef: "refs/battles/high-level/preview-safety",
        dryRun: true,
      }

      const untouched = yield* promoteWinnerState(input)
      expect(untouched.conflicts).toEqual([])
      expect(untouched.publicConflicts).toEqual([])

      // A file the winner never touched merges without a collision.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/other.txt`, "public\n", "utf8"))
      const disjoint = yield* promoteWinnerState(input)
      expect(disjoint.publicConflicts).toEqual([])

      // An uncommitted edit to the winner's file is the collision the review asks about.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "public dirty\n", "utf8"))
      const collision = yield* promoteWinnerState(input)
      expect(collision.publicConflicts).toEqual(["shared.txt"])
      // An answer for the file settles it either way.
      for (const action of ["agent", "yours"] as const) {
        const answered = yield* promoteWinnerState({ ...input, publicChoice: { action, paths: ["shared.txt"] } })
        expect(answered.publicConflicts).toEqual([])
        expect(answered.conflicts).toEqual([])
      }
      // A dry run writes nothing: no files, no HEAD, no safety refs.
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toBe("public dirty\n")
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(frozenHead)
      const safety = yield* Effect.promise(() =>
        $`git show-ref --verify --quiet refs/battles/high-level/preview-safety`.cwd(canonical.path).quiet().nothrow(),
      )
      expect(safety.exitCode).toBe(1)
    }),
  )

  it.live("reads a parked promotion's progress from the markers, not the index", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() =>
        fs.writeFile(`${canonical.path}/conflicted.txt`, "<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n", "utf8"),
      )
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/resolved.txt`, "settled\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m conflicted`.cwd(canonical.path).quiet())

      const paths = ["conflicted.txt", "resolved.txt", "deleted.txt"]
      // Nothing is unmerged here: these are ordinary committed files, which is exactly the state
      // a promotion leaves behind. Only the markers separate done from not done.
      expect((yield* Effect.promise(() => $`git ls-files -u`.cwd(canonical.path).quiet().text())).trim()).toBe("")
      expect(yield* unresolvedConflictPaths({ canonical: canonical.path, paths })).toEqual([
        "conflicted.txt",
      ])

      // Editing the markers out is what clears it -- staging is never consulted.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/conflicted.txt`, "mine and theirs\n", "utf8"))
      expect(yield* unresolvedConflictPaths({ canonical: canonical.path, paths })).toEqual([])
      expect(yield* unresolvedConflictPaths({ canonical: canonical.path, paths: [] })).toEqual([])
    }),
  )

  it.live("gives the chosen files the winner's copy, keeping the developer's on the safety refs", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const baseTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/shared.txt`, "winner\n", "utf8"))
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/high-level/discard",
      })

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "public committed\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m public`.cwd(canonical.path).quiet())
      const publicHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/dirty.txt`, "public dirty\n", "utf8"))

      const safetyRef = "refs/battles/high-level/discard-safety"
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: baseTree,
        baseIndexTree: baseTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        checkoutAction: { action: "agent", start: frozenHead, agent: frozenHead },
        safetyRef,
        retainSafetyRef: true,
        publicChoice: { action: "agent", paths: ["dirty.txt", "shared.txt"] },
      })

      expect(promoted.conflicts).toEqual([])
      // The winner lands on the frozen base, not on top of the public commit.
      expect(promoted.resultingHead).toBe(frozenHead)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toBe("winner\n")
      expect(
        yield* Effect.promise(() => fs.access(`${canonical.path}/dirty.txt`).then(() => true, () => false)),
      ).toBe(false)

      yield* finishWinnerPromotion({ canonical: canonical.path, safetyRef, retainSafetyRef: true })
      // Discarded, not destroyed: the snapshot still carries the commit and the dirty file.
      expect(
        (yield* Effect.promise(() => $`git rev-parse ${safetyRef}^`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(publicHead)
      expect(
        yield* Effect.promise(() => $`git show ${safetyRef}:shared.txt`.cwd(canonical.path).quiet().text()),
      ).toBe("public committed\n")
      expect(
        yield* Effect.promise(() => $`git show ${safetyRef}:dirty.txt`.cwd(canonical.path).quiet().text()),
      ).toBe("public dirty\n")
    }),
  )

  it.live("keeps the developer's copy of the chosen files and merges the rest", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/other.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const baseTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/shared.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/other.txt`, "winner other\n", "utf8"))
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/high-level/keep",
      })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "mine\n", "utf8"))

      const safetyRef = "refs/battles/high-level/keep-safety"
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: baseTree,
        baseIndexTree: baseTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef,
        publicChoice: { action: "yours", paths: ["shared.txt"] },
      })

      expect(promoted.conflicts).toEqual([])
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toBe("mine\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/other.txt`, "utf8"))).toBe("winner other\n")
    }),
  )

  it.live("sees a same-size edit saved in the second Git last recorded the file", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const baseTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/shared.txt`, "winner\n", "utf8"))
      const winner = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/high-level/racy",
      })

      // An editor saves, its Git integration records the file, and a formatter saves again at the
      // same size, all within one second. The vote lands in a later second.
      yield* Effect.promise(async () => {
        while (Date.now() % 1000 > 50) await Bun.sleep(1)
        const second = Math.floor(Date.now() / 1000)
        await fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8")
        await $`git status --porcelain`.cwd(canonical.path).quiet()
        await fs.writeFile(`${canonical.path}/shared.txt`, "mine\n", "utf8")
        if (Math.floor(Date.now() / 1000) !== second) throw new Error("setup crossed a second")
        while (Math.floor(Date.now() / 1000) === second) await Bun.sleep(5)
      })

      const safetyRef = "refs/battles/high-level/racy-safety"
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead,
        baseWorkingTree: baseTree,
        baseIndexTree: baseTree,
        resultCommit: winner.finalCommit,
        finalIndexTree: winner.finalIndexTree,
        safetyRef,
        retainSafetyRef: true,
      })

      // Both sides changed the file: the developer's edit must survive as a conflict, not be
      // replaced by the winner's copy.
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toContain("mine\n")
      expect(promoted.conflicts).toEqual(["shared.txt"])
      expect(
        yield* Effect.promise(() => $`git show ${safetyRef}:shared.txt`.cwd(canonical.path).quiet().text()),
      ).toBe("mine\n")
    }),
  )

  it.live("preserves real commit OIDs and keeps residual state separate", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/committed.txt`, "committed\n", "utf8"))
      yield* Effect.promise(() => $`git add committed.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git commit -m committed`.cwd(candidate.path).quiet())
      const first = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git commit --allow-empty -m empty`.cwd(candidate.path).quiet())
      const second = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/unstaged.txt`, "unstaged\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/untracked.txt`, "untracked\n", "utf8"))

      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/exact/a",
      })
      expect(result.agentCommits).toEqual([first, second])
      expect(result.commitChain).toEqual([first, second])
      expect(result.agentCommit).toBe(second)
      expect(result.fullyCommitted).toBe(false)
      expect(result.wrapperCreated).toBe(true)

      const prepared = yield* preparePromotion({
        canonical: canonical.path,
        expectedBranch: branch,
        baseCommit: base,
        resultCommit: result.finalCommit,
        safetyRef: "refs/battles/exact/safety",
      })
      expect(prepared.conflicts).toEqual([])
      const promoted = yield* applyPromotionState({
        canonical: canonical.path,
        expectedHead: prepared.previousHead,
        baseCommit: base,
        agentCommits: result.agentCommits,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        fullyCommitted: result.fullyCommitted,
      })
      expect(promoted).toEqual({ resultingHead: second, conflicts: [] })
      expect((yield* Effect.promise(() => $`git log --format=%H -2`.cwd(canonical.path).quiet().text())).trim()).toBe(
        `${second}\n${first}`,
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/staged.txt`, "utf8"))).toBe("staged\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/unstaged.txt`, "utf8"))).toBe("unstaged\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/untracked.txt`, "utf8"))).toBe("untracked\n")
      expect(yield* restorePublicChanges({ canonical: canonical.path, safetyRef: prepared.safetyRef })).toEqual([])
      yield* finishPublicRestore({ canonical: canonical.path, safetyRef: prepared.safetyRef })
    }),
  )

  it.live("replays the ordered real commit chain when the canonical branch advances", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git commit -m winner`.cwd(candidate.path).quiet())
      const winnerCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const result = yield* finalize({ worktree: candidate.path, baseSHA: base, permanentRef: "refs/battles/replay/a" })

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public.txt`, "public\n", "utf8"))
      yield* Effect.promise(() => $`git add public.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m public`.cwd(canonical.path).quiet())
      const publicHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()

      const prepared = yield* preparePromotion({
        canonical: canonical.path,
        expectedBranch: branch,
        baseCommit: base,
        resultCommit: result.finalCommit,
        safetyRef: "refs/battles/replay/safety",
      })
      const promoted = yield* applyPromotionState({
        canonical: canonical.path,
        expectedHead: prepared.previousHead,
        baseCommit: base,
        frozenHead: base,
        agentCommits: result.agentCommits,
        fullyCommitted: result.fullyCommitted,
      })
      expect(promoted).toEqual({ resultingHead: expect.any(String), conflicts: [] })
      expect(promoted.resultingHead).not.toBe(publicHead)
      expect((yield* Effect.promise(() => $`git log --format=%s -2`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "winner\npublic",
      )
      expect((yield* Effect.promise(() => $`git rev-parse HEAD~1`.cwd(canonical.path).quiet().text())).trim()).not.toBe(
        winnerCommit,
      )
      yield* restorePublicChanges({ canonical: canonical.path, safetyRef: prepared.safetyRef })
      yield* finishPublicRestore({ canonical: canonical.path, safetyRef: prepared.safetyRef })
    }),
  )

  it.live("keeps a public commit's content when the winner's residual is replayed over it", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/notes.txt`, "notes\n", "utf8"))
      yield* Effect.promise(() => $`git add notes.txt && git commit -m notes`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      // The winner commits one file and leaves staged and unstaged work on top of that commit.
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt && git commit -m winner`.cwd(candidate.path).quiet())
      const winnerCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner edited\n", "utf8"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/public-replay/a" })
      expect(result.agentCommits).toEqual([winnerCommit])
      expect(result.fullyCommitted).toBe(false)

      // Meanwhile the developer commits to a file the winner never touched.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/notes.txt`, "notes\npublic line\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am public`.cwd(canonical.path).quiet())

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: branch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent_on_yours", start: frozenHead, agent: result.rawHead },
        safetyRef: "refs/battles/public-replay/safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect((yield* Effect.promise(() => $`git log --format=%s -2`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "winner\npublic",
      )
      // The public commit's content survives in HEAD, the index, and the working tree.
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/notes.txt`, "utf8"))).toBe("notes\npublic line\n")
      const status = (yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text()))
        .split("\n")
        .filter(Boolean)
        .sort()
      expect(status).toEqual([" M winner.txt", "A  staged.txt"])
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/winner.txt`, "utf8"))).toBe("winner edited\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/staged.txt`, "utf8"))).toBe("staged\n")
    }),
  )

  it.live("restores unrelated public edits and untracked files after a conflicted replay", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/README.md`, "Title: original\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/notes.txt`, "notes\n", "utf8"))
      yield* Effect.promise(() => $`git add README.md notes.txt && git commit -m c1`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      // The winner commits a retitle.
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/README.md`, "Title: agents\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am retitle`.cwd(candidate.path).quiet())
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/public-conflict/a" })

      // Meanwhile the developer commits a different retitle, then keeps working on other files.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/README.md`, "Title: developer\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am c2`.cwd(canonical.path).quiet())
      const publicHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/notes.txt`, "notes\nuncommitted edit\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/scratch.txt`, "scratch\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(canonical.path).quiet())

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: branch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "combine", start: frozenHead, agent: result.rawHead },
        safetyRef: "refs/battles/public-conflict/safety",
        retainSafetyRef: true,
      })
      expect(promoted.conflicts).toEqual(["README.md"])
      expect(promoted.resultingHead).toBe(publicHead)

      const accepted = yield* acceptWinnerConflicts({ canonical: canonical.path, reported: promoted.conflicts })
      expect(accepted.conflicts).toEqual(["README.md"])
      expect(yield* hasCherryPickInProgress(canonical.path)).toBe(false)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(publicHead)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/README.md`, "utf8"))).toContain("<<<<<<<")
      // The developer's unrelated work is back exactly as it was before the vote.
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/notes.txt`, "utf8"))).toBe("notes\nuncommitted edit\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/scratch.txt`, "utf8"))).toBe("scratch\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/staged.txt`, "utf8"))).toBe("staged\n")
      const status = (yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text()))
        .split("\n")
        .filter(Boolean)
        .sort()
      expect(status).toEqual([" M README.md", " M notes.txt", "?? scratch.txt", "A  staged.txt"])
    }),
  )

  it.live("finalizes all contestant changes under a permanent ref and fast-forwards the canonical branch", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/candidate.txt`, "candidate\n", "utf8"))
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-1/a",
      })

      const repeated = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-1/a",
      })
      expect(repeated.finalCommit).toBe(result.finalCommit)

      expect(result.rawHead).toBe(base)
      expect(result.wrapperCreated).toBe(true)
      expect(result.baseIsAncestor).toBe(true)
      expect(result.statusAfter).toBe(result.statusBefore)
      expect(result.diff).toEqual([{ file: "candidate.txt", additions: 1, deletions: 0, binary: false }])
      const preserved = (yield* Effect.promise(() =>
        $`git rev-parse refs/battles/turn-1/a`.cwd(canonical.path).quiet().text(),
      )).trim()
      expect(preserved).toBe(result.finalCommit)

      const applied = yield* applyFastForward({
        canonical: canonical.path,
        expectedBaseSHA: base,
        expectedBranch: branch,
        resultCommit: result.finalCommit,
      })
      expect(applied.previousHead).toBe(base)
      expect(applied.resultingHead).toBe(result.finalCommit)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/candidate.txt`, "utf8"))).toBe("candidate\n")
    }),
  )

  it.live("finalizes staged and unstaged changes with the contestant index locked", () =>
    Effect.gen(function* () {
      const candidate = yield* scopedTmpdir({ git: true })
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const file = path.join(candidate.path, "candidate.txt")
      const index = path.join(candidate.path, ".git", "index")
      const lock = `${index}.lock`
      yield* Effect.promise(() => fs.writeFile(file, "staged\n"))
      yield* Effect.promise(() => $`git add candidate.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(file, "unstaged\n"))
      const originalIndex = yield* Effect.promise(() => fs.readFile(index))
      yield* Effect.promise(() => fs.writeFile(lock, "existing lock"))

      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-1/a",
      })

      const staged = yield* Effect.promise(() =>
        $`git show ${`${result.finalIndexTree}:candidate.txt`}`.cwd(candidate.path).quiet().text(),
      )
      const saved = yield* Effect.promise(() =>
        $`git show ${`${result.finalCommit}:candidate.txt`}`.cwd(candidate.path).quiet().text(),
      )
      expect(staged).toBe("staged\n")
      expect(saved).toBe("unstaged\n")
      expect(yield* Effect.promise(() => fs.readFile(index))).toEqual(originalIndex)
      expect(yield* Effect.promise(() => fs.readFile(lock, "utf8"))).toBe("existing lock")
    }),
  )

  it.live("refuses to overwrite an archived result or apply over canonical changes", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/first.txt`, "first\n", "utf8"))
      const first = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-2/b",
      })
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/second.txt`, "second\n", "utf8"))
      const overwrite = yield* Effect.exit(
        finalize({
          worktree: candidate.path,
          baseSHA: base,
          permanentRef: "refs/battles/turn-2/b",
        }),
      )
      expect(Exit.isFailure(overwrite)).toBe(true)
      if (Exit.isFailure(overwrite)) expect(Cause.squash(overwrite.cause)).toBeInstanceOf(OperationError)

      yield* Effect.promise(() => $`git switch -c arena-wrong-branch ${base}`.cwd(canonical.path).quiet())
      const wrongBranch = yield* Effect.exit(
        applyFastForward({
          canonical: canonical.path,
          expectedBaseSHA: base,
          expectedBranch: branch,
          resultCommit: first.finalCommit,
        }),
      )
      expect(Exit.isFailure(wrongBranch)).toBe(true)
      if (Exit.isFailure(wrongBranch)) expect(Cause.squash(wrongBranch.cause)).toBeInstanceOf(OperationError)
      yield* Effect.promise(() => $`git switch ${branch}`.cwd(canonical.path).quiet())

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/external.txt`, "external\n", "utf8"))
      const apply = yield* Effect.exit(
        applyFastForward({
          canonical: canonical.path,
          expectedBaseSHA: base,
          expectedBranch: branch,
          resultCommit: first.finalCommit,
        }),
      )
      expect(Exit.isFailure(apply)).toBe(true)
      if (Exit.isFailure(apply)) expect(Cause.squash(apply.cause)).toBeInstanceOf(OperationError)
    }),
  )

  it.live("advances a continued pre-vote result with compare-and-swap semantics", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const permanentRef = "refs/battles/turn-2-continuation/a"
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/continued.txt`, "first\n", "utf8"))
      const first = yield* finalize({ worktree: candidate.path, baseSHA: base, permanentRef })
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/continued.txt`, "second\n", "utf8"))
      const second = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef,
        expectedPermanentCommit: first.finalCommit,
      })
      expect(second.finalCommit).not.toBe(first.finalCommit)
      expect(
        (yield* Effect.promise(() => $`git rev-parse ${permanentRef}`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(second.finalCommit)

      const replayed = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef,
        expectedPermanentCommit: first.finalCommit,
      })
      expect(replayed.finalCommit).toBe(second.finalCommit)

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/continued.txt`, "third\n", "utf8"))
      const stale = yield* Effect.exit(
        finalize({
          worktree: candidate.path,
          baseSHA: base,
          permanentRef,
          expectedPermanentCommit: first.finalCommit,
        }),
      )
      expect(Exit.isFailure(stale)).toBe(true)
      expect(
        (yield* Effect.promise(() => $`git rev-parse ${permanentRef}`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(second.finalCommit)
    }),
  )

  it.live("reanchors final content when a contestant switches to unrelated history", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      const baseTree = (yield* Effect.promise(() =>
        $`git rev-parse ${base}^{tree}`.cwd(canonical.path).quiet().text(),
      )).trim()
      const unrelated = (yield* Effect.promise(() =>
        $`git commit-tree ${baseTree} -m unrelated`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${unrelated}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/reanchored.txt`, "contestant result\n", "utf8"))

      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-5/a",
      })
      expect(result.rawHead).toBe(unrelated)
      expect(result.wrapperCreated).toBe(true)
      expect(result.baseIsAncestor).toBe(false)

      const applied = yield* applyFastForward({
        canonical: canonical.path,
        expectedBaseSHA: base,
        expectedBranch: branch,
        resultCommit: result.finalCommit,
      })
      expect(applied.resultingHead).toBe(result.finalCommit)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/reanchored.txt`, "utf8"))).toBe(
        "contestant result\n",
      )
    }),
  )

  it.live("captures both base-relative patches and the direct A-to-B patch", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidateA = yield* scopedTmpdir()
      const candidateB = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.all(
        [candidateA, candidateB].map((candidate) =>
          Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet()),
        ),
        { concurrency: 1 },
      )
      yield* Effect.addFinalizer(() =>
        Effect.all(
          [candidateA, candidateB].map((candidate) =>
            Effect.promise(() =>
              $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
            ).pipe(Effect.ignore),
          ),
          { concurrency: 2, discard: true },
        ),
      )

      yield* Effect.all(
        [
          Effect.promise(() => fs.writeFile(`${candidateA.path}/result.txt`, "result A\n", "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateB.path}/result.txt`, "result B\n", "utf8")),
        ],
        { concurrency: 2, discard: true },
      )
      const [a, b] = yield* Effect.all(
        [
          finalize({
            worktree: candidateA.path,
            baseSHA: base,
            permanentRef: "refs/battles/turn-3/a",
          }),
          finalize({
            worktree: candidateB.path,
            baseSHA: base,
            permanentRef: "refs/battles/turn-3/b",
          }),
        ],
        { concurrency: 2 },
      )

      const evidence = yield* compare({
        canonical: canonical.path,
        baseCommit: base,
        aCommit: a.finalCommit,
        bCommit: b.finalCommit,
      })
      expect(evidence.baseToA).toContain("+result A")
      expect(evidence.baseToB).toContain("+result B")
      expect(evidence.patch).toContain("-result A")
      expect(evidence.patch).toContain("+result B")
      expect(evidence.baseToATruncated).toBe(false)
      expect(evidence.baseToBTruncated).toBe(false)
      expect(evidence.truncated).toBe(false)
    }),
  )

  it.live("classifies each file's divergence from git's own merge and ships the merged text", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidateA = yield* scopedTmpdir()
      const candidateB = yield* scopedTmpdir()
      const shared = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n"
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, shared, "utf8"))
      yield* Effect.promise(() => $`git add shared.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m "shared"`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.all(
        [candidateA, candidateB].map((candidate) =>
          Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet()),
        ),
        { concurrency: 1 },
      )
      yield* Effect.addFinalizer(() =>
        Effect.all(
          [candidateA, candidateB].map((candidate) =>
            Effect.promise(() =>
              $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
            ).pipe(Effect.ignore),
          ),
          { concurrency: 2, discard: true },
        ),
      )

      // A edits line 2 and adds a file of its own; B edits line 9 and adds another; both
      // write the same new file. Nothing overlaps, so git merges every file cleanly.
      const lines = shared.split("\n")
      const aLines = [...lines]
      aLines[1] = "line 2 by A"
      const bLines = [...lines]
      bLines[8] = "line 9 by B"
      yield* Effect.all(
        [
          Effect.promise(() => fs.writeFile(`${candidateA.path}/shared.txt`, aLines.join("\n"), "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateA.path}/only-a.txt`, "only A\n", "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateA.path}/same.txt`, "same on both\n", "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateB.path}/shared.txt`, bLines.join("\n"), "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateB.path}/only-b.txt`, "only B\n", "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateB.path}/same.txt`, "same on both\n", "utf8")),
        ],
        { concurrency: 6, discard: true },
      )
      const [a, b] = yield* Effect.all(
        [
          finalize({ worktree: candidateA.path, baseSHA: base, permanentRef: "refs/battles/turn-4/a" }),
          finalize({ worktree: candidateB.path, baseSHA: base, permanentRef: "refs/battles/turn-4/b" }),
        ],
        { concurrency: 2 },
      )

      const input = { canonical: canonical.path, baseCommit: base, aCommit: a.finalCommit, bCommit: b.finalCommit }
      const listed = yield* comparisonFiles(input)
      expect(listed.files.map((entry) => [entry.file, entry.status])).toEqual([
        ["only-a.txt", "only_a"],
        ["only-b.txt", "only_b"],
        ["same.txt", "identical"],
        ["shared.txt", "compatible"],
      ])
      const read = (file: string) => readComparisonFile({ ...input, file })
      const sharedFile = (yield* read("shared.txt")).divergence
      expect(sharedFile.status).toBe("compatible")
      expect(sharedFile.merged?.content).toContain("line 2 by A")
      expect(sharedFile.merged?.content).toContain("line 9 by B")
      expect(sharedFile.merged?.content).not.toContain("<<<<<<<")
      expect((yield* read("only-a.txt")).divergence).toEqual({ file: "only-a.txt", status: "only_a" })
      expect((yield* read("only-b.txt")).divergence.status).toBe("only_b")
      expect((yield* read("same.txt")).divergence).toEqual({ file: "same.txt", status: "identical" })
    }),
  )

  it.live("marks a file both sides rewrote differently as diverging, with zdiff3 conflict blocks", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidateA = yield* scopedTmpdir()
      const candidateB = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/greet.py`, "def greet():\n    pass\n", "utf8"))
      yield* Effect.promise(() => $`git add greet.py`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m "greet"`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.all(
        [candidateA, candidateB].map((candidate) =>
          Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet()),
        ),
        { concurrency: 1 },
      )
      yield* Effect.addFinalizer(() =>
        Effect.all(
          [candidateA, candidateB].map((candidate) =>
            Effect.promise(() =>
              $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
            ).pipe(Effect.ignore),
          ),
          { concurrency: 2, discard: true },
        ),
      )
      yield* Effect.all(
        [
          Effect.promise(() =>
            fs.writeFile(`${candidateA.path}/greet.py`, 'def greet():\n    return "hello from A"\n', "utf8"),
          ),
          Effect.promise(() =>
            fs.writeFile(`${candidateB.path}/greet.py`, 'def greet():\n    print("hello from B")\n', "utf8"),
          ),
        ],
        { concurrency: 2, discard: true },
      )
      const [a, b] = yield* Effect.all(
        [
          finalize({ worktree: candidateA.path, baseSHA: base, permanentRef: "refs/battles/turn-5/a" }),
          finalize({ worktree: candidateB.path, baseSHA: base, permanentRef: "refs/battles/turn-5/b" }),
        ],
        { concurrency: 2 },
      )

      const input = { canonical: canonical.path, baseCommit: base, aCommit: a.finalCommit, bCommit: b.finalCommit }
      expect((yield* comparisonFiles(input)).files.map((file) => file.status)).toEqual(["diverging"])
      const entry = (yield* readComparisonFile({ ...input, file: "greet.py" })).divergence
      expect(entry.status).toBe("diverging")
      const merged = entry.merged?.content ?? ""
      expect(merged).toContain("<<<<<<<")
      // The base section proves the zdiff3 style reached merge-ort; plain "merge" has none.
      expect(merged).toContain("|||||||")
      expect(merged).toContain("=======")
      expect(merged).toContain(">>>>>>>")
      expect(merged).toContain('return "hello from A"')
      expect(merged).toContain('print("hello from B")')

      // A stopped side is represented by the base itself: nothing is A's, so nothing conflicts.
      const stopped = yield* comparisonFiles({ ...input, aCommit: base })
      expect(stopped.files.map((file) => file.status)).toEqual(["only_b"])
    }),
  )

  it.live("keeps a change buried deep in a large file, where a byte prefix of it would not reach", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidateA = yield* scopedTmpdir()
      const candidateB = yield* scopedTmpdir()
      // A lockfile-shaped file: far past any prefix the wire budget would allow, with each
      // agent editing a different depth. A edits near the end, B near the start.
      const lines = Array.from({ length: 30_000 }, (_, index) => `  "entry-${index}": "1.0.0",`)
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/lock.json`, `${lines.join("\n")}\n`, "utf8"))
      yield* Effect.promise(() => $`git add lock.json`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m lockfile`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.all(
        [candidateA, candidateB].map((candidate) =>
          Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet()),
        ),
        { concurrency: 1 },
      )
      yield* Effect.addFinalizer(() =>
        Effect.all(
          [candidateA, candidateB].map((candidate) =>
            Effect.promise(() =>
              $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
            ).pipe(Effect.ignore),
          ),
          { concurrency: 2, discard: true },
        ),
      )

      const deep = [...lines]
      deep[26_480] = `  "entry-26480": "9.9.9",`
      const shallow = [...lines]
      shallow[17] = `  "entry-17": "2.5.1",`
      yield* Effect.all(
        [
          Effect.promise(() => fs.writeFile(`${candidateA.path}/lock.json`, `${deep.join("\n")}\n`, "utf8")),
          Effect.promise(() => fs.writeFile(`${candidateB.path}/lock.json`, `${shallow.join("\n")}\n`, "utf8")),
        ],
        { concurrency: 2, discard: true },
      )
      const [a, b] = yield* Effect.all(
        [
          finalize({ worktree: candidateA.path, baseSHA: base, permanentRef: "refs/battles/turn-deep/a" }),
          finalize({ worktree: candidateB.path, baseSHA: base, permanentRef: "refs/battles/turn-deep/b" }),
        ],
        { concurrency: 2 },
      )

      const { file: lock } = yield* readComparisonFile({
        canonical: canonical.path,
        baseCommit: base,
        aCommit: a.finalCommit,
        bCommit: b.finalCommit,
        file: "lock.json",
      })
      // Both agents' edits reach the viewer, from opposite ends of a file far too big to send.
      expect(lock?.a?.content).toContain('"entry-26480": "9.9.9"')
      expect(lock?.b?.content).toContain('"entry-17": "2.5.1"')
      expect(lock?.base?.content).toContain('"entry-26480": "1.0.0"')
      expect(lock?.base?.content).toContain('"entry-17": "1.0.0"')
      // Only windows around those two places, not the 30,000 lines between them.
      expect(lock?.base?.regions).toHaveLength(2)
      expect(lock?.a?.regions).toHaveLength(2)
      expect(lock?.b?.regions).toHaveLength(2)
      expect(lock?.base?.content.length).toBeLessThan(8_000)
      // Every side reports the same windows, in base line numbers where they agree.
      expect(lock?.base?.regions?.[0]?.start).toBe(lock?.b?.regions?.[0]?.start)
      expect(lock?.a?.regions?.[1]?.start).toBe(lock?.base?.regions?.[1]?.start)
    }),
  )

  it.live("returns a partial comparison when a generated file exceeds the diff output limit", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const generated = (value: string) => JSON.stringify({ data: value.repeat(9 * 1024 * 1024) })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/data.json`, generated("a")))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/z-small.txt`, "before\n"))
      yield* Effect.promise(() => $`git add . && git commit -m base`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/data.json`, generated("b")))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/z-small.txt`, "after\n"))
      yield* Effect.promise(() => $`git add . && git commit -m result`.cwd(canonical.path).quiet())
      const result = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()

      const evidence = yield* compare({
        canonical: canonical.path,
        baseCommit: base,
        aCommit: result,
        bCommit: base,
      })
      expect(evidence.baseToATruncated).toBe(true)
      expect(evidence.truncated).toBe(true)
      expect(evidence.files.map((file) => [file.file, file.status])).toEqual([
        ["data.json", "only_a"],
        ["z-small.txt", "only_a"],
      ])
      const input = { canonical: canonical.path, baseCommit: base, aCommit: result, bCommit: base }
      const large = (yield* readComparisonFile({ ...input, file: "data.json" })).file
      for (const side of [large.base!, large.a!, large.b!]) {
        expect(side.truncated).toBe(true)
        expect(side.missing).toBe(false)
        expect(side.content.length).toBeLessThanOrEqual(256 * 1024)
      }
      const small = (yield* readComparisonFile({ ...input, file: "z-small.txt" })).file
      expect(small.base).toEqual({ content: "before\n", missing: false, truncated: false })
      expect(small.a).toEqual({ content: "after\n", missing: false, truncated: false })
      expect(small.b).toEqual(small.base)

      const prepared = prepareEvidence({
        baseToA: evidence.baseToA,
        baseToB: evidence.baseToB,
        aToB: evidence.patch,
        baseToATruncated: evidence.baseToATruncated,
        baseToBTruncated: evidence.baseToBTruncated,
        aToBTruncated: evidence.truncated,
        files: evidence.fileFacts,
      })
      expect(prepared.partial).toBe(true)
      expect(prepared.text.length).toBeLessThanOrEqual(64_000)
      expect(prepared.text).toContain('File: "data.json"')
      expect(prepared.text).toContain("Contents unavailable")

      const reversed = yield* compare({
        canonical: canonical.path,
        baseCommit: base,
        aCommit: base,
        bCommit: result,
      })
      expect(reversed.baseToBTruncated).toBe(true)
      const flipped = { ...input, aCommit: base, bCommit: result }
      expect((yield* readComparisonFile({ ...flipped, file: "data.json" })).file).toEqual({
        ...large,
        additionsA: large.additionsB,
        deletionsA: large.deletionsB,
        additionsB: large.additionsA,
        deletionsB: large.deletionsA,
        a: large.b,
        b: large.a,
      })
      expect((yield* readComparisonFile({ ...flipped, file: "z-small.txt" })).file.b).toEqual(small.a)
      expect(reversed.files.map((file) => file.status)).toEqual(["only_b", "only_b"])
    }),
  )

  it.live("lists every file either side changed, in path order, however many A changed", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const commit = (message: string) =>
        Effect.promise(async () => {
          await $`git add -A && git commit -m ${message}`.cwd(canonical.path).quiet()
          return (await $`git rev-parse HEAD`.cwd(canonical.path).quiet().text()).trim()
        })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/sqlite_rs.rs`, "fn base() {}\n"))
      const base = yield* commit("base")
      // A changes thirty files ahead of everything B touches, which a cap on A's first files hid.
      for (let index = 0; index < 30; index++) {
        yield* Effect.promise(() => fs.writeFile(`${canonical.path}/a-${String(index).padStart(2, "0")}.ts`, "a\n"))
      }
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/sqlite_rs.rs`, "fn by_a() {}\n"))
      const aCommit = yield* commit("a")
      yield* Effect.promise(() => $`git checkout --detach ${base}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/b-only.ts`, "b\n"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/sqlite_rs.rs`, "fn by_b() {}\n"))
      const bCommit = yield* commit("b")
      const input = { canonical: canonical.path, baseCommit: base, aCommit, bCommit }

      const listed = yield* comparisonFiles(input)
      expect(listed.files).toHaveLength(32)
      const paths = listed.files.map((file) => file.file)
      expect(paths).toEqual([...paths].sort())
      expect(listed.files.find((file) => file.file === "b-only.ts")).toEqual({
        file: "b-only.ts",
        binary: false,
        additionsA: 0,
        deletionsA: 0,
        additionsB: 1,
        deletionsB: 0,
        status: "only_b",
      })
      expect(listed.files.at(-1)).toMatchObject({ file: "sqlite_rs.rs", status: "diverging" })
      const sqlite = yield* readComparisonFile({ ...input, file: "sqlite_rs.rs" })
      expect(sqlite.file.a?.content).toBe("fn by_a() {}\n")
      expect(sqlite.file.b?.content).toBe("fn by_b() {}\n")
      expect(sqlite.divergence.merged?.content).toContain("<<<<<<<")
    }),
  )

  it.live("refuses to read a file neither side changed", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/secret.txt`, "kept\n"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/changed.txt`, "before\n"))
      yield* Effect.promise(() => $`git add -A && git commit -m base`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/changed.txt`, "after\n"))
      yield* Effect.promise(() => $`git commit -am result`.cwd(canonical.path).quiet())
      const result = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const input = { canonical: canonical.path, baseCommit: base, aCommit: result, bCommit: base }

      for (const file of ["secret.txt", "*.txt", "missing.txt"]) {
        const exit = yield* readComparisonFile({ ...input, file }).pipe(Effect.exit)
        if (!Exit.isFailure(exit)) throw new Error(`Expected ${file} to be refused`)
        expect(Cause.squash(exit.cause)).toBeInstanceOf(OperationError)
      }
      expect((yield* readComparisonFile({ ...input, file: "changed.txt" })).file.a?.content).toBe("after\n")
    }),
  )

  it.live("snapshots a dirty checkout and applies only the selected result delta", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/staged.txt`, "user staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/untracked.txt`, "user untracked\n", "utf8"))
      const indexBefore = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()

      const base = yield* snapshotBase({
        canonical: canonical.path,
        permanentRef: "refs/battles/turn-4/base",
      })
      expect(base.clean).toBe(false)
      expect(base.canonicalHead).toBe(head)
      expect(base.baseCommit).not.toBe(head)
      expect(base.indexTree).toBe(indexBefore)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(head)

      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${base.baseCommit}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/staged.txt`, "user staged\nwinner edit\n", "utf8"))
      yield* Effect.promise(() =>
        fs.writeFile(`${candidate.path}/untracked.txt`, "user untracked\nwinner edit\n", "utf8"),
      )
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        permanentRef: "refs/battles/turn-4/a",
      })

      const applied = yield* applySnapshot({
        canonical: canonical.path,
        expectedCanonicalHead: head,
        expectedBranch: branch,
        expectedBaseCommit: base.baseCommit,
        expectedBaseTree: base.baseTree,
        expectedIndexTree: base.indexTree,
        resultCommit: result.finalCommit,
      })
      expect(applied.previousHead).toBe(head)
      expect(applied.resultingHead).toBe(head)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(head)
      expect((yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()).toBe(
        indexBefore,
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/staged.txt`, "utf8"))).toBe(
        "user staged\nwinner edit\n",
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/untracked.txt`, "utf8"))).toBe(
        "user untracked\nwinner edit\n",
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/winner.txt`, "utf8"))).toBe("winner\n")

      const repeated = yield* applySnapshot({
        canonical: canonical.path,
        expectedCanonicalHead: head,
        expectedBranch: branch,
        expectedBaseCommit: base.baseCommit,
        expectedBaseTree: base.baseTree,
        expectedIndexTree: base.indexTree,
        resultCommit: result.finalCommit,
      })
      expect(repeated.resultingHead).toBe(head)

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/external.txt`, "external\n", "utf8"))
      const changed = yield* applySnapshot({
        canonical: canonical.path,
        expectedCanonicalHead: head,
        expectedBranch: branch,
        expectedBaseCommit: base.baseCommit,
        expectedBaseTree: base.baseTree,
        expectedIndexTree: base.indexTree,
        resultCommit: result.finalCommit,
      })
      expect(changed.resultingHead).toBe(head)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/external.txt`, "utf8"))).toBe("external\n")
    }),
  )

  it.live("snapshots a dirty checkout that has no index to copy", () =>
    Effect.gen(function* () {
      // The snapshot index is seeded from the checkout's own so `add -A` keeps its stat
      // cache instead of re-hashing every file. A checkout with no index yet has to fall
      // back to `read-tree HEAD` and reach the same tree.
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/tracked.txt`, "tracked\n", "utf8"))
      yield* Effect.promise(() => $`git add tracked.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m tracked`.cwd(canonical.path).quiet())
      const seeded = yield* snapshotBase({
        canonical: canonical.path,
        permanentRef: "refs/battles/turn-9/base",
      })

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/tracked.txt`, "edited\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/untracked.txt`, "untracked\n", "utf8"))
      const withIndex = yield* snapshotBase({
        canonical: canonical.path,
        permanentRef: "refs/battles/turn-9/with-index",
      })
      expect(withIndex.clean).toBe(false)

      const gitDir = (yield* Effect.promise(() =>
        $`git rev-parse --absolute-git-dir`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => fs.rm(`${gitDir}/index`))
      const withoutIndex = yield* snapshotBase({
        canonical: canonical.path,
        permanentRef: "refs/battles/turn-9/without-index",
      })
      expect(withoutIndex.baseTree).toBe(withIndex.baseTree)
      expect(withoutIndex.canonicalHead).toBe(seeded.canonicalHead)
    }),
  )

  it.live("leaves sync conflict copies of ignored files out of snapshots", () =>
    Effect.gen(function* () {
      // A synced folder answers Arena's rewrite of an ignored `.env` with a `.env 2` that no
      // ignore rule matches. Only a numbered copy of an ignored file with the same bytes goes.
      const canonical = yield* scopedTmpdir({ git: true })
      const write = (name: string, text: string) =>
        Effect.promise(() => fs.writeFile(path.join(canonical.path, name), text, "utf8"))
      yield* write(".gitignore", ".env\n*.save\n")
      yield* write("report.pdf", "report\n")
      yield* Effect.promise(() => $`git add .gitignore report.pdf`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m tracked`.cwd(canonical.path).quiet())
      yield* write(".env", "SECRET=1\n")
      yield* write(".env 2", "SECRET=1\n")
      yield* write(".env.save", "SECRET=0\n")
      yield* write(".env 2.save", "SECRET=0\n")
      yield* write(".env 3", "SECRET=other\n")
      yield* write("report 2.pdf", "report\n")
      yield* write("notes 2.txt", "notes\n")

      // Also when Git is ended while it checks which originals are ignored.
      const { git, state } = yield* failingSnapshotGit({
        worktree: canonical.path,
        command: "check-ignore",
        stderr: "",
        unfinished: true,
        fails: (attempt) => attempt === 1,
      })
      for (const service of [yield* Git.Service, git]) {
        const base = yield* snapshotBase({ canonical: canonical.path }).pipe(
          Effect.provideService(Git.Service, service),
        )
        const listed = yield* Effect.promise(() =>
          $`git ls-tree -r -z --name-only ${base.baseTree}`.cwd(canonical.path).quiet().text(),
        )
        expect(listed.split("\0").filter(Boolean).sort()).toEqual(
          [".env 3", ".gitignore", "notes 2.txt", "report 2.pdf", "report.pdf"].sort(),
        )
      }
      expect(state.attempts).toBeGreaterThan(1)
    }),
  )

  for (const mode of [["--cone"], ["--no-cone"], ["--cone", "--sparse-index"]]) {
    it.live(`snapshots files outside the folders of a sparse checkout (${mode.join(" ")})`, () =>
      Effect.gen(function* () {
        const { path: root } = yield* scopedTmpdir({ git: true })
        const write = (file: string, content: string) => Effect.promise(() => Bun.write(path.join(root, file), content))
        yield* write(".gitignore", ".env\n")
        yield* write("docs/.gitignore", "*.key\n")
        const files = ["app/a.ts", "app/gone.ts", "docs/edited.md", "docs/gone.md", "docs/hidden.md", "docs/liba"]
        for (const file of [...files, "more/hidden.md"]) yield* write(file, "old\n")
        yield* git(root, "add", "-A")
        yield* git(root, "commit", "-qm", "files")
        yield* git(root, "sparse-checkout", "set", ...mode, "app")
        const folded = (yield* git(root, "ls-files", "--sparse")).split("\n").includes("more/")
        expect(folded).toBe(mode.includes("--sparse-index"))
        // What a winner that worked on the whole project leaves behind, plus an iCloud copy of a secret.
        yield* write("docs/edited.md", "new\n")
        yield* write("docs/added.md", "added\n")
        yield* write("docs/.env", "SECRET=1\n")
        yield* write("docs/.env 2", "SECRET=1\n")
        // The folder's own `.gitignore` is off the disk, so Git reads it from the index.
        yield* write("docs/new.key", "SECRET=1\n")
        expect(yield* Effect.promise(() => fs.exists(path.join(root, "docs/.gitignore")))).toBe(false)
        yield* write("docs/gone.md", "old\n")
        yield* git(root, "update-index", "--no-skip-worktree", "docs/gone.md")
        for (const file of ["app/gone.ts", "docs/gone.md"]) yield* Effect.promise(() => fs.rm(path.join(root, file)))
        const index = yield* git(root, "ls-files", "-s", "-v")
        const status = yield* git(root, "status", "--porcelain")

        // Another repository can appear outside the folders after Arena looked for them. As a pattern its
        // name matches `docs/liba`.
        const nested = "docs/lib[ab]"
        const repository = Effect.promise(async () => {
          await $`git init -q ${nested} && git -C ${nested} -c user.name=a -c user.email=a@b -c commit.gpgsign=false commit -q --allow-empty -m nested`.cwd(root).quiet()
        })
        const real = yield* Git.Service
        const racing: Git.Interface = {
          ...real,
          run: (args, opts) =>
            args[0] === "add" ? Effect.andThen(repository, real.run(args, opts)) : real.run(args, opts),
        }
        const base = yield* snapshotBase({ canonical: root }).pipe(Effect.provideService(Git.Service, racing))
        const changes = (tree: string) => git(root, "diff", "--name-status", "--no-renames", "HEAD", tree)
        expect(yield* changes(base.baseTree)).toBe(
          "D\tapp/gone.ts\nA\tdocs/added.md\nM\tdocs/edited.md\nD\tdocs/gone.md",
        )
        expect(yield* changes(base.indexTree)).toBe("")
        // The checkout itself stays sparse and unstaged.
        yield* Effect.promise(() => fs.rm(path.join(root, nested), { recursive: true }))
        expect(yield* git(root, "ls-files", "-s", "-v")).toBe(index)
        expect(yield* git(root, "status", "--porcelain")).toBe(status)
        expect(yield* Effect.promise(() => fs.exists(path.join(root, "docs/hidden.md")))).toBe(false)

        // Without an index nothing marks the hidden files, which must not read as deleted, nor the hidden
        // `.gitignore`, so a new file outside the folders is refused rather than saved with a secret beside it.
        yield* Effect.promise(() => fs.rm(path.join(root, ".git/index")))
        expect(Exit.isFailure(yield* Effect.exit(snapshotBase({ canonical: root })))).toBe(true)
        for (const file of ["added.md", "new.key", ".env", ".env 2"])
          yield* Effect.promise(() => fs.rm(path.join(root, "docs", file)))
        expect(yield* changes((yield* snapshotBase({ canonical: root })).baseTree)).toBe("D\tapp/gone.ts")
      }),
    )
  }

  unreadableModeTest("saves a side that made its worktree sparse and left a merge open outside the folders", () =>
    Effect.gen(function* () {
      const { path: cwd } = yield* scopedTmpdir({ git: true })
      const write = (file: string, content: string) => Effect.promise(() => Bun.write(path.join(cwd, file), content))
      const commit = (content: string) =>
        Effect.gen(function* () {
          yield* write("docs/both.md", `${content}\n`)
          yield* git(cwd, "add", "-A")
          yield* git(cwd, "commit", "-qm", content)
        })
      yield* write("app/a.ts", "a\n")
      yield* write("docs/hidden.md", "hidden\n")
      const caches = ["cache.txt", "zcache.txt", "a[1].log"]
      for (const file of [...caches, "a1.log", "lib/a"]) yield* write(`docs/${file}`, "cache\n")
      yield* commit("base")
      const baseSHA = yield* git(cwd, "rev-parse", "HEAD")
      yield* git(cwd, "checkout", "-qb", "other")
      yield* commit("theirs")
      yield* git(cwd, "checkout", "-q", "-")
      yield* git(cwd, "--literal-pathspecs", "rm", "-q", "--cached", ...caches.map((file) => `docs/${file}`))
      yield* write(".gitignore", "*.log\n")
      yield* write("docs/.gitignore", "*cache.txt\n")
      // It also makes a folder a repository of its own. Git refuses to check the ignore rules in there, and then
      // doesn't answer for the files after it either.
      yield* git(cwd, "rm", "-q", "--cached", "docs/lib/a")
      yield* git(cwd, "init", "-q", "docs/lib")
      const identity = ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "commit.gpgsign=false"]
      yield* git(cwd, "-C", "docs/lib", ...identity, "commit", "-q", "--allow-empty", "-m", "lib")
      yield* commit("ours")
      yield* git(cwd, "sparse-checkout", "set", "--cone", "app")
      yield* Effect.promise(() => $`git merge other`.cwd(cwd).quiet().nothrow())
      // The rule for the first two is off the disk now. The last reads as `a1.log`, which is still tracked.
      expect(yield* Effect.promise(() => fs.exists(path.join(cwd, "docs/.gitignore")))).toBe(false)
      for (const file of caches) yield* write(`docs/${file}`, "cache\n")
      yield* write("docs/added.md", "added\n")
      yield* write("docs/locked.md", "locked\n")
      yield* lock(path.join(cwd, "docs/locked.md"), 0)

      const result = yield* finalize({ worktree: cwd, baseSHA, permanentRef: "refs/battles/sparse-side/a" })
      expect(result.unmergedPaths).toEqual(["docs/both.md"])
      expect(result.leftOutPaths).toEqual(["docs/locked.md"])
      expect(yield* git(cwd, "diff", "--name-status", baseSHA, result.finalCommit)).toBe(
        "A\t.gitignore\nA\tdocs/.gitignore\nA\tdocs/added.md\nM\tdocs/both.md\nA\tdocs/lib\nD\tdocs/lib/a",
      )
    }),
  )

  it.live("snapshots an untracked embedded repository's files as plain files, without its .git", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/.gitignore`, "*.tmp\n", "utf8"))
      yield* Effect.promise(() => $`git add .gitignore && git commit -m ignore`.cwd(canonical.path).quiet())
      const nested = yield* embeddedRepository(canonical.path, "nested", { "nested.txt": "nested\n" })
      yield* Effect.promise(async () => {
        await fs.writeFile(`${nested}/.gitignore`, "build/\n", "utf8")
        await fs.writeFile(`${nested}/untracked.txt`, "untracked\n", "utf8")
        await fs.mkdir(`${nested}/build`)
        await fs.writeFile(`${nested}/build/out.js`, "built\n", "utf8")
        await fs.writeFile(`${nested}/scratch.tmp`, "scratch\n", "utf8")
        await fs.symlink("nested.txt", `${nested}/link.txt`)
      })
      yield* embeddedRepository(nested, "inner", { "inner.txt": "inner\n" })
      // `git add -A` refuses a repository without a commit, which used to fail the whole snapshot.
      yield* Effect.promise(async () => {
        await fs.mkdir(`${canonical.path}/fresh`)
        await $`git init -q`.cwd(`${canonical.path}/fresh`).quiet()
        await fs.writeFile(`${canonical.path}/fresh/main.rs`, "fn main() {}\n", "utf8")
      })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/normal.txt`, "normal\n", "utf8"))

      const base = yield* snapshotBase({
        canonical: canonical.path,
        permanentRef: "refs/battles/turn-6/base",
      })
      const listed = yield* Effect.promise(() =>
        $`git ls-tree -r --full-tree ${base.baseCommit}`.cwd(canonical.path).quiet().text(),
      )
      const entries = Object.fromEntries(
        listed
          .trim()
          .split("\n")
          .map((line) => [line.slice(line.indexOf("\t") + 1), line.split(" ")[0]]),
      )
      expect(entries).toEqual({
        ".gitignore": "100644",
        "fresh/main.rs": "100644",
        "nested/.gitignore": "100644",
        "nested/inner/inner.txt": "100644",
        "nested/link.txt": "120000",
        "nested/nested.txt": "100644",
        "nested/untracked.txt": "100644",
        "normal.txt": "100644",
      })
      expect(yield* Effect.promise(() => fs.readFile(`${nested}/nested.txt`, "utf8"))).toBe("nested\n")
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "?? fresh/\n?? nested/\n?? normal.txt",
      )
    }),
  )

  it.live("hands a contestant an embedded repository's files and votes its edits back into that repository", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base, nested } = yield* embeddedRepositoryBattle
      yield* Effect.promise(async () => {
        expect(await fs.readFile(`${candidate.path}/nested/nested.txt`, "utf8")).toBe("nested\n")
        expect(await fs.lstat(`${candidate.path}/nested/.git`).catch(() => undefined)).toBeUndefined()
        await fs.writeFile(`${candidate.path}/nested/nested.txt`, "winner\n", "utf8")
        await fs.writeFile(`${candidate.path}/nested/added.txt`, "added\n", "utf8")
      })
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/embedded/a",
      })
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        frozenHead: base.frozenHead,
        baseWorkingTree: base.baseTree,
        baseIndexTree: base.indexTree,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/embedded/a-safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "?? nested/",
      )
      expect((yield* Effect.promise(() => $`git status --short`.cwd(nested).quiet().text())).trim()).toBe(
        "M nested.txt\n?? added.txt",
      )
    }),
  )

  it.live("refuses a winner that replaces an embedded repository's directory with a file", () =>
    Effect.gen(function* () {
      const { canonical, candidate, base, nested } = yield* embeddedRepositoryBattle
      yield* Effect.promise(async () => {
        await fs.rm(`${candidate.path}/nested`, { recursive: true })
        await fs.writeFile(`${candidate.path}/nested`, "a file now\n", "utf8")
      })
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        permanentRef: "refs/battles/embedded/b",
      })
      const refused = yield* Effect.exit(
        promoteWinnerState({
          canonical: canonical.path,
          frozenHead: base.frozenHead,
          baseWorkingTree: base.baseTree,
          baseIndexTree: base.indexTree,
          resultCommit: result.finalCommit,
          finalIndexTree: result.finalIndexTree,
          safetyRef: "refs/battles/embedded/b-safety",
        }),
      )
      expect(Exit.isFailure(refused)).toBe(true)
      if (Exit.isFailure(refused)) {
        const error = Cause.squash(refused.cause)
        expect(error).toBeInstanceOf(OperationError)
        expect((error as OperationError).operation).toBe("write_over_embedded_repository")
      }
      expect((yield* Effect.promise(() => $`git log --format=%s`.cwd(nested).quiet().text())).trim()).toBe("nested")
    }),
  )

  it.live("inspectCanonical reports unmerged paths instead of failing on write-tree", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const trunk = (
        yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())
      ).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/f`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add f && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git checkout -b side`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/f`, "side\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am side`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git checkout ${trunk}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/f`, "trunk\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am trunk`.cwd(canonical.path).quiet())
      const merged = yield* Effect.promise(() => $`git merge side`.cwd(canonical.path).quiet().nothrow())
      expect(merged.exitCode).not.toBe(0)
      const unmerged = (yield* Effect.promise(() => $`git ls-files -u`.cwd(canonical.path).quiet().text()))
        .trim()
        .split("\n")
      expect(unmerged).toHaveLength(3)

      const conflicted = yield* inspectCanonical(canonical.path)
      expect(conflicted.conflicts).toEqual(["f"])
      expect(conflicted.indexTree).toBeUndefined()

      const refused = yield* Effect.exit(snapshotBase({ canonical: canonical.path }))
      expect(Exit.isFailure(refused)).toBe(true)
      if (Exit.isFailure(refused)) {
        const failure = Cause.squash(refused.cause)
        expect(failure).toBeInstanceOf(OperationError)
        expect((failure as OperationError).message).toContain("Unresolved merge conflicts: f")
        // startTurnUnlocked branches on both of these to refuse one battle instead of blocking
        // the chat, so they are a contract, not an implementation detail.
        expect((failure as OperationError).operation).toBe(TRUNK_CONFLICT_OPERATION)
        expect((failure as OperationError).paths).toEqual(["f"])
      }

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/f`, "resolved\n", "utf8"))
      yield* Effect.promise(() => $`git add f`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git commit -m merged`.cwd(canonical.path).quiet())
      const resolved = yield* inspectCanonical(canonical.path)
      expect(resolved.conflicts).toEqual([])
      expect(resolved.indexTree).toBeDefined()
    }),
  )

  it.live("inspectCanonical reads the staged tree without taking index.lock", () =>
    Effect.gen(function* () {
      // Another chat's vote holds the lock while it writes the shared checkout. The stream poll
      // inspects every chat's checkout, and taking the lock here is what made that vote fail.
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(canonical.path).quiet())
      const expected = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      const lock = `${canonical.path}/.git/index.lock`
      yield* Effect.promise(() => fs.writeFile(lock, "", "utf8"))

      const state = yield* inspectCanonical(canonical.path)
      expect(state.indexTree).toBe(expected)
      // The lock is still the holder's: nothing was written over or beside it.
      expect(yield* Effect.promise(() => fs.readFile(lock, "utf8"))).toBe("")
      yield* Effect.promise(() => fs.rm(lock))
      const status = yield* Effect.promise(() => $`git status --porcelain`.cwd(canonical.path).quiet().text())
      expect(status.trim()).toBe("A  staged.txt")
    }),
  )

  it.live("looks for new files in a checkout unless a vote asks", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/new.txt`, "new\n", "utf8"))
      const { git, calls } = yield* recordingGit
      yield* inspectCanonical(canonical.path, { newFiles: false }).pipe(Effect.provideService(Git.Service, git))
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.filter(looksForNewFiles)).toEqual([])
      yield* inspectCanonical(canonical.path).pipe(Effect.provideService(Git.Service, git))
      expect(calls.filter(looksForNewFiles)).toHaveLength(1)
    }),
  )

  for (const [name, object, stage] of [
    ["the tree of HEAD", "HEAD^{tree}", false],
    ["a folder of HEAD while something is staged", "HEAD:folder", true],
  ] as const)
    it.live(`refuses a checkout with ${name} damaged`, () =>
      Effect.gen(function* () {
        const root = (yield* scopedTmpdir({ git: true })).path
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(root, "folder"))
          await fs.writeFile(path.join(root, "folder", "a.txt"), "a\n")
          await $`git add -A && git commit -q -m folder`.cwd(root).quiet()
          if (stage) await $`echo b > folder/b.txt && git add -A`.cwd(root).quiet()
          const oid = (await $`git rev-parse ${object}`.cwd(root).quiet().text()).trim()
          const file = path.join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2))
          await fs.chmod(file, 0o644)
          await fs.writeFile(file, "damaged")
        })
        const refused = yield* inspectCanonical(root, { newFiles: false }).pipe(Effect.flip)
        expect(ArenaGitCorruption.isCorruption(refused.message)).toBe(true)
      }),
    )

  it.live("refuses a checkout with a submodule on a damaged commit", () =>
    Effect.gen(function* () {
      const library = (yield* scopedTmpdir({ git: true })).path
      const root = (yield* scopedTmpdir({ git: true })).path
      yield* Effect.promise(async () => {
        await $`git -c protocol.file.allow=always submodule --quiet add ${library} lib && git commit -q -m submodule`
          .cwd(root)
          .quiet()
        const lib = path.join(root, "lib")
        await $`git config user.name x && git config user.email x@x`.cwd(lib).quiet()
        await $`echo a > a.txt && git add a.txt && git -c commit.gpgsign=false commit -q -m next`.cwd(lib).quiet()
        const oid = (await $`git rev-parse ${"HEAD^{tree}"}`.cwd(lib).quiet().text()).trim()
        await fs.rm(path.join(root, ".git", "modules", "lib", "objects", oid.slice(0, 2), oid.slice(2)))
      })
      const refused = yield* inspectCanonical(root, { newFiles: false }).pipe(Effect.flip)
      expect((refused as OperationError).operation).toBe("read_canonical_status")
    }),
  )

  it.live("refuses a checkout with a damaged worktree inside a submodule", () =>
    Effect.gen(function* () {
      const library = (yield* scopedTmpdir({ git: true })).path
      const root = (yield* scopedTmpdir({ git: true })).path
      yield* Effect.promise(async () => {
        await $`git -c protocol.file.allow=always submodule --quiet add ${library} lib && git commit -q -m submodule`
          .cwd(root)
          .quiet()
        await $`git worktree add -q --detach copy`.cwd(path.join(root, "lib")).quiet()
      })
      yield* inspectCanonical(root, { newFiles: false })
      yield* Effect.promise(() => fs.truncate(path.join(root, ".git/modules/lib/worktrees/copy/commondir")))
      const refused = yield* inspectCanonical(root, { newFiles: false }).pipe(Effect.flip)
      expect((refused as OperationError).operation).toBe("read_canonical_status")
    }),
  )

  it.live("reports the common Git directory and deterministic battle refs", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const state = yield* repositoryKey(canonical.path)
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      expect(path.resolve(state)).toBe(path.join(canonical.path, ".git"))
      expect(yield* containsCommit({ repository: canonical.path, commit: head })).toBe(true)
      expect(yield* containsCommit({ repository: canonical.path, commit: "0".repeat(40) })).toBe(false)
      expect(sideBranchName("chat-123", "a")).toBe("agent-duel/chat-123-agent-a")
      expect(battleRefs("chat-123", 4)).toEqual({
        base: "refs/battles/chat-123/turn-4/base",
        a: "refs/battles/chat-123/turn-4/a",
        b: "refs/battles/chat-123/turn-4/b",
        selected: "refs/battles/chat-123/turn-4/selected",
      })
    }),
  )

  it.live("resets and attaches one persistent side branch without bypassing worktree safety", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      const branch = sideBranchName("chat-branch", "a")
      const reset = yield* resetSideBranch({ repository: canonical.path, branch, baseCommit: base })
      expect(reset).toEqual({ branch, baseCommit: base })
      const prepared = yield* prepareSideBranch({ repository: canonical.path, branch, baseCommit: base })
      expect(prepared.baseCommit).toBe(base)
      const attached = yield* attachSideBranch({ repository: canonical.path, branch, baseCommit: base, worktree: candidate.path })
      expect(attached).toEqual({ branch, baseCommit: base, worktree: candidate.path })
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/stale-generated.cache`, "stale\n"))
      yield* refreshAttachedSide({
        repository: canonical.path,
        branch,
        baseCommit: base,
        worktree: candidate.path,
      })
      expect(yield* Effect.promise(() => fs.lstat(`${candidate.path}/stale-generated.cache`).catch(() => undefined))).toBeUndefined()
      const repeated = yield* Effect.exit(
        resetSideBranch({ repository: canonical.path, branch, baseCommit: base }),
      )
      expect(Exit.isFailure(repeated)).toBe(true)
    }),
  )

  it.live("pins the selected result separately from the canonical tree", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/selected.txt`, "selected\n", "utf8"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: base, permanentRef: "refs/battles/turn-7/a" })
      expect(yield* selectResult({ canonical: canonical.path, selectedRef: "refs/battles/turn-7/selected", resultCommit: result.finalCommit })).toBe(
        result.finalCommit,
      )
      expect((yield* Effect.promise(() => $`git rev-parse refs/battles/turn-7/selected`.cwd(canonical.path).quiet().text())).trim()).toBe(
        result.finalCommit,
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/selected.txt`, "replacement\n", "utf8"))
      const replacement = yield* finalize({
        worktree: candidate.path,
        baseSHA: base,
        permanentRef: "refs/battles/turn-7/a",
        expectedPermanentCommit: result.finalCommit,
      })
      const overwrite = yield* Effect.exit(
        selectResult({
          canonical: canonical.path,
          selectedRef: "refs/battles/turn-7/selected",
          resultCommit: replacement.finalCommit,
        }),
      )
      expect(Exit.isFailure(overwrite)).toBe(true)
      expect(
        (
          yield* Effect.promise(() =>
            $`git rev-parse refs/battles/turn-7/selected`.cwd(canonical.path).quiet().text(),
          )
        ).trim(),
      ).toBe(result.finalCommit)
    }),
  )

  it.live("applies overlapping edits as a normal three-way conflict and preserves HEAD and index", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/conflict.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add conflict.txt && git commit -m seed`.cwd(canonical.path).quiet())
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      const base = yield* snapshotBase({ canonical: canonical.path, permanentRef: "refs/battles/turn-8/base" })
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${base.baseCommit}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/conflict.txt`, "winner\n", "utf8"))
      const result = yield* finalize({ worktree: candidate.path, baseSHA: base.baseCommit, permanentRef: "refs/battles/turn-8/a" })
      const indexTree = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/conflict.txt`, "canonical\n", "utf8"))
      const applied = yield* applySnapshot({
        canonical: canonical.path,
        expectedCanonicalHead: head,
        expectedBranch: branch,
        expectedBaseCommit: base.baseCommit,
        expectedBaseTree: base.baseTree,
        expectedIndexTree: indexTree,
        resultCommit: result.finalCommit,
      })
      expect(applied.previousHead).toBe(head)
      expect(applied.resultingHead).toBe(head)
      expect(applied.conflicts).toEqual(["conflict.txt"])
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(head)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(branch)
      expect((yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()).toBe(indexTree)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/conflict.txt`, "utf8"))).toContain("<<<<<<<")
    }),
  )

  it.live("removes Arena refs a crash left broken, so fetches into the checkout work again", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const source = yield* scopedTmpdir({ git: true })
      const git = (command: string) =>
        Effect.promise(() => $`sh -c ${command}`.cwd(canonical.path).quiet().nothrow())
      // Not through `sh -c`, which would read a Windows path's backslashes as escapes.
      const fetch = (...flags: string[]) =>
        Effect.promise(() =>
          $`git fetch ${flags} --no-tags --no-write-fetch-head ${source.path} HEAD:refs/probe`
            .cwd(canonical.path)
            .quiet()
            .nothrow(),
        )
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const missing = "1234567890123456789012345678901234567890"
      const refs = `${canonical.path}/.git/refs`
      yield* Effect.promise(async () => {
        await fs.mkdir(`${refs}/battles/crashed/turn-0`, { recursive: true })
        await fs.mkdir(`${refs}/agent-duel/start/heads`, { recursive: true })
        await fs.mkdir(`${refs}/heads/agent-duel`, { recursive: true })
        // What an interrupted write leaves: an empty file, a block of zeros, a name of an object
        // that never reached the disk.
        await fs.writeFile(`${refs}/battles/crashed/turn-0/base`, "")
        await fs.writeFile(`${refs}/agent-duel/start/heads/main`, Buffer.alloc(41))
        await fs.writeFile(`${refs}/heads/agent-duel/side-a`, `${missing}\n`)
      })
      yield* git(`git update-ref refs/battles/kept/turn-0/base ${head}`)
      // The developer's own refs are theirs to repair, broken or not.
      yield* Effect.promise(() => fs.writeFile(`${refs}/heads/broken-by-user`, ""))
      const blocked = yield* fetch()
      expect(blocked.stderr.toString()).toContain("bad object")

      const removed = yield* removeBrokenPrivateRefs(canonical.path)

      expect(removed.toSorted((a, b) => a.localeCompare(b))).toEqual([
        "refs/agent-duel/start/heads/main",
        "refs/battles/crashed/turn-0/base",
        "refs/heads/agent-duel/side-a",
      ])
      expect((yield* git("git rev-parse refs/battles/kept/turn-0/base")).text().trim()).toBe(head)
      expect(yield* Effect.promise(() => fs.readFile(`${refs}/heads/broken-by-user`, "utf8"))).toBe("")
      yield* Effect.promise(() => fs.rm(`${refs}/heads/broken-by-user`))
      const fetched = yield* fetch("--quiet")
      expect({ exitCode: fetched.exitCode, stderr: fetched.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" })
      expect(yield* removeBrokenPrivateRefs(canonical.path)).toEqual([])
    }),
  )

  it.live("removes a packed Arena ref whose object is missing", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/battles/packed/turn-0/base ${head}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git pack-refs --all`.cwd(canonical.path).quiet())
      const packed = `${canonical.path}/.git/packed-refs`
      const missing = "1234567890123456789012345678901234567890"
      yield* Effect.promise(async () =>
        fs.writeFile(
          packed,
          (await fs.readFile(packed, "utf8")).replace(`${head} refs/battles/packed`, `${missing} refs/battles/packed`),
        ),
      )

      expect(yield* removeBrokenPrivateRefs(canonical.path)).toEqual(["refs/battles/packed/turn-0/base"])
      expect(yield* Effect.promise(() => fs.readFile(packed, "utf8"))).not.toContain("refs/battles/packed")
    }),
  )

  it.live("imports result and index-tree refs from an isolated repository without moving the canonical branch", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const source = yield* scopedTmpdir({ git: true })
      const canonicalHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${source.path}/result.txt`, "result\n", "utf8"))
      yield* Effect.promise(() => $`git add result.txt`.cwd(source.path).quiet())
      yield* Effect.promise(() => $`git commit -m result`.cwd(source.path).quiet())
      const expectedCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(source.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/private/result ${expectedCommit}`.cwd(source.path).quiet())
      yield* Effect.promise(() => $`git fetch --no-tags ${source.path} HEAD`.cwd(canonical.path).quiet())
      const fetchHeadBefore = yield* Effect.promise(() => fs.readFile(`${canonical.path}/.git/FETCH_HEAD`, "utf8"))
      const imported = yield* importResultRef({
        canonical: canonical.path,
        sourceRepository: source.path,
        sourceRef: "refs/private/result",
        destinationRef: "refs/battles/imported/a",
        expectedCommit,
      })
      expect(imported).toBe(expectedCommit)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(
        canonicalHead,
      )
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(branch)
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/.git/FETCH_HEAD`, "utf8"))).toBe(fetchHeadBefore)
      expect((yield* Effect.promise(() => $`git rev-parse refs/battles/imported/a`.cwd(canonical.path).quiet().text())).trim()).toBe(
        expectedCommit,
      )

      const expectedTree = (yield* Effect.promise(() => $`git write-tree`.cwd(source.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/private/result-index ${expectedTree}`.cwd(source.path).quiet())
      expect(
        yield* importResultRef({
          canonical: canonical.path,
          sourceRepository: source.path,
          sourceRef: "refs/private/result-index",
          destinationRef: "refs/battles/imported/a-index",
          expectedCommit: expectedTree,
          objectType: "tree",
        }),
      ).toBe(expectedTree)

      yield* Effect.promise(() => fs.writeFile(`${source.path}/staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(source.path).quiet())
      const nextTree = (yield* Effect.promise(() => $`git write-tree`.cwd(source.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/private/result-index ${nextTree} ${expectedTree}`.cwd(source.path).quiet())
      expect(
        yield* importResultRef({
          canonical: canonical.path,
          sourceRepository: source.path,
          sourceRef: "refs/private/result-index",
          destinationRef: "refs/battles/imported/a-index",
          expectedCommit: nextTree,
          expectedDestinationCommit: expectedTree,
          objectType: "tree",
        }),
      ).toBe(nextTree)
      expect(
        (yield* Effect.promise(() => $`git rev-parse refs/battles/imported/a-index^{tree}`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(nextTree)
    }),
  )

  it.live("creates and checks out a winner branch while preserving exact commits and residual state", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      const winnerBranch = "arena-winner-feature"
      yield* Effect.promise(() => $`git switch -c ${winnerBranch}`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner commit\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt && git commit -m winner`.cwd(candidate.path).quiet())
      const winnerCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()

      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/base.txt`, "winner residual\n", "utf8"))
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/staged.txt`, "staged residual\n", "utf8"))
      yield* Effect.promise(() => $`git add staged.txt`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/untracked.txt`, "untracked residual\n", "utf8"))
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/branch-switch/a",
      })
      expect(result.branch).toBe(winnerBranch)
      expect(result.agentCommits).toEqual([winnerCommit])
      expect(result.fullyCommitted).toBe(false)
      // Production contestants use isolated repositories, so their branch ref is not already
      // present in the canonical repository when the result objects are imported.
      yield* Effect.promise(() => $`git switch --detach ${winnerCommit}`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --delete --force ${winnerBranch}`.cwd(canonical.path).quiet())

      const promotionInput = {
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent" as const, agent: result.rawHead },
        safetyRef: "refs/battles/branch-switch/a-safety",
        targetBranch: winnerBranch,
      }
      const promoted = yield* promoteWinnerState(promotionInput)
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(winnerCommit)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(
        winnerBranch,
      )
      expect((yield* Effect.promise(() => $`git rev-parse ${winnerBranch}`.cwd(canonical.path).quiet().text())).trim()).toBe(
        winnerCommit,
      )
      expect((yield* Effect.promise(() => $`git rev-parse ${winnerCommit}^`.cwd(canonical.path).quiet().text())).trim()).toBe(
        frozenHead,
      )
      const status = yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())
      expect(status).toContain(" M base.txt\n")
      expect(status).toContain("A  staged.txt\n")
      expect(status).toContain("?? untracked.txt\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/base.txt`, "utf8"))).toBe("winner residual\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/staged.txt`, "utf8"))).toBe("staged residual\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/untracked.txt`, "utf8"))).toBe("untracked residual\n")
      const finalIndex = (yield* Effect.promise(() => $`git write-tree`.cwd(canonical.path).quiet().text())).trim()
      expect(finalIndex).toBe(result.finalIndexTree)
    }),
  )

  it.live("restores the original branch and public state after an interrupted branch promotion", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )

      const winnerBranch = "arena-interrupted-feature"
      yield* Effect.promise(() => $`git switch -c ${winnerBranch}`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt && git commit -m winner`.cwd(candidate.path).quiet())
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/branch-recovery/a",
      })
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --delete --force ${winnerBranch}`.cwd(canonical.path).quiet())

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public-staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add public-staged.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public-untracked.txt`, "untracked\n", "utf8"))
      const safetyRef = "refs/battles/branch-recovery/public-safety"
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: winnerBranch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent", start: frozenHead, agent: result.rawHead },
        safetyRef,
        retainSafetyRef: true,
      })
      expect(promoted.conflicts).toEqual([])
      expect((yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()).toBe(winnerBranch)

      expect(
        yield* recoverFailedPromotion({
          canonical: canonical.path,
          safetyRef,
          expectedBranch: canonicalBranch,
          targetBranch: winnerBranch,
        }),
      ).toBe(true)
      expect((yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()).toBe(canonicalBranch)
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(
        frozenHead,
      )
      expect((yield* Effect.promise(() =>
        $`git show-ref --verify --quiet refs/heads/${winnerBranch}`.cwd(canonical.path).quiet().nothrow(),
      )).exitCode).toBe(1)
      const status = yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())
      expect(status).toContain("A  public-staged.txt\n")
      expect(status).toContain("?? public-untracked.txt\n")
    }),
  )

  it.live("moves an existing winner branch with unrelated history only as the review decided", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      const winnerBranch = "arena-existing-feature"
      yield* Effect.promise(() => $`git switch -c ${winnerBranch}`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt && git commit -m winner`.cwd(candidate.path).quiet())
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/branch-switch/b",
      })
      const winnerCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())

      // The branch name now points at an unrelated root. Promotion must leave it intact.
      const baseTree = (yield* Effect.promise(() => $`git rev-parse ${frozenHead}^{tree}`.cwd(canonical.path).quiet().text())).trim()
      const incompatibleCommit = (yield* Effect.promise(() => $`git commit-tree ${baseTree} -m incompatible`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git branch --force ${winnerBranch} ${incompatibleCommit}`.cwd(canonical.path).quiet())
      const beforeHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()

      const promotionInput = {
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/branch-switch/b-safety",
        targetBranch: winnerBranch,
        retainSafetyRef: true,
      }
      // Keeping the developer's branch switches to it and leaves its unrelated history alone.
      const kept = yield* promoteWinnerState({
        ...promotionInput,
        dryRun: true,
        checkoutAction: { action: "yours", start: frozenHead, agent: winnerCommit },
      })
      expect(kept.resultingHead).toBe(incompatibleCommit)
      expect(
        (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(beforeHead)

      // Taking the agent's branch replaces it, and the safety refs keep what it replaced.
      const taken = yield* promoteWinnerState({
        ...promotionInput,
        checkoutAction: { action: "agent", start: frozenHead, agent: winnerCommit },
      })
      expect(taken.resultingHead).toBe(winnerCommit)
      expect(
        (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(winnerBranch)
      expect(
        (yield* Effect.promise(() =>
          $`git rev-parse refs/battles/branch-switch/b-safety-target-existing`.cwd(canonical.path).quiet().text(),
        )).trim(),
      ).toBe(incompatibleCommit)
      expect(winnerCommit).not.toBe(incompatibleCommit)
    }),
  )

  it.live("mirrors again from a fresh listing when a canonical ref goes away before the fetch", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git clone --bare --quiet ${canonical.path} ${host}`.quiet())
      // Created after the host, so the mirror has to fetch it.
      yield* Effect.promise(() => $`git commit --allow-empty -m pruned`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/pruned HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git reset --hard HEAD~1`.cwd(canonical.path).quiet())

      // An editor's `git fetch --prune` deletes the remote ref between the listing and the fetch.
      const git = yield* Git.Service
      let fetches = 0
      const pruning: Git.Interface = {
        ...git,
        run: (args, options) =>
          args[0] === "fetch" && fetches++ === 0
            ? Effect.promise(() => $`git update-ref -d refs/remotes/origin/pruned`.cwd(canonical.path).quiet()).pipe(
                Effect.andThen(git.run(args, options)),
              )
            : git.run(args, options),
      }
      const mirrored = yield* mirrorCanonicalRefs({ canonical: canonical.path, host }).pipe(
        Effect.provideService(Git.Service, pruning),
      )

      expect(fetches).toBe(2)
      expect(mirrored.deleted).toBe(0)
      const refs = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text()))
        .trim()
        .split("\n")
      expect(refs).not.toContain("refs/remotes/origin/pruned")
    }),
  )

  it.live("mirrors canonical branches, remote refs, tags, and origin into a contestant host", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      const side = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const feature = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git tag v1`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git update-ref refs/battles/chat/turn-1/base HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch agent-duel/other-agent-b HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git remote add origin https://example.invalid/repo.git`.cwd(canonical.path).quiet())

      // A minimal host fixture, enough to exercise the mirror on its own: a bare repository that
      // borrows objects, and a side worktree checked out on the developer's exact branch name.
      // Production copies the git directory instead; the neighbouring test models that.
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      // A separate repository has none of the fixture's identity config; commits below need it.
      yield* Effect.promise(() => $`git config user.name arena-test`.cwd(host).quiet())
      yield* Effect.promise(() => $`git config user.email arena-test@localhost`.cwd(host).quiet())
      yield* Effect.promise(() => fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"))
      yield* Effect.promise(() => $`git worktree add -b ${feature} ${side.path}/tree ${frozenHead}`.cwd(host).quiet())
      yield* Effect.promise(() => fs.writeFile(`${side.path}/tree/side.txt`, "side\n", "utf8"))
      yield* Effect.promise(() => $`git add side.txt && git commit -m side`.cwd(`${side.path}/tree`).quiet())
      const sideTip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(`${side.path}/tree`).quiet().text())).trim()

      const first = yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect(first.origin).toBe(true)
      expect(first.deleted).toBe(0)
      const refs = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text())).trim().split("\n")
      expect(refs).toContain("refs/heads/arena-main")
      expect(refs).toContain("refs/remotes/origin/arena-main")
      expect(refs).toContain("refs/tags/v1")
      expect(refs).not.toContain("refs/battles/chat/turn-1/base")
      expect(refs).not.toContain("refs/heads/agent-duel/other-agent-b")
      // The side's checked-out branch keeps the side's own commit.
      expect((yield* Effect.promise(() => $`git rev-parse ${feature}`.cwd(host).quiet().text())).trim()).toBe(sideTip)
      expect((yield* Effect.promise(() => $`git config --get remote.origin.url`.cwd(host).quiet().text())).trim()).toBe(
        "https://example.invalid/repo.git",
      )
      expect((yield* Effect.promise(() => $`git config --get-all remote.origin.fetch`.cwd(host).quiet().text())).trim()).toBe(
        "+refs/heads/*:refs/remotes/origin/*",
      )

      // A contestant can now merge a canonical branch by name.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/main.txt`, "main\n", "utf8"))
      yield* Effect.promise(() => $`git add main.txt && git commit -m main-only`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git reset --hard ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch --delete --force agent-duel/other-agent-b`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git tag --delete v1`.cwd(canonical.path).quiet())
      // A host-only branch that no worktree has checked out does not survive the next mirror.
      yield* Effect.promise(() => $`git branch contestant-backup HEAD`.cwd(`${side.path}/tree`).quiet())
      const second = yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect(second.deleted).toBe(2)
      const merged = yield* Effect.promise(() =>
        $`git merge --no-edit arena-main`.cwd(`${side.path}/tree`).quiet().nothrow(),
      )
      expect(merged.exitCode).toBe(0)
      expect(yield* Effect.promise(() => fs.readFile(`${side.path}/tree/main.txt`, "utf8"))).toBe("main\n")
      const after = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text())).trim().split("\n")
      expect(after).not.toContain("refs/tags/v1")
      expect(after).not.toContain("refs/heads/contestant-backup")

      // A branch replaced by a nested name under it needs the delete before the update: git refuses
      // to delete `refs/heads/foo` and create `refs/heads/foo/bar` in one transaction.
      yield* Effect.promise(() => $`git branch --delete --force arena-main`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main/nested HEAD`.cwd(canonical.path).quiet())
      const third = yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect(third.origin).toBe(true)
      expect(third.deleted).toBe(1)
      expect(third.updated).toBe(1)
      const nested = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text())).trim().split("\n")
      expect(nested).toContain("refs/heads/arena-main/nested")
      expect(nested).not.toContain("refs/heads/arena-main")
    }),
  )

  it.live("keeps origin fetchable and refuses contestant pushes across repeated setup", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      const host = `${hostDir.path}/host.git`
      const config = (cwd: string, args: string) =>
        Effect.promise(() => $`git config ${{ raw: args }}`.cwd(cwd).quiet().nothrow().text()).pipe(
          Effect.map((text) => text.trim()),
        )
      yield* Effect.promise(() => $`git commit --allow-empty -m base`.cwd(canonical.path).quiet())
      const remote = `${hostDir.path}/remote.git`
      yield* Effect.promise(() => $`git clone --bare ${canonical.path} ${remote}`.quiet())
      yield* Effect.promise(() => $`git remote add origin ${remote}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git config --add remote.origin.fetch ${"+refs/tags/*:refs/tags/*"}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git config remote.origin.pushurl https://example.invalid/push.git`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      yield* Effect.promise(() => fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"))
      // A host whose origin is stale in every key.
      yield* Effect.promise(() => $`git config remote.origin.url https://example.invalid/old.git`.cwd(host).quiet())
      yield* Effect.promise(() => $`git config remote.origin.fetch +refs/heads/main:refs/remotes/origin/main`.cwd(host).quiet())
      yield* Effect.promise(() => $`git config --add remote.origin.pushurl ${remote}`.cwd(host).quiet())
      yield* Effect.promise(() => $`git config --add remote.origin.pushurl https://example.invalid/old-push.git`.cwd(host).quiet())

      expect((yield* mirrorCanonicalRefs({ canonical: canonical.path, host })).origin).toBe(true)
      expect(yield* config(host, "--get-all remote.origin.url")).toBe(remote)
      expect(yield* config(host, "--get-all remote.origin.fetch")).toBe(
        "+refs/heads/*:refs/remotes/origin/*\n+refs/tags/*:refs/tags/*",
      )
      const disabled = pathToFileURL(path.join(host, "HEAD", "push-disabled-during-battle")).href
      expect(yield* config(host, "--get-all remote.origin.pushurl")).toBe(disabled)
      expect(yield* config(canonical.path, "--get-all remote.origin.pushurl")).toBe("https://example.invalid/push.git")
      yield* Effect.promise(() => $`git fetch origin`.cwd(host).quiet())
      const push = yield* Effect.promise(() => $`git push origin FETCH_HEAD:refs/heads/contestant`.cwd(host).quiet().nothrow())
      expect(push.exitCode).not.toBe(0)
      expect(push.stderr.toString()).toContain("push-disabled-during-battle")
      const refs = yield* Effect.promise(() => $`git for-each-ref --format="%(refname)" refs/heads/contestant`.cwd(remote).quiet().text())
      expect(refs).toBe("")

      // Nothing differs now, so nothing is written.
      const before = (yield* Effect.promise(() => fs.stat(`${host}/config`))).mtimeMs
      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect((yield* Effect.promise(() => fs.stat(`${host}/config`))).mtimeMs).toBe(before)

      // Git would fall back to the fetch URL without an explicit contestant push URL.
      yield* Effect.promise(() => $`git config --unset remote.origin.pushurl`.cwd(canonical.path).quiet())
      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect(yield* config(host, "--get-all remote.origin.pushurl")).toBe(disabled)
      expect(yield* config(host, "--get-all remote.origin.url")).toBe(remote)

      // Preserve the existing refusal for ambiguous fetch URLs.
      yield* Effect.promise(() => $`git config --add remote.origin.url ${remote}`.cwd(host).quiet())
      const refused = yield* Effect.exit(mirrorCanonicalRefs({ canonical: canonical.path, host }))
      expect(Exit.isFailure(refused)).toBe(true)
    }),
  )

  it.live("publishes only a verified contestant commit to its recorded origin branch", () =>
    Effect.gen(function* () {
      const canonical = (yield* scopedTmpdir({ git: true })).path
      const tmp = (yield* scopedTmpdir()).path
      const remote = path.join(tmp, "remote.git")
      const worktree = path.join(tmp, "contestant worktree")
      yield* Effect.promise(() => $`git clone --bare ${canonical} ${remote}`.quiet())
      yield* Effect.promise(() => $`git remote add origin ${remote}`.cwd(canonical).quiet())
      yield* Effect.promise(() => $`git commit --allow-empty -m winner`.cwd(canonical).quiet())
      yield* Effect.promise(() => $`git clone ${canonical} ${worktree}`.quiet())
      const target = yield* originTarget(canonical)
      const tip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical).quiet().text())).trim()
      const disabled = pathToFileURL(path.join(worktree, ".git", "HEAD", "push-disabled-during-battle")).href
      yield* Effect.promise(() => $`git config remote.origin.pushurl ${disabled}`.cwd(worktree).quiet())
      yield* Effect.promise(() =>
        $`git config arena.originPushFingerprint ${target!.fingerprint}`.cwd(worktree).quiet(),
      )
      const shellEnv = { ...process.env }
      if (process.platform === "win32") {
        shellEnv.BASH_ENV = path.join(tmp, "user bash startup").replaceAll("\\", "/")
        yield* Effect.promise(() => fs.writeFile(shellEnv.BASH_ENV!, "export ARENA_TEST_SOURCED=yes\n"))
      }
      const env = yield* Effect.promise(() => contestantGitEnvironment(tmp, worktree, shellEnv))
      if (env.ARENA_GIT_BASH) {
        const startup = yield* Effect.promise(() =>
          $`${env.ARENA_GIT_BASH} -c ${'echo "$ARENA_TEST_SOURCED"; type -P git'}`
            .env({ ...shellEnv, ...env }).cwd(worktree).quiet().text(),
        )
        expect(startup.trim().split(/\r?\n/)[0]).toBe("yes")
        expect(startup).toContain("arena-git-")
      }
      expect(env.PATH?.split(path.delimiter).slice(1).join(path.delimiter)).toBe(process.env.PATH)
      const nested = yield* Effect.promise(() => contestantGitEnvironment(tmp, worktree, { ...process.env, ...env }))
      expect(nested.ARENA_REAL_GIT).toBe(env.ARENA_REAL_GIT)
      expect(nested.PATH).toBe(env.PATH)
      for (const args of [
        ["pr", "create"],
        ["pr", "new"],
        ["--repo", "example/notes", "pr", "create"],
        ["api", "-X", "POST", "repos/example/notes/pulls"],
      ]) {
        const refused = yield* Effect.promise(() =>
          $`${env.ARENA_GIT_BASH ?? "sh"} -c ${'gh "$@"'} sh ${args}`
            .env({ ...process.env, ...env })
            .cwd(worktree)
            .quiet()
            .nothrow(),
        )
        expect(refused.exitCode).toBe(1)
        expect(refused.stderr.toString()).toContain("Pull request creation is disabled during a battle")
        expect(refused.stderr.toString()).toContain("Do not retry this request.")
      }
      const push = (args: string[]) =>
        Effect.promise(() =>
          $`${env.ARENA_GIT_BASH ?? "sh"} -c ${'git push "$@"'} sh ${args}`
            .env({ ...process.env, ...env })
            .cwd(worktree)
            .quiet()
            .nothrow(),
        )
      for (const args of [
        [remote, "HEAD:fixture"],
        ["--force", "origin", "HEAD:fixture"],
        ["--dry-run", "origin", "HEAD:fixture"],
        ["origin", "HEAD:fixture", ":other"],
        ["origin", ":fixture"],
        ["origin", "HEAD:refs/tags/test"],
      ]) {
        const refusal = yield* push(args)
        expect(refusal.exitCode).not.toBe(0)
        expect(refusal.stderr.toString()).toContain("Remote writes are disabled")
      }
      expect(yield* readPushProposal(tmp, worktree, tip)).toBeNull()
      yield* Effect.promise(() =>
        $`git config remote.origin.push refs/heads/main:refs/heads/different`.cwd(worktree).quiet(),
      )
      yield* push(["origin", "HEAD"])
      expect(yield* readPushProposal(tmp, worktree, tip)).toBeNull()
      yield* Effect.promise(() => $`git config --unset-all remote.origin.push`.cwd(worktree).quiet())
      const branch = (yield* Effect.promise(() => $`git symbolic-ref HEAD`.cwd(worktree).quiet().text()))
        .trim()
        .slice("refs/heads/".length)
      yield* Effect.promise(() => $`git tag ${branch}`.cwd(worktree).quiet())
      const attemptedHead = yield* push(["origin", "HEAD"])
      expect(attemptedHead.stderr.toString()).toContain("Arena recorded this attempt")
      expect((yield* readPushProposal(tmp, worktree, tip))?.branch).toBe(branch)
      yield* Effect.promise(() => clearPushReceipt(tmp))
      expect(yield* readPushProposal(tmp, worktree, tip)).toBeNull()
      const blocked = yield* push(["origin", "HEAD:fixture"])
      expect(blocked.stderr.toString()).toContain("Remote writes are disabled")
      expect(blocked.stderr.toString()).toContain("Do not retry this push.")
      expect(blocked.exitCode).not.toBe(0)
      if (process.platform === "win32") {
        // A native caller can pass quoting and shell metacharacters as ordinary data.
        const value = 'spaces & %PATH% "quoted" trailing\\'
        const launcher = path.join(env.PATH!.split(path.delimiter)[0], "git.exe")
        const passthrough = Bun.spawnSync([launcher, "-c", "arena.argument=" + value, "config", "--get", "arena.argument"], {
          cwd: worktree,
          env: { ...process.env, ...env },
        })
        expect(passthrough.exitCode).toBe(0)
        expect(passthrough.stdout.toString().trimEnd()).toBe(value)
        for (const shell of [
          ["cmd.exe", "/d", "/c", "git push origin HEAD:fixture"],
          ["powershell.exe", "-NoProfile", "-Command", "git push origin HEAD:fixture; exit $LASTEXITCODE"],
        ]) {
          yield* Effect.promise(() => clearPushReceipt(tmp))
          const attempt = yield* Effect.promise(() =>
            $`${shell}`.env({ ...process.env, ...env }).cwd(worktree).quiet().nothrow(),
          )
          expect(attempt.exitCode).not.toBe(0)
          expect(attempt.stderr.toString()).toContain("Arena recorded this attempt")
          expect((yield* readPushProposal(tmp, worktree, tip))?.branch).toBe("fixture")
        }
      }
      const proposal = yield* readPushProposal(tmp, worktree, tip)
      expect(proposal).toMatchObject({ commit: tip, branch: "fixture" })
      expect(yield* readPushProposal(tmp, worktree, "stale")).toBeNull()
      expect((yield* publishWinner(canonical, proposal!, "stale")).state).toBe("failed")
      expect((yield* publishWinner(canonical, { ...proposal!, origin: "changed" }, tip)).state).toBe("failed")
      const fixtureTip = () =>
        Effect.promise(() => $`git rev-parse --verify refs/heads/fixture`.cwd(remote).quiet().nothrow())
      expect((yield* fixtureTip()).exitCode).not.toBe(0)
      const interrupted = yield* publishWinner(canonical, proposal!, tip, false, 0)
      expect(interrupted.state).toBe("unknown")
      expect((yield* publishWinner(canonical, proposal!, tip, true)).state).toBe("published")
      expect((yield* fixtureTip()).stdout.toString().trim()).toBe(tip)
      expect((yield* Effect.promise(() => $`git rev-parse origin/fixture`.cwd(canonical).quiet().text())).trim()).toBe(
        tip,
      )
      // Another developer advanced this branch. Publishing the older winner must preserve it.
      const newer = (yield* Effect.promise(() =>
        $`git commit-tree HEAD^{tree} -p HEAD -m newer`.cwd(canonical).quiet().text(),
      )).trim()
      yield* Effect.promise(() => $`git push origin ${newer + ":refs/heads/fixture"}`.cwd(canonical).quiet())
      expect((yield* publishWinner(canonical, proposal!, tip)).state).toBe("failed")
      expect((yield* fixtureTip()).stdout.toString().trim()).toBe(newer)
      yield* push(["--atomic", "origin", "HEAD:fixture", "HEAD:another"])
      yield* push(["origin", "HEAD:another"])
      const batch = yield* readPushProposal(tmp, worktree, tip)
      expect(batch?.branches).toEqual(["fixture", "another"])
      expect(batch?.actions).toEqual([
        { args: ["origin", "HEAD:fixture"], branches: ["fixture"] },
        { args: ["--atomic", "origin", "HEAD:fixture", "HEAD:another"], branches: ["fixture", "another"] },
        { args: ["origin", "HEAD:another"], branches: ["another"] },
      ])
      expect((yield* publishWinner(canonical, batch!, tip)).state).toBe("failed")
      const another = yield* Effect.promise(() => $`git show-ref --verify --quiet refs/heads/another`.cwd(remote).nothrow().quiet())
      expect(another.exitCode).not.toBe(0)
      yield* Effect.promise(() => clearPushReceipt(tmp))
      yield* push(["origin", "HEAD:docs/notes"])
      yield* push(["origin", "HEAD:release/notes"])
      const valid = yield* readPushProposal(tmp, worktree, tip)
      expect((yield* publishWinner(canonical, valid!, tip))).toMatchObject({ state: "published", branches: ["docs/notes", "release/notes"] })
      for (const ref of ["docs/notes", "release/notes"]) {
        expect((yield* Effect.promise(() => $`git rev-parse ${ref}`.cwd(remote).quiet().text())).trim()).toBe(tip)
      }
      // Being able to open a PR must never add it to a push-only request.
      yield* Effect.promise(() => $`git remote set-url origin https://github.com/example/notes.git`.cwd(canonical).quiet())
      const ghOrigin = yield* originTarget(canonical)
      const recorded = { ...valid!, origin: ghOrigin!.fingerprint }
      expect(yield* requestedWinnerPr(canonical, tmp, recorded)).toBeUndefined()
      const pr = (args: string[]) => Effect.promise(() =>
        $`${env.ARENA_GIT_BASH ?? "sh"} -c ${'gh "$@"'} sh ${args}`.env({ ...process.env, ...env, GH_REPO: "", GH_HOST: "github.com" }).cwd(worktree).quiet().nothrow(),
      )
      const args = ["pr", "create", "--head", "release/notes", "--base", "staging", "--draft", "--title", "Notes", "--body", "First line\nSecond line"]
      expect((yield* pr(args)).exitCode).toBe(1)
      expect(yield* requestedWinnerPr(canonical, tmp, recorded)).toEqual({
        head: "release/notes", base: "staging", draft: true, title: "Notes", body: "First line\nSecond line",
      })
      expect(yield* requestedWinnerPr(canonical, tmp, { ...recorded, commit: "stale" })).toBeUndefined()
      yield* pr(["-R", "other/repo", ...args])
      expect(yield* requestedWinnerPr(canonical, tmp, recorded)).toBeUndefined()

    }),
  )

  it.live("rejects an unrelated checkout before mirroring the contestant origin", () =>
    Effect.gen(function* () {
      const canonical = (yield* scopedTmpdir({ git: true })).path
      const host = (yield* scopedTmpdir()).path
      yield* Effect.promise(() => $`git init --bare -q ${host}`.quiet())
      expect(Exit.isFailure(yield* Effect.exit(mirrorCanonicalRefs({ canonical, host, worktree: canonical })))).toBe(
        true,
      )
      expect(
        (yield* Effect.promise(() => $`git config --get remote.origin.pushurl`.cwd(canonical).quiet().nothrow()))
          .exitCode,
      ).toBe(1)
    }),
  )

  it.live("preserves a stale host fetch URL and disables its push when the canonical has no origin", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git commit --allow-empty -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      yield* Effect.promise(() => fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"))
      yield* Effect.promise(() => $`git config remote.origin.url https://example.invalid/kept.git`.cwd(host).quiet())

      expect((yield* mirrorCanonicalRefs({ canonical: canonical.path, host })).origin).toBe(false)
      expect((yield* Effect.promise(() => $`git config --get remote.origin.url`.cwd(host).quiet().text())).trim()).toBe(
        "https://example.invalid/kept.git",
      )
      expect((yield* Effect.promise(() => $`git remote get-url --push --all origin`.cwd(host).quiet().text())).trim()).toBe(
        pathToFileURL(path.join(host, "HEAD", "push-disabled-during-battle")).href,
      )
    }),
  )

  // A warm host is mirrored in full at warm-up, so the send fetches only what moved since. The
  // host owns its objects, as a copied git directory does, so a missed fetch shows as a missing
  // object rather than being covered by alternates.
  it.live("fetches the objects of moved and required refs into a host mirrored before", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git clone --bare --no-local --quiet ${canonical.path} ${host}`.quiet())
      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/next.txt`, "next\n", "utf8"))
      yield* Effect.promise(() => $`git add next.txt && git commit -m next`.cwd(canonical.path).quiet())
      const moved = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git branch --force arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch fresh HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base-only.txt`, "frozen\n", "utf8"))
      const frozen = (yield* Effect.promise(() =>
        $`git add base-only.txt && git commit -m frozen && git rev-parse HEAD && git reset --quiet --hard HEAD~1`
          .cwd(canonical.path)
          .quiet()
          .text(),
      ))
        .trim()
        .split("\n")
        .at(-1)!
      yield* Effect.promise(() => $`git update-ref refs/battles/chat/turn-2/base ${frozen}`.cwd(canonical.path).quiet())

      const result = yield* mirrorCanonicalRefs({
        canonical: canonical.path,
        host,
        requiredRefs: ["refs/battles/chat/turn-2/base"],
        fetchChangedOnly: true,
      })

      expect(result.updated).toBeGreaterThanOrEqual(2)
      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(host).quiet().text())).trim()).toBe(moved)
      expect((yield* Effect.promise(() => $`git rev-parse fresh`.cwd(host).quiet().text())).trim()).toBe(moved)
      for (const commit of [moved, frozen]) {
        const present = yield* Effect.promise(() => $`git cat-file -e ${commit}^{commit}`.cwd(host).quiet().nothrow())
        expect(present.exitCode).toBe(0)
      }
      const refs = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text())).trim()
      expect(refs).not.toContain("refs/battles/")
    }),
  )

  it.live("removes copied battle and side refs from a host on the next mirror", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      yield* Effect.promise(() =>
        fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"),
      )
      // What a copied git directory brings along.
      yield* Effect.promise(() => $`git update-ref refs/battles/chat/turn-1/base HEAD`.cwd(canonical.path).quiet())
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/battles/chat/turn-1/a ${head}`.cwd(host).quiet())
      yield* Effect.promise(() => $`git update-ref refs/heads/agent-duel/chat-agent-b ${head}`.cwd(host).quiet())

      const result = yield* mirrorCanonicalRefs({ canonical: canonical.path, host })

      expect(result.deleted).toBe(2)
      const refs = (yield* Effect.promise(() => $`git for-each-ref --format="%(refname)"`.cwd(host).quiet().text()))
        .trim()
        .split("\n")
      expect(refs.filter((ref) => ref.startsWith("refs/battles/"))).toEqual([])
      expect(refs.filter((ref) => ref.startsWith("refs/heads/agent-duel/"))).toEqual([])
    }),
  )

  it.live("brings objects a stale host is missing before it moves the refs", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      // The warm host: a copy of the canonical git directory taken now, with its own objects and
      // no alternates. This is what `copyGitState` produces at the end of the previous turn.
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`cp -R ${canonical.path}/.git ${host}`.quiet())
      yield* Effect.promise(() => $`git config core.bare true`.cwd(host).quiet())

      // The developer commits and tags after the warm host was prepared.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/later.txt`, "later\n", "utf8"))
      yield* Effect.promise(() => $`git add later.txt && git commit -m later`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git tag -a v3 -m v3`.cwd(canonical.path).quiet())
      const later = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const tagObject = (
        yield* Effect.promise(() => $`git rev-parse refs/tags/v3`.cwd(canonical.path).quiet().text())
      ).trim()
      const absent = yield* Effect.promise(() => $`git cat-file -e ${later}`.cwd(host).quiet().nothrow())
      expect(absent.exitCode).not.toBe(0)

      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })

      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(host).quiet().text())).trim()).toBe(later)
      expect((yield* Effect.promise(() => $`git rev-parse refs/tags/v3`.cwd(host).quiet().text())).trim()).toBe(tagObject)
      expect((yield* Effect.promise(() => $`git cat-file -t refs/tags/v3`.cwd(host).quiet().text())).trim()).toBe("tag")
    }),
  )

  it.live("brings a required private snapshot into a stale host without exposing its ref", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`cp -R ${canonical.path}/.git ${host}`.quiet())
      yield* Effect.promise(() => $`git config core.bare true`.cwd(host).quiet())

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/snapshot.txt`, "snapshot\n", "utf8"))
      yield* Effect.promise(() => $`git add snapshot.txt && git commit -m snapshot`.cwd(canonical.path).quiet())
      const snapshot = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const snapshotRef = "refs/battles/chat/turn-2/base"
      yield* Effect.promise(() => $`git update-ref ${snapshotRef} ${snapshot}`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git reset --hard ${head}`.cwd(canonical.path).quiet())
      expect((yield* Effect.promise(() => $`git cat-file -e ${snapshot}`.cwd(host).quiet().nothrow())).exitCode).not.toBe(0)

      yield* mirrorCanonicalRefs({ canonical: canonical.path, host, requiredRefs: [snapshotRef] })

      expect((yield* Effect.promise(() => $`git cat-file -e ${snapshot}`.cwd(host).quiet().nothrow())).exitCode).toBe(0)
      expect((yield* Effect.promise(() => $`git show-ref --verify ${snapshotRef}`.cwd(host).quiet().nothrow())).exitCode).not.toBe(0)
    }),
  )

  it.live("mirrors around a symbolic remote ref without moving or deleting its target", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      // What a clone leaves behind: a remote-tracking branch and a symbolic ref for it.
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() =>
        $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(canonical.path).quiet(),
      )
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`cp -R ${canonical.path}/.git ${host}`.quiet())
      yield* Effect.promise(() => $`git config core.bare true`.cwd(host).quiet())

      // The developer fetches: `origin/main` moves, and `origin/HEAD` reports the same new object.
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/later.txt`, "later\n", "utf8"))
      yield* Effect.promise(() => $`git add later.txt && git commit -m later`.cwd(canonical.path).quiet())
      const later = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/main ${later}`.cwd(canonical.path).quiet())

      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })

      expect(
        (yield* Effect.promise(() => $`git rev-parse refs/remotes/origin/main`.cwd(host).quiet().text())).trim(),
      ).toBe(later)
      expect(
        (yield* Effect.promise(() => $`git symbolic-ref refs/remotes/origin/HEAD`.cwd(host).quiet().text())).trim(),
      ).toBe("refs/remotes/origin/main")

      // The developer drops the symbolic ref. Deleting it in the host would delete its target.
      yield* Effect.promise(() => $`git symbolic-ref --delete refs/remotes/origin/HEAD`.cwd(canonical.path).quiet())

      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })

      expect(
        (yield* Effect.promise(() => $`git rev-parse refs/remotes/origin/main`.cwd(host).quiet().text())).trim(),
      ).toBe(later)
    }),
  )

  it.live("mirror refetches the objects of a torn host copy even when no ref moved", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const tip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`cp -R ${canonical.path}/.git ${host}`.quiet())
      yield* Effect.promise(() => $`git config core.bare true`.cwd(host).quiet())

      // What a copy of a live repository leaves behind when the developer commits between the
      // read of `objects/` and the read of `refs/`: a ref naming an object the host does not have.
      yield* Effect.promise(() => fs.rm(`${host}/objects/${tip.slice(0, 2)}/${tip.slice(2)}`))
      const absent = yield* Effect.promise(() => $`git cat-file -e ${tip}`.cwd(host).quiet().nothrow())
      expect(absent.exitCode).not.toBe(0)

      // The canonical is unchanged, so no ref value differs and nothing is updated or deleted.
      const result = yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      expect(result.updated).toBe(0)

      const present = yield* Effect.promise(() => $`git cat-file -e ${tip}`.cwd(host).quiet().nothrow())
      expect(present.exitCode).toBe(0)
      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(host).quiet().text())).trim()).toBe(tip)
    }),
  )

  it.live("snapshots host refs at setup and reports the moved, created, and deleted ones", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      const side = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const feature = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch doomed HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch untouched HEAD`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/arena-main HEAD`.cwd(canonical.path).quiet())
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      yield* Effect.promise(() => $`git config user.name arena-test`.cwd(host).quiet())
      yield* Effect.promise(() => $`git config user.email arena-test@localhost`.cwd(host).quiet())
      yield* Effect.promise(() =>
        fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"),
      )
      yield* Effect.promise(() => $`git worktree add -B ${feature} ${side.path}/tree ${frozenHead}`.cwd(host).quiet())
      yield* mirrorCanonicalRefs({ canonical: canonical.path, host })
      yield* Effect.promise(() => $`git update-ref refs/heads/agent-duel/chat-agent-a ${frozenHead}`.cwd(host).quiet())

      const snapshot = yield* snapshotHostRefs({ host })
      // feature, arena-main, doomed, untouched, origin/arena-main; the side branch is not recorded.
      expect(snapshot.count).toBe(5)
      const recorded = (
        yield* Effect.promise(() =>
          $`git for-each-ref --format="%(refname)" refs/agent-duel/start/`.cwd(host).quiet().text(),
        )
      )
        .trim()
        .split("\n")
      expect(recorded).toContain("refs/agent-duel/start/heads/arena-main")
      expect(recorded).toContain("refs/agent-duel/start/remotes/origin/arena-main")
      expect(recorded).not.toContain("refs/agent-duel/start/heads/agent-duel/chat-agent-a")

      // The contestant commits on the chat branch, moves arena-main, tags it, moves the
      // remote-tracking ref, creates one branch, deletes one.
      const tree = `${side.path}/tree`
      yield* Effect.promise(() => fs.writeFile(`${tree}/side.txt`, "side\n", "utf8"))
      yield* Effect.promise(() => $`git add side.txt && git commit -m side`.cwd(tree).quiet())
      yield* Effect.promise(() => $`git checkout -q arena-main`.cwd(tree).quiet())
      yield* Effect.promise(() => fs.writeFile(`${tree}/main.txt`, "main\n", "utf8"))
      yield* Effect.promise(() => $`git add main.txt && git commit -m on-main`.cwd(tree).quiet())
      const mainTip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(tree).quiet().text())).trim()
      yield* Effect.promise(() => $`git tag -a v2 -m v2`.cwd(tree).quiet())
      const tagObject = (yield* Effect.promise(() => $`git rev-parse refs/tags/v2`.cwd(tree).quiet().text())).trim()
      expect(tagObject).not.toBe(mainTip)
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/arena-main ${mainTip}`.cwd(tree).quiet())
      yield* Effect.promise(() => $`git checkout -q ${feature}`.cwd(tree).quiet())
      yield* Effect.promise(() => $`git branch created HEAD`.cwd(tree).quiet())
      yield* Effect.promise(() => $`git branch -D doomed`.cwd(tree).quiet())
      const featureTip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(tree).quiet().text())).trim()

      const changes = yield* diffHostRefs({ host, exclude: [`refs/heads/${feature}`] })

      expect(changes).toEqual([
        { ref: "refs/heads/arena-main", before: frozenHead, after: mainTip },
        { ref: "refs/heads/created", after: featureTip },
        { ref: "refs/heads/doomed", before: frozenHead },
        { ref: "refs/remotes/origin/arena-main", before: frozenHead, after: mainTip },
        { ref: "refs/tags/v2", after: tagObject },
      ])
      expect(refLabel("refs/heads/arena-main")).toBe("arena-main")
      expect(refLabel("refs/tags/v2")).toBe("tag v2")
      expect(refLabel("refs/remotes/origin/arena-main")).toBe("origin/arena-main")

      // The annotated tag is imported as its tag object, not the commit it points at.
      const destination = "refs/battles/chat/turn-1/a-refs/tags/v2"
      yield* importWinnerRef({
        canonical: canonical.path,
        sourceRepository: host,
        sourceRef: "refs/tags/v2",
        destinationRef: destination,
        expected: tagObject,
      })
      expect(
        (yield* Effect.promise(() => $`git rev-parse ${destination}`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe(tagObject)
      expect(
        (yield* Effect.promise(() => $`git cat-file -t ${destination}`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe("tag")
      // A second import with the same expectation is a no-op: it never reads the source, proven
      // by pointing it at a repository that does not exist. A wrong expectation is an error.
      yield* importWinnerRef({
        canonical: canonical.path,
        sourceRepository: "/nonexistent-source-repository",
        sourceRef: "refs/tags/v2",
        destinationRef: destination,
        expected: tagObject,
      })
      const wrong = yield* importWinnerRef({
        canonical: canonical.path,
        sourceRepository: host,
        sourceRef: "refs/tags/v2",
        destinationRef: destination,
        expected: mainTip,
      }).pipe(Effect.exit)
      expect(Exit.isFailure(wrong)).toBe(true)

      // A second snapshot replaces the first, so the next turn starts clean.
      const again = yield* snapshotHostRefs({ host })
      expect(again.count).toBe(6)
      expect(yield* diffHostRefs({ host, exclude: [`refs/heads/${feature}`] })).toEqual([])
    }),
  )

  it.live("never records or reports a symbolic ref, only the ref it points at", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const hostDir = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const host = `${hostDir.path}/host.git`
      yield* Effect.promise(() => $`git init --bare --quiet ${host}`.quiet())
      yield* Effect.promise(() =>
        fs.writeFile(`${host}/objects/info/alternates`, `${canonical.path}/.git/objects\n`, "utf8"),
      )
      // What `git clone` leaves behind: origin/HEAD is a symbolic ref for origin/main.
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/main ${base}`.cwd(host).quiet())
      yield* Effect.promise(() =>
        $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(host).quiet(),
      )
      // for-each-ref gives a symbolic ref its target's object id, so the two are indistinguishable
      // without %(symref). This is why the filter cannot be written against the object ids.
      const listed = (
        yield* Effect.promise(() =>
          $`git for-each-ref --format="%(objectname) %(refname)" refs/remotes/`.cwd(host).quiet().text(),
        )
      ).trim()
      expect(listed).toBe(`${base} refs/remotes/origin/HEAD\n${base} refs/remotes/origin/main`)

      // Only origin/main is recorded; origin/HEAD is not.
      const snapshot = yield* snapshotHostRefs({ host })
      expect(snapshot.count).toBe(1)
      const recorded = (
        yield* Effect.promise(() =>
          $`git for-each-ref --format="%(refname)" refs/agent-duel/start/`.cwd(host).quiet().text(),
        )
      ).trim()
      expect(recorded).toBe("refs/agent-duel/start/remotes/origin/main")

      // The contestant moves origin/main. origin/HEAD follows it and must not be reported.
      const tip = yield* Effect.promise(async () => {
        await fs.writeFile(`${canonical.path}/tip.txt`, "tip\n", "utf8")
        await $`git add tip.txt && git commit -q -m tip`.cwd(canonical.path).quiet()
        return (await $`git rev-parse HEAD`.cwd(canonical.path).quiet().text()).trim()
      })
      yield* Effect.promise(() => $`git update-ref refs/remotes/origin/main ${tip}`.cwd(host).quiet())

      expect(yield* diffHostRefs({ host, exclude: [] })).toEqual([
        { ref: "refs/remotes/origin/main", before: base, after: tip },
      ])
      // It really is still symbolic, so the absence above is the filter and not a broken fixture.
      expect(
        (
          yield* Effect.promise(() => $`git symbolic-ref refs/remotes/origin/HEAD`.cwd(host).quiet().text())
        ).trim(),
      ).toBe("refs/remotes/origin/main")
    }),
  )

  /**
   * A repository with one base commit on the checked-out branch, and a detached commit helper
   * that builds contestant tips without moving any canonical branch.
   */
  const refFixture = Effect.gen(function* () {
    const canonical = yield* scopedTmpdir({ git: true })
    yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
    yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
    const feature = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
    const base = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
    const commit = (name: string, parent: string, content = `${name}\n`, file = `${name}.txt`) =>
      Effect.promise(async () => {
        await $`git checkout -q --detach ${parent}`.cwd(canonical.path).quiet()
        await fs.writeFile(`${canonical.path}/${file}`, content, "utf8")
        await $`git add ${file} && git commit -q -m ${name}`.cwd(canonical.path).quiet()
        const head = (await $`git rev-parse HEAD`.cwd(canonical.path).quiet().text()).trim()
        await $`git checkout -q ${feature}`.cwd(canonical.path).quiet()
        return head
      })
    const prefix = "refs/battles/chat/turn-1/a-refs"
    const imported = (ref: string, oid: string) =>
      Effect.promise(() => $`git update-ref ${prefix}/${ref.slice("refs/".length)} ${oid}`.cwd(canonical.path).quiet())
    const at = (ref: string) =>
      Effect.promise(async () =>
        (await $`git rev-parse --verify --quiet ${ref}`.cwd(canonical.path).quiet().nothrow().text()).trim(),
      )
    const git = (args: string[]) => Effect.promise(() => $`git ${args}`.cwd(canonical.path).quiet())
    return { canonical, feature, base, commit, prefix, imported, at, git }
  })

  it.live("measures each ref the winner changed and decides it by the review rules", () =>
    Effect.gen(function* () {
      const { canonical, feature, base, commit, prefix, imported, at, git } = yield* refFixture
      const other = yield* scopedTmpdir()
      for (const name of ["ff", "both", "busy", "already", "doomed", "doomed-moved", "rewound", "edit"]) {
        yield* git(["branch", name, base])
      }
      yield* git(["update-ref", "refs/remotes/origin/ff", base])
      yield* git(["tag", "moved-tag", base])
      const ffTip = yield* commit("ff", base)
      const agentBoth = yield* commit("agent-both", base)
      const yoursBoth = yield* commit("yours-both", base)
      const busyTip = yield* commit("busy", base)
      const createdTip = yield* commit("created", base)
      const ahead = yield* commit("ahead", base)
      const beyond = yield* commit("beyond", ahead)
      const editTip = yield* commit("edit", base, "edited\n", "base.txt")
      yield* git(["update-ref", "refs/remotes/origin/back", ffTip])
      // The developer's moves during the battle.
      yield* git(["branch", "-f", "both", yoursBoth])
      yield* git(["branch", "-f", "already", beyond])
      yield* git(["branch", "-f", "doomed-moved", yoursBoth])
      yield* git(["branch", "-f", "rewound", base])
      yield* git(["worktree", "add", `${other.path}/busy`, "busy"])
      const changes = [
        { ref: "refs/heads/ff", before: base, after: ffTip },
        { ref: "refs/heads/both", before: base, after: agentBoth },
        { ref: "refs/heads/busy", before: base, after: busyTip },
        { ref: "refs/heads/created", after: createdTip },
        { ref: "refs/heads/already", before: base, after: ahead },
        { ref: "refs/heads/doomed", before: base },
        { ref: "refs/heads/doomed-moved", before: base },
        // The developer rewound this one from `ahead` to `base`; following the agent to `beyond`
        // would undo that, so it is a question and not a fast-forward.
        { ref: "refs/heads/rewound", before: ahead, after: beyond },
        { ref: "refs/heads/edit", before: base, after: editTip },
        { ref: `refs/heads/${feature}`, before: base, after: ffTip },
        { ref: "refs/remotes/origin/ff", before: base, after: ffTip },
        { ref: "refs/remotes/origin/back", before: ffTip, after: base },
        { ref: "refs/tags/new-tag", after: createdTip },
        { ref: "refs/tags/moved-tag", before: base, after: ffTip },
        { ref: "refs/notes/commits", after: ffTip },
      ]
      for (const change of changes) if (change.after) yield* imported(change.ref, change.after)
      yield* git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/ff"])
      yield* imported("refs/remotes/origin/HEAD", ffTip)

      const observed = yield* observeWinnerRefs({
        canonical: canonical.path,
        changes: [...changes, { ref: "refs/remotes/origin/HEAD", before: base, after: ffTip }],
        sourceRefPrefix: prefix,
        checkoutBranch: feature,
      })

      expect(observed.skipped).toEqual([
        { ref: "refs/notes/commits", action: "skipped", reason: "refs/notes/commits is outside the refs a battle carries over." },
        { ref: "refs/remotes/origin/HEAD", action: "skipped", reason: "origin/HEAD is a symbolic ref for origin/ff." },
      ])
      const decisions = Object.fromEntries(observed.refs.map((item) => [item.ref, decideRef(item)]))
      expect(decisions).toEqual({
        "refs/heads/ff": { kind: "apply", action: "agent" },
        "refs/heads/both": { kind: "apply", action: "agent_on_yours" },
        "refs/heads/busy": { kind: "ask", proposal: "agent", choices: ["agent", "yours"] },
        "refs/heads/created": { kind: "apply", action: "agent" },
        "refs/heads/already": { kind: "none" },
        "refs/heads/doomed": { kind: "ask", proposal: "agent", choices: ["agent", "yours"] },
        "refs/heads/doomed-moved": { kind: "apply", action: "yours" },
        "refs/heads/rewound": { kind: "apply", action: "agent_on_yours" },
        "refs/heads/edit": { kind: "apply", action: "agent" },
        [`refs/heads/${feature}`]: { kind: "apply", action: "agent" },
        "refs/remotes/origin/ff": { kind: "apply", action: "agent" },
        "refs/remotes/origin/back": { kind: "skip" },
        "refs/tags/new-tag": { kind: "apply", action: "agent" },
        "refs/tags/moved-tag": { kind: "ask", proposal: "agent", choices: ["agent", "yours"] },
      })
      const byRef = new Map(observed.refs.map((item) => [item.ref, item]))
      expect(byRef.get(`refs/heads/${feature}`)?.checkout).toBe(true)
      // git reports the worktree's real path, which may differ from the tmpdir string on macOS.
      expect(byRef.get("refs/heads/busy")?.checkedOutAt).toMatch(/[/\\]busy$/)
      expect(byRef.get("refs/heads/rewound")).toMatchObject({ agentMove: "added", yourMove: "rewrote", fastForward: false })
      expect(byRef.get("refs/heads/edit")).toMatchObject({ agentMove: "added", yourMove: "untouched" })
      expect(byRef.get("refs/heads/both")?.fingerprint).toBe(`${base}:${agentBoth}:${yoursBoth}:-`)

      // Nothing was written.
      expect(yield* at("refs/heads/ff")).toBe(base)
      expect(yield* at("refs/heads/created")).toBe("")

      // A missing imported object is an error, not a skip.
      const missing = yield* observeWinnerRefs({
        canonical: canonical.path,
        changes: [{ ref: "refs/heads/ghost", after: ffTip }],
        sourceRefPrefix: prefix,
      }).pipe(Effect.exit)
      expect(Exit.isFailure(missing)).toBe(true)
      if (Exit.isFailure(missing)) {
        expect((Cause.squash(missing.cause) as OperationError).operation).toBe("winner_ref_missing")
      }
    }),
  )

  it.live("reports the files a combine would clash on", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, prefix, imported, git } = yield* refFixture
      yield* git(["branch", "shared", base])
      const agentTip = yield* commit("agent", base, "agent line\n", "shared.txt")
      const yoursTip = yield* commit("yours", base, "your line\n", "shared.txt")
      yield* git(["branch", "-f", "shared", yoursTip])
      yield* imported("refs/heads/shared", agentTip)

      const observed = yield* observeWinnerRefs({
        canonical: canonical.path,
        changes: [{ ref: "refs/heads/shared", before: base, after: agentTip }],
        sourceRefPrefix: prefix,
      })

      expect(observed.refs[0]?.clash).toEqual({ agent_on_yours: ["shared.txt"] })
      expect(decideRef(observed.refs[0]!)).toEqual({ kind: "ask", proposal: "ask_agent", choices: ["agent", "yours"] })
    }),
  )

  it.live("settles a rewrite the developer merged, but not a rewind the developer still holds", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, prefix, imported } = yield* refFixture
      const run = (args: string[]) =>
        Effect.promise(async () => (await $`git ${args}`.cwd(canonical.path).quiet().text()).trim())
      const start = yield* commit("start", base)
      const mine = yield* commit("mine", start)
      // The agent amended `start`; the developer added `mine` and then merged the amended line in.
      const amended = yield* commit("amended", base)
      const merged = yield* run(["commit-tree", `${mine}^{tree}`, "-p", mine, "-p", amended, "-m", "merge"])
      yield* run(["branch", "combined", merged])
      // The agent rewound `start` away; the developer's branch still holds it.
      yield* run(["branch", "rewound", start])
      const changes = [
        { ref: "refs/heads/combined", before: start, after: amended },
        { ref: "refs/heads/rewound", before: start, after: base },
      ]
      for (const change of changes) yield* imported(change.ref, change.after)

      const observed = yield* observeWinnerRefs({ canonical: canonical.path, changes, sourceRefPrefix: prefix })

      const decisions = Object.fromEntries(observed.refs.map((item) => [item.ref, decideRef(item)]))
      expect(decisions).toEqual({
        "refs/heads/combined": { kind: "none" },
        // Not settled, but the agent added nothing there, so the developer's branch is kept.
        "refs/heads/rewound": { kind: "apply", action: "yours" },
      })
      // The branch the winner ended on is the exception: there the rewind is likely the task.
      const rewound = observed.refs.find((item) => item.ref === "refs/heads/rewound")!
      expect(decideRef({ ...rewound, checkout: true })).toEqual({ kind: "ask", proposal: "agent", choices: ["agent", "yours"] })
      // The callout names what leaves the branch and where it lands.
      expect(observed.refs.find((item) => item.ref === "refs/heads/rewound")).toMatchObject({
        rewound: true,
        lost: 1,
        lostSubjects: [expect.any(String)],
        agentSubject: expect.any(String),
      })
    }),
  )

  it.live("reports the checkout's own branch only when the vote combined, created, or rewound it", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, at } = yield* refFixture
      const ahead = yield* commit("ahead", base)
      const other = yield* commit("other", base)
      const report = (move: CheckoutMove, after: string) =>
        reportCheckoutMove({ canonical: canonical.path, move, after, backupPrefix: "refs/battles/c/turn-0/replaced" })

      // A plain fast-forward is the ordinary battle.
      expect(yield* report({ ref: "refs/heads/main", before: base }, ahead)).toBeUndefined()
      expect(yield* report({ ref: "refs/heads/new" }, ahead)).toEqual({ ref: "refs/heads/new", action: "created" })
      expect(yield* report({ ref: "refs/heads/main", before: base, how: "agent_on_yours" }, ahead)).toEqual({
        ref: "refs/heads/main",
        action: "updated",
        how: "agent_on_yours",
      })
      // A tip the branch no longer reaches is kept, like a ref write keeps it.
      expect(yield* report({ ref: "refs/heads/main", before: other }, ahead)).toEqual({
        ref: "refs/heads/main",
        action: "updated",
        removed: 1,
        backupRef: "refs/battles/c/turn-0/replaced/heads/main",
      })
      expect(yield* at("refs/battles/c/turn-0/replaced/heads/main")).toBe(other)
    }),
  )

  it.live("writes every accepted ref in one transaction and keeps what each write replaced", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, prefix, imported, at, git } = yield* refFixture
      for (const name of ["ff", "both", "doomed", "rewrite"]) yield* git(["branch", name, base])
      yield* git(["tag", "moved-tag", base])
      const ffTip = yield* commit("ff", base)
      const agentBoth = yield* commit("agent-both", base)
      const yoursBoth = yield* commit("yours-both", base)
      const kept = yield* commit("kept", base)
      const rewriteTip = yield* commit("rewrite", base, "rewritten\n", "base.txt")
      yield* git(["branch", "-f", "both", yoursBoth])
      yield* git(["branch", "-f", "rewrite", kept])
      for (const [ref, oid] of [
        ["refs/heads/ff", ffTip],
        ["refs/heads/both", agentBoth],
        ["refs/heads/rewrite", rewriteTip],
        ["refs/heads/created", ffTip],
        ["refs/tags/moved-tag", ffTip],
      ] as const) {
        yield* imported(ref, oid)
      }
      const backupPrefix = "refs/battles/chat/turn-1/backup"

      const outcomes = yield* writeWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [
          { ref: "refs/heads/ff", action: "agent", start: base, agent: ffTip, yours: base },
          { ref: "refs/heads/both", action: "agent_on_yours", start: base, agent: agentBoth, yours: yoursBoth },
          { ref: "refs/heads/doomed", action: "agent", start: base, yours: base },
          { ref: "refs/heads/rewrite", action: "agent", start: base, agent: rewriteTip, yours: kept },
          { ref: "refs/heads/created", action: "agent", agent: ffTip },
          { ref: "refs/tags/moved-tag", action: "agent", start: base, agent: ffTip, yours: base },
        ],
      })

      expect(outcomes).toEqual([
        { ref: "refs/heads/ff", action: "updated" },
        { ref: "refs/heads/both", action: "updated", how: "agent_on_yours" },
        { ref: "refs/heads/doomed", action: "deleted", backupRef: `${backupPrefix}/heads/doomed` },
        { ref: "refs/heads/rewrite", action: "updated", removed: 1, backupRef: `${backupPrefix}/heads/rewrite` },
        { ref: "refs/heads/created", action: "created" },
        { ref: "refs/tags/moved-tag", action: "updated" },
      ])
      expect(yield* at("refs/heads/ff")).toBe(ffTip)
      expect(yield* at("refs/heads/doomed")).toBe("")
      expect(yield* at("refs/heads/rewrite")).toBe(rewriteTip)
      expect(yield* at("refs/heads/created")).toBe(ffTip)
      expect(yield* at("refs/tags/moved-tag")).toBe(ffTip)
      // The agent's commit replayed on top of the developer's, with both files present.
      const combined = yield* at("refs/heads/both")
      expect(yield* at("refs/heads/both^")).toBe(yoursBoth)
      const files = (yield* Effect.promise(() => $`git ls-tree --name-only ${combined}`.cwd(canonical.path).quiet().text()))
        .trim()
        .split("\n")
      expect(files).toEqual(["agent-both.txt", "base.txt", "yours-both.txt"])
      // Every replaced value is kept, including the one the developer would otherwise lose.
      expect(yield* at(`${backupPrefix}/heads/rewrite`)).toBe(kept)
      expect(yield* at(`${backupPrefix}/heads/both`)).toBe(yoursBoth)
      expect(yield* at(`${backupPrefix}/heads/doomed`)).toBe(base)
    }),
  )

  it.live("writes nothing when one ref moved after the decision or cannot be written", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, prefix, imported, at, git } = yield* refFixture
      for (const name of ["ff", "guarded", "stack"]) yield* git(["branch", name, base])
      const tip = yield* commit("tip", base)
      const later = yield* commit("later", base)
      for (const ref of ["refs/heads/ff", "refs/heads/guarded", "refs/heads/stack/x"]) yield* imported(ref, tip)
      // The developer moves `guarded` after the decision was made on `base`.
      yield* git(["branch", "-f", "guarded", later])
      const backupPrefix = "refs/battles/chat/turn-1/backup"

      const stale = yield* writeWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [
          { ref: "refs/heads/ff", action: "agent", start: base, agent: tip, yours: base },
          { ref: "refs/heads/guarded", action: "agent", start: base, agent: tip, yours: base },
        ],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(stale)).toBe(true)
      if (Exit.isFailure(stale)) {
        expect((Cause.squash(stale.cause) as OperationError).operation).toBe("write_winner_refs")
      }
      // `stack` blocks the name `stack/x`: git cannot hold a ref and a directory of the same name.
      const blocked = yield* writeWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [
          { ref: "refs/heads/ff", action: "agent", start: base, agent: tip, yours: base },
          { ref: "refs/heads/stack/x", action: "agent", agent: tip },
        ],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(blocked)).toBe(true)

      expect(yield* at("refs/heads/ff")).toBe(base)
      expect(yield* at("refs/heads/guarded")).toBe(later)
      expect(yield* at("refs/heads/stack/x")).toBe("")
      expect(yield* at(`${backupPrefix}/heads/ff`)).toBe("")
    }),
  )

  it.live("holds the refs locked and checked until the caller commits or aborts", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, imported, at, git } = yield* refFixture
      yield* git(["branch", "ff", base])
      yield* git(["branch", "guarded", base])
      const tip = yield* commit("tip", base)
      const later = yield* commit("later", base)
      for (const ref of ["refs/heads/ff", "refs/heads/guarded"]) yield* imported(ref, tip)
      const backupPrefix = "refs/battles/chat/turn-1/backup"
      const writes = [{ ref: "refs/heads/ff", action: "agent" as const, start: base, agent: tip, yours: base }]
      const tryMove = (ref: string, to: string) =>
        Effect.promise(() => $`git update-ref ${ref} ${to}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.map((result) => result.exitCode),
        )

      // Held: locked against every other writer, and nothing written yet.
      const held = yield* holdWinnerRefs({ canonical: canonical.path, backupPrefix, writes })
      expect(yield* tryMove("refs/heads/ff", later)).not.toBe(0)
      expect(yield* at("refs/heads/ff")).toBe(base)
      yield* held.abort
      expect(yield* at("refs/heads/ff")).toBe(base)
      expect(yield* at(`${backupPrefix}/heads/ff`)).toBe("")

      // Released by the abort, and written by a commit.
      const again = yield* holdWinnerRefs({ canonical: canonical.path, backupPrefix, writes })
      expect(yield* again.commit).toEqual([{ ref: "refs/heads/ff", action: "updated" }])
      yield* again.abort
      expect(yield* at("refs/heads/ff")).toBe(tip)
      expect(yield* at(`${backupPrefix}/heads/ff`)).toBe(base)

      // A ref that moved, or one another Git process has locked, fails at the hold.
      yield* git(["branch", "-f", "guarded", later])
      const stale = yield* holdWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [{ ref: "refs/heads/guarded", action: "agent", start: base, agent: tip, yours: base }],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(stale)).toBe(true)
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/.git/refs/heads/guarded.lock`, ""))
      const locked = yield* holdWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [{ ref: "refs/heads/guarded", action: "agent", start: base, agent: tip, yours: later }],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(locked)).toBe(true)
      if (Exit.isFailure(locked)) {
        expect((Cause.squash(locked.cause) as OperationError).operation).toBe("write_winner_refs")
        expect((Cause.squash(locked.cause) as OperationError).message).toStartWith("cannot lock ref 'refs/heads/guarded'")
      }
      expect(yield* at("refs/heads/guarded")).toBe(later)
    }),
  )

  it.live("puts back a target branch the promotion rewrote when a later ref write fails", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      const other = yield* scopedTmpdir()
      const sh = (cmd: string, cwd = repo.path) =>
        Effect.promise(async () => (await $`sh -c ${cmd}`.cwd(cwd).quiet().nothrow().text()).trim())
      yield* sh("echo base > base.txt && git add . && git commit -qm base")
      const main = yield* sh("git branch --show-current")
      const base = yield* sh("git rev-parse HEAD")
      yield* sh("git branch feat && git checkout -q feat && echo mine > mine.txt && git add . && git commit -qm mine")
      const yours = yield* sh("git rev-parse HEAD")
      // The agent rewrote `feat`: its tip is not above the developer's.
      yield* sh(`git checkout -q --detach ${base} && echo agent > agent.txt && git add . && git commit -qm agent`)
      const agent = yield* sh("git rev-parse HEAD")
      yield* sh(`git checkout -q ${main} && git branch side ${base}`)
      // Not through `sh -c`, which would read a Windows path's backslashes as escapes.
      yield* Effect.promise(() => $`git worktree add -q ${other.path}/side side`.cwd(repo.path).quiet())
      const sideGitDir = yield* sh("git rev-parse --absolute-git-dir", `${other.path}/side`)
      const safetyRef = "refs/battles/c/turn-1/public-safety"
      const promote = promoteWinnerState({
        canonical: repo.path,
        expectedBranch: main,
        targetBranch: "feat",
        frozenHead: base,
        baseWorkingTree: base,
        baseIndexTree: base,
        resultCommit: agent,
        finalIndexTree: agent,
        checkoutAction: { action: "agent", start: yours, agent },
        safetyRef,
        retainSafetyRef: true,
      })
      const recover = recoverFailedPromotion({ canonical: repo.path, safetyRef, expectedBranch: main, targetBranch: "feat" })

      // The checkout lands on the rewritten `feat`, then `side` cannot be taken: its worktree is locked.
      const held = yield* holdWinnerRefs({
        canonical: repo.path,
        backupPrefix: "refs/battles/c/turn-1/replaced",
        writes: [{ ref: "refs/heads/side", action: "agent", start: base, agent, yours: base, checkedOutAt: `${other.path}/side` }],
      })
      const written = yield* promote
      yield* Effect.promise(() => fs.writeFile(`${sideGitDir}/HEAD.lock`, ""))
      expect(Exit.isFailure(yield* held.commit.pipe(Effect.exit))).toBe(true)
      yield* held.abort

      // Arena's own rewrite is not "someone moved it": the undo puts everything back.
      expect(yield* recover).toBe(true)
      expect(yield* sh("git branch --show-current")).toBe(main)
      expect(yield* sh("git rev-parse feat")).toBe(yours)
      expect(yield* sh("git rev-parse side")).toBe(base)
      expect(yield* sh("git for-each-ref refs/battles")).toBe("")

      // A commit of the developer's on top of what Arena wrote is theirs: the undo leaves it alone.
      yield* Effect.promise(() => fs.rm(`${sideGitDir}/HEAD.lock`))
      yield* promote
      expect(yield* sh("git rev-parse feat")).toBe(written.resultingHead)
      yield* sh("echo later > later.txt && git add . && git commit -qm later")
      const later = yield* sh("git rev-parse HEAD")
      expect(Exit.isFailure(yield* recover.pipe(Effect.exit))).toBe(true)
      expect(yield* sh("git rev-parse feat")).toBe(later)
    }),
  )

  // The winner committed on the branch the battle ran on, then merged it into another and stayed there.
  // Git locks HEAD along with the branch it names, so holding that branch blocked Arena's own switch,
  // and every Retry the same way.
  for (const { deleted, alone } of [
    { deleted: false, alone: true },
    { deleted: false, alone: false },
    { deleted: true, alone: true },
    { deleted: true, alone: false },
  ]) {
    const change = `${deleted ? "deleted" : "moved"} the starting one${alone ? "" : " and moved another"}`
    it.live(`switches to the winner's branch when the winner also ${change}`, () =>
      Effect.gen(function* () {
        const repo = yield* scopedTmpdir({ git: true })
        const sh = (cmd: string) =>
          Effect.promise(async () => (await $`sh -c ${cmd}`.cwd(repo.path).quiet().nothrow().text()).trim())
        yield* sh("echo base > base.txt && git add . && git commit -qm base && git branch -M main")
        const target = yield* sh("git rev-parse HEAD")
        yield* sh("git checkout -q -b feature && echo f > f.txt && git add . && git commit -qm feature")
        const base = yield* sh("git rev-parse HEAD")
        yield* sh("git checkout -q --detach && echo w > w.txt && git add . && git commit -qm winner")
        const agent = yield* sh("git rev-parse HEAD")
        yield* sh("git checkout -q feature && git branch other")
        const safetyRef = "refs/battles/c/turn-1/public-safety"
        const backupPrefix = "refs/battles/c/turn-1/replaced"
        const start = { ref: "refs/heads/feature", action: "agent" as const, start: base, yours: base }
        const other = { ref: "refs/heads/other", action: "agent" as const, start: base, agent, yours: base }
        const hold = holdWinnerRefs({
          canonical: repo.path,
          backupPrefix,
          writes: [{ ...start, ...(deleted ? {} : { agent }) }, ...(alone ? [] : [other])],
        })
        const promote = promoteWinnerState({
          canonical: repo.path,
          expectedBranch: "feature",
          targetBranch: "main",
          frozenHead: base,
          baseWorkingTree: base,
          baseIndexTree: base,
          resultCommit: agent,
          finalIndexTree: agent,
          checkoutAction: { action: "agent", start: target, agent },
          safetyRef,
          retainSafetyRef: true,
        })
        const recover = recoverFailedPromotion({
          canonical: repo.path,
          safetyRef,
          expectedBranch: "feature",
          targetBranch: "main",
        })

        // The starting branch is not locked, so it can move meanwhile. Then no ref is written, and the
        // undo leaves the developer's commit.
        const held = yield* hold
        yield* promote
        const moved = yield* sh("git commit-tree HEAD^{tree} -p feature -m moved")
        yield* sh(`git update-ref refs/heads/feature ${moved}`)
        const refused = yield* held.commit.pipe(Effect.exit)
        expect(Exit.isFailure(refused)).toBe(true)
        if (Exit.isFailure(refused)) {
          expect((Cause.squash(refused.cause) as OperationError).operation).toBe("write_winner_refs")
        }
        expect(yield* sh("git rev-parse other")).toBe(base)
        expect(yield* sh("git rev-parse feature")).toBe(moved)
        expect(yield* sh(`git for-each-ref ${backupPrefix}`)).toBe("")
        // One that moved before the hold is refused before the checkout changes.
        expect(Exit.isFailure(yield* hold.pipe(Effect.exit))).toBe(true)
        yield* sh(`git update-ref refs/heads/feature ${base}`)
        expect(yield* recover).toBe(true)
        expect(yield* sh("git branch --show-current")).toBe("feature")
        expect(yield* sh("git rev-parse main")).toBe(target)

        const again = yield* hold
        yield* promote
        expect((yield* again.commit).map((item) => [item.ref, item.action])).toEqual([
          ["refs/heads/feature", deleted ? "deleted" : "updated"],
          ...(alone ? [] : [["refs/heads/other", "updated"]]),
        ])
        yield* again.abort
        expect(yield* sh("git branch --show-current")).toBe("main")
        expect(yield* sh("git status --porcelain")).toBe("")
        expect(yield* sh("git rev-parse main other")).toBe(`${agent}\n${alone ? base : agent}`)
        expect(yield* sh("git rev-parse --verify --quiet refs/heads/feature")).toBe(deleted ? "" : agent)
        expect(yield* sh(`git rev-parse ${backupPrefix}/heads/feature`)).toBe(base)
      }),
    )
  }

  it.live("fingerprints the developer's edits by content, not only by name", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      const write = (text: string) => Effect.promise(() => fs.writeFile(`${repo.path}/NOTES.md`, text, "utf8"))
      yield* write("base\n")
      yield* Effect.promise(() => $`git add NOTES.md && git commit -qm base`.cwd(repo.path).quiet())
      yield* write("mine\n")
      const first = yield* editsFingerprint(repo.path, ["NOTES.md", "gone.md"])
      expect(yield* editsFingerprint(repo.path, ["NOTES.md", "gone.md"])).toBe(first)
      // Edited again: the earlier answer no longer matches.
      yield* write("mine, edited again\n")
      const edited = yield* editsFingerprint(repo.path, ["NOTES.md", "gone.md"])
      expect(edited).not.toBe(first)
      // Staged without changing the file: the index is the developer's work too.
      yield* Effect.promise(() => $`git add NOTES.md`.cwd(repo.path).quiet())
      expect(yield* editsFingerprint(repo.path, ["NOTES.md", "gone.md"])).not.toBe(edited)
    }),
  )

  it.live("names the Git operation a checkout is part way through", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => fs.writeFile(`${repo.path}/a.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add a.txt && git commit -qm base`.cwd(repo.path).quiet())
      const main = (yield* Effect.promise(() => $`git branch --show-current`.cwd(repo.path).quiet().text())).trim()
      expect(yield* repositoryOperation(repo.path)).toBeUndefined()
      yield* Effect.promise(() => $`git switch -qc side`.cwd(repo.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${repo.path}/a.txt`, "side\n", "utf8"))
      yield* Effect.promise(() => $`git commit -qam side`.cwd(repo.path).quiet())
      yield* Effect.promise(() => $`git switch -q ${main}`.cwd(repo.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${repo.path}/a.txt`, "main\n", "utf8"))
      yield* Effect.promise(() => $`git commit -qam main`.cwd(repo.path).quiet())
      yield* Effect.promise(() => $`git merge side`.cwd(repo.path).quiet().nothrow())
      expect(yield* repositoryOperation(repo.path)).toBe("merge")
      yield* Effect.promise(() => $`git merge --abort`.cwd(repo.path).quiet())
      expect(yield* repositoryOperation(repo.path)).toBeUndefined()
    }),
  )

  it.live("names the Git operation a linked worktree is part way through, not its checkout's", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      const linked = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${repo.path}/a.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add a.txt && git commit -qm base`.cwd(repo.path).quiet())
      yield* Effect.promise(() => $`git branch side`.cwd(repo.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${repo.path}/a.txt`, "main\n", "utf8"))
      yield* Effect.promise(() => $`git commit -qam main`.cwd(repo.path).quiet())
      yield* Effect.promise(() => $`git worktree add -q ${linked.path} side`.cwd(repo.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${linked.path}`.cwd(repo.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => fs.writeFile(`${linked.path}/a.txt`, "side\n", "utf8"))
      yield* Effect.promise(() => $`git commit -qam side`.cwd(linked.path).quiet())
      const main = (yield* Effect.promise(() => $`git branch --show-current`.cwd(repo.path).quiet().text())).trim()
      // MERGE_HEAD lives in the linked worktree's own git directory, not the checkout's.
      yield* Effect.promise(() => $`git merge ${main}`.cwd(linked.path).quiet().nothrow())
      expect(yield* repositoryOperation(linked.path)).toBe("merge")
      expect(yield* repositoryOperation(repo.path)).toBeUndefined()
    }),
  )

  it.live("deletes a promotion's safety refs together or not at all", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      yield* Effect.promise(() => $`git commit -q --allow-empty -m base`.cwd(repo.path).quiet())
      const safetyRef = "refs/battles/atomic/turn-0/public-safety"
      yield* Effect.promise(() => $`git update-ref ${safetyRef} HEAD`.cwd(repo.path).quiet())
      yield* Effect.promise(() => $`git update-ref ${`${safetyRef}-index`} HEAD`.cwd(repo.path).quiet())
      const listed = () =>
        Effect.promise(() =>
          $`git for-each-ref ${"--format=%(refname)"} refs/battles/atomic/`.cwd(repo.path).quiet().text(),
        ).pipe(Effect.map((text) => text.split(/\r?\n/).filter(Boolean)))
      // A lock on one ref fails the whole transaction: the safety ref is still there to recover from.
      const lock = path.join(repo.path, ".git", `${safetyRef}-index.lock`)
      yield* Effect.promise(() => fs.writeFile(lock, ""))
      const refused = yield* Effect.exit(finishWinnerPromotion({ canonical: repo.path, safetyRef }))
      expect(Exit.isFailure(refused)).toBe(true)
      expect(yield* listed()).toEqual([safetyRef, `${safetyRef}-index`])
      // The marker and target refs were never written; deleting them is no error.
      yield* Effect.promise(() => fs.rm(lock))
      yield* finishWinnerPromotion({ canonical: repo.path, safetyRef })
      expect(yield* listed()).toEqual([])
    }),
  )

  it.live("reports where a branch the trunk may switch to stands", () =>
    Effect.gen(function* () {
      const repo = yield* scopedTmpdir({ git: true })
      const other = yield* scopedTmpdir()
      yield* Effect.promise(() => $`git commit -q --allow-empty -m base`.cwd(repo.path).quiet())
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(repo.path).quiet().text())).trim()
      const main = (yield* Effect.promise(() => $`git branch --show-current`.cwd(repo.path).quiet().text())).trim()
      expect(yield* inspectBranchTarget({ canonical: repo.path, branch: "missing" })).toEqual({ valid: true })
      expect(yield* inspectBranchTarget({ canonical: repo.path, branch: "bad..name" })).toEqual({ valid: false })
      // The trunk's own branch is not "checked out elsewhere".
      expect(yield* inspectBranchTarget({ canonical: repo.path, branch: main })).toEqual({ valid: true, tip: head })
      yield* Effect.promise(() => $`git worktree add -q -b busy ${other.path}/wt`.cwd(repo.path).quiet())
      const busy = yield* inspectBranchTarget({ canonical: repo.path, branch: "busy" })
      expect(busy.valid && busy.tip).toBe(head)
      expect(busy.valid && busy.checkedOutAt).toMatch(/[/\\]wt$/)
    }),
  )

  it.live("takes a branch another worktree has checked out by detaching that worktree", () =>
    Effect.gen(function* () {
      const { canonical, base, commit, prefix, imported, at, git } = yield* refFixture
      const other = yield* scopedTmpdir()
      yield* git(["branch", "busy", base])
      yield* git(["branch", "stuck", base])
      yield* git(["worktree", "add", `${other.path}/busy`, "busy"])
      yield* git(["worktree", "add", `${other.path}/stuck`, "stuck"])
      yield* Effect.promise(() => fs.writeFile(`${other.path}/busy/draft.txt`, "draft\n", "utf8"))
      const tip = yield* commit("tip", base)
      const later = yield* commit("later", base)
      yield* imported("refs/heads/busy", tip)
      yield* imported("refs/heads/stuck", tip)
      const branchOf = (path: string) =>
        Effect.promise(async () =>
          (await $`git symbolic-ref --quiet --short HEAD`.cwd(path).quiet().nothrow().text()).trim(),
        )
      const backupPrefix = "refs/battles/chat/turn-1/backup"

      const taken = yield* writeWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [{ ref: "refs/heads/busy", action: "agent", start: base, agent: tip, yours: base, checkedOutAt: `${other.path}/busy` }],
      })
      expect(taken).toEqual([{ ref: "refs/heads/busy", action: "updated" }])
      expect(yield* at("refs/heads/busy")).toBe(tip)
      expect(yield* branchOf(`${other.path}/busy`)).toBe("")
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(`${other.path}/busy`).quiet().text())).trim()).toBe(base)
      expect(yield* Effect.promise(() => fs.readFile(`${other.path}/busy/draft.txt`, "utf8"))).toBe("draft\n")

      // A failed transaction puts the worktree back on its branch.
      yield* git(["update-ref", "refs/heads/stuck", later])
      const failed = yield* writeWinnerRefs({
        canonical: canonical.path,
        backupPrefix,
        writes: [{ ref: "refs/heads/stuck", action: "agent", start: base, agent: tip, yours: base, checkedOutAt: `${other.path}/stuck` }],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect(yield* branchOf(`${other.path}/stuck`)).toBe("stuck")
      expect(yield* at("refs/heads/stuck")).toBe(later)
    }),
  )

  it.live("fast-forwards an existing branch to a winner that merged into it and switches the checkout", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const mainTip = (yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/feature.txt`, "feature\n", "utf8"))
      yield* Effect.promise(() => $`git add feature.txt && git commit -m feature`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )

      // The contestant checks out main and merges the chat branch into it.
      yield* Effect.promise(() => $`git switch arena-main`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git merge --no-ff --no-edit ${frozenHead}`.cwd(candidate.path).quiet())
      const mergeCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/base.txt`, "residual\n", "utf8"))
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/existing-ff/a",
      })
      expect(result.branch).toBe("arena-main")
      expect(result.rawHead).toBe(mergeCommit)
      expect(result.baseIsAncestor).toBe(true)
      // A production contestant lives in its own host, so its move of `arena-main` never
      // reaches the canonical repository. Put the canonical branch back where it was.
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main ${mainTip}`.cwd(canonical.path).quiet())

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: "arena-main",
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent", start: mainTip, agent: result.rawHead },
        safetyRef: "refs/battles/existing-ff/a-safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).toBe(mergeCommit)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "arena-main",
      )
      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()).toBe(
        mergeCommit,
      )
      expect((yield* Effect.promise(() => $`git rev-parse ${canonicalBranch}`.cwd(canonical.path).quiet().text())).trim()).toBe(
        frozenHead,
      )
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/base.txt`, "utf8"))).toBe("residual\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/feature.txt`, "utf8"))).toBe("feature\n")
      const safety = yield* Effect.promise(() =>
        $`git show-ref --verify --quiet refs/battles/existing-ff/a-safety-target-tip`.cwd(canonical.path).quiet().nothrow(),
      )
      expect(safety.exitCode).toBe(1)
    }),
  )

  it.live("takes a branch checked out in another worktree only when the developer agreed", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const mainTip = (yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()
      const frozenHead = mainTip
      const canonicalBranch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => $`git switch arena-main`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${candidate.path}/winner.txt`, "winner\n", "utf8"))
      yield* Effect.promise(() => $`git add winner.txt && git commit -m winner`.cwd(candidate.path).quiet())
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/existing-busy/a",
      })
      // The candidate stays on `arena-main`, which is exactly the situation to refuse.
      const beforeHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const promotion = yield* Effect.exit(
        promoteWinnerState({
          canonical: canonical.path,
          expectedBranch: canonicalBranch,
          targetBranch: "arena-main",
          frozenHead,
          baseWorkingTree: frozenHead,
          baseIndexTree: frozenHead,
          resultCommit: result.finalCommit,
          finalIndexTree: result.finalIndexTree,
          checkoutAction: { action: "agent", start: mainTip, agent: result.rawHead },
          safetyRef: "refs/battles/existing-busy/a-safety",
        }),
      )
      expect(Exit.isFailure(promotion)).toBe(true)
      if (Exit.isFailure(promotion)) {
        const failure = Cause.squash(promotion.cause)
        expect(failure).toBeInstanceOf(OperationError)
        expect((failure as OperationError).operation).toBe("target_branch_checked_out")
        expect((failure as OperationError).message).toContain(candidate.path)
      }
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(beforeHead)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(
        canonicalBranch,
      )
      const safety = yield* Effect.promise(() =>
        $`git show-ref --verify --quiet refs/battles/existing-busy/a-safety`.cwd(canonical.path).quiet().nothrow(),
      )
      expect(safety.exitCode).toBe(1)

      // Once the developer agrees to take the branch, that worktree is detached where it stood.
      const candidateHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const taken = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: "arena-main",
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent", start: frozenHead, agent: result.rawHead },
        takeTargetFrom: [candidate.path],
        safetyRef: "refs/battles/existing-busy/a-safety",
      })
      expect(taken.resultingHead).toBe(result.rawHead)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(
        "arena-main",
      )
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(candidate.path).quiet().text())).trim()).toBe("")
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()).toBe(
        candidateHead,
      )
    }),
  )

  it.live("replays a winner's first-parent chain when the existing branch advanced during the battle", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const mainTip = (yield* Effect.promise(() =>
        $`git rev-parse arena-main`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/feature.txt`, "feature\n", "utf8"))
      yield* Effect.promise(() => $`git add feature.txt && git commit -m feature`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => $`git switch arena-main`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git merge --no-ff --no-edit ${frozenHead}`.cwd(candidate.path).quiet())
      const mergeCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/existing-replay/a",
      })
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main ${mainTip}`.cwd(canonical.path).quiet())

      // `arena-main` advances in the canonical repository while the battle runs.
      yield* Effect.promise(() => $`git switch arena-main`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/other.txt`, "other\n", "utf8"))
      yield* Effect.promise(() => $`git add other.txt && git commit -m other`.cwd(canonical.path).quiet())
      const advancedTip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git switch ${canonicalBranch}`.cwd(canonical.path).quiet())

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: "arena-main",
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent_on_yours", start: mainTip, agent: result.rawHead },
        safetyRef: "refs/battles/existing-replay/a-safety",
      })
      expect(promoted.conflicts).toEqual([])
      expect(promoted.resultingHead).not.toBe(mergeCommit)
      expect(
        (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe("arena-main")
      expect((yield* Effect.promise(() => $`git rev-parse HEAD^`.cwd(canonical.path).quiet().text())).trim()).toBe(
        advancedTip,
      )
      expect(
        (yield* Effect.promise(() =>
          $`git rev-list --count ${advancedTip}..HEAD`.cwd(canonical.path).quiet().text(),
        )).trim(),
      ).toBe("1")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/feature.txt`, "utf8"))).toBe("feature\n")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/other.txt`, "utf8"))).toBe("other\n")
      expect((yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())).trim()).toBe("")
      // The three-way residual apply must not leave anything staged behind.
      expect(
        (yield* Effect.promise(() => $`git diff --cached --name-only`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe("")
    }),
  )

  it.live("leaves a conflicting existing-branch replay in git conflict state", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add shared.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const mainTip = (yield* Effect.promise(() =>
        $`git rev-parse arena-main`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "feature\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am feature`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() =>
        $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet(),
      )
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow(),
        ).pipe(Effect.ignore),
      )
      yield* Effect.promise(() => $`git switch arena-main`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git merge --no-ff --no-edit ${frozenHead}`.cwd(candidate.path).quiet())
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/existing-conflict/a",
      })
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main ${mainTip}`.cwd(canonical.path).quiet())

      yield* Effect.promise(() => $`git switch arena-main`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/shared.txt`, "main edit\n", "utf8"))
      yield* Effect.promise(() => $`git commit -am main-edit`.cwd(canonical.path).quiet())
      const advancedTip = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git switch ${canonicalBranch}`.cwd(canonical.path).quiet())

      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: "arena-main",
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "combine", start: mainTip, agent: result.rawHead },
        safetyRef: "refs/battles/existing-conflict/a-safety",
        retainSafetyRef: true,
      })
      expect(promoted.conflicts).toEqual(["shared.txt"])
      expect(promoted.resultingHead).toBe(advancedTip)
      expect(
        (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim(),
      ).toBe("arena-main")
      const status = yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())
      expect(status).toContain(" M shared.txt")
      expect(yield* Effect.promise(() => fs.readFile(`${canonical.path}/shared.txt`, "utf8"))).toContain("<<<<<<<")
    }),
  )

  it.live("restores an existing target branch and the original checkout after an interrupted promotion", () =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/base.txt`, "base\n", "utf8"))
      yield* Effect.promise(() => $`git add base.txt && git commit -m base`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(canonical.path).quiet())
      const mainTip = (yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/feature.txt`, "feature\n", "utf8"))
      yield* Effect.promise(() => $`git add feature.txt && git commit -m feature`.cwd(canonical.path).quiet())
      const frozenHead = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()
      const canonicalBranch = (yield* Effect.promise(() =>
        $`git branch --show-current`.cwd(canonical.path).quiet().text(),
      )).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* Effect.promise(() => $`git switch arena-main`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git merge --no-ff --no-edit ${frozenHead}`.cwd(candidate.path).quiet())
      const mergeCommit = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(candidate.path).quiet().text())).trim()
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/existing-recovery/a",
      })
      yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* Effect.promise(() => $`git branch --force arena-main ${mainTip}`.cwd(canonical.path).quiet())

      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public-staged.txt`, "staged\n", "utf8"))
      yield* Effect.promise(() => $`git add public-staged.txt`.cwd(canonical.path).quiet())
      yield* Effect.promise(() => fs.writeFile(`${canonical.path}/public-untracked.txt`, "untracked\n", "utf8"))
      const safetyRef = "refs/battles/existing-recovery/public-safety"
      const promoted = yield* promoteWinnerState({
        canonical: canonical.path,
        expectedBranch: canonicalBranch,
        targetBranch: "arena-main",
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        checkoutAction: { action: "agent", start: mainTip, agent: result.rawHead },
        safetyRef,
        retainSafetyRef: true,
      })
      expect(promoted.conflicts).toEqual([])
      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()).toBe(
        mergeCommit,
      )

      expect(
        yield* recoverFailedPromotion({
          canonical: canonical.path,
          safetyRef,
          expectedBranch: canonicalBranch,
          targetBranch: "arena-main",
        }),
      ).toBe(true)
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()).toBe(
        canonicalBranch,
      )
      expect((yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(canonical.path).quiet().text())).trim()).toBe(frozenHead)
      expect((yield* Effect.promise(() => $`git rev-parse arena-main`.cwd(canonical.path).quiet().text())).trim()).toBe(
        mainTip,
      )
      const status = yield* Effect.promise(() => $`git status --short`.cwd(canonical.path).quiet().text())
      expect(status).toContain("A  public-staged.txt\n")
      expect(status).toContain("?? public-untracked.txt\n")
      for (const suffix of ["", "-index", "-target-tip", "-target-existing"]) {
        const left = yield* Effect.promise(() =>
          $`git show-ref --verify --quiet ${safetyRef}${suffix}`.cwd(canonical.path).quiet().nothrow(),
        )
        expect(left.exitCode).toBe(1)
      }
    }),
  )
})

/**
 * The developer keeps working in the public checkout while a battle runs. Whatever the vote does
 * to the winner's changes, the developer's own uncommitted work must come back, and a file both
 * sides touched must end as one ordinary conflicted file.
 */
describe("ArenaGit public edits around a vote", () => {
  const read = (path: string) => Effect.promise(() => fs.readFile(path, "utf8"))
  const write = (path: string, content: string) => Effect.promise(() => fs.writeFile(path, content, "utf8"))
  const status = (cwd: string) =>
    Effect.promise(() => $`git status --short`.cwd(cwd).quiet().text()).pipe(
      Effect.map((text) => text.split("\n").filter(Boolean).sort()),
    )
  const head = (cwd: string) => Effect.promise(() => $`git rev-parse HEAD`.cwd(cwd).quiet().text()).pipe(Effect.map((t) => t.trim()))
  const markers = (text: string) => text.split("<<<<<<<").length - 1

  /** Seed C1, run the winner in a detached worktree, run the developer in the public checkout, then vote. */
  type BattleInput = {
    readonly winner: (worktree: string) => Effect.Effect<void>
    readonly developer: (canonical: string) => Effect.Effect<void>
    readonly targetBranch?: string
    readonly rawHead?: boolean
  }
  // Seed the canonical repo, let the winner work in a detached worktree, finalize it, then let
  // the developer edit the canonical checkout. Returns everything a promotion call needs.
  const arrange = (input: BattleInput) =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      yield* write(`${canonical.path}/README.md`, "Title: original\n")
      yield* write(`${canonical.path}/notes.txt`, "notes\n")
      yield* write(`${canonical.path}/lib.js`, "export const x = 1;\n")
      yield* write(`${canonical.path}/shared.txt`, "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n")
      yield* Effect.promise(() => fs.mkdir(`${canonical.path}/src`, { recursive: true }))
      yield* write(`${canonical.path}/src/deep.js`, "deep\n")
      yield* Effect.promise(() => $`git add -A && git commit -m c1`.cwd(canonical.path).quiet())
      const frozenHead = yield* head(canonical.path)
      const branch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(canonical.path).quiet().text())).trim()
      yield* Effect.promise(() => $`git worktree add --detach ${candidate.path} ${frozenHead}`.cwd(canonical.path).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
          Effect.ignore,
        ),
      )
      yield* input.winner(candidate.path)
      const result = yield* finalize({ worktree: candidate.path, baseSHA: frozenHead, permanentRef: "refs/battles/public-edits/a" })
      if (input.rawHead) yield* Effect.promise(() => $`git switch --detach`.cwd(candidate.path).quiet())
      yield* input.developer(canonical.path)
      const promotion = {
        canonical: canonical.path,
        expectedBranch: branch,
        ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef: "refs/battles/public-edits/safety",
        retainSafetyRef: true,
      }
      // The review's proposal for the checkout branch: the agent's commits when the developer
      // left the branch alone, replayed onto the developer's when that is clean, and combined
      // with markers when it is not.
      if (result.rawHead === frozenHead) return { canonical: canonical.path, frozenHead, promotion }
      const branchTip = input.targetBranch
        ? (yield* Effect.promise(() => $`git rev-parse ${input.targetBranch}`.cwd(canonical.path).quiet().text())).trim()
        : yield* head(canonical.path)
      const checkoutAction = (action: BranchAction) => ({ action, start: frozenHead, agent: result.rawHead })
      if (branchTip === frozenHead) {
        return { canonical: canonical.path, frozenHead, promotion: { ...promotion, checkoutAction: checkoutAction("agent") } }
      }
      const replay = yield* promoteWinnerState({ ...promotion, checkoutAction: checkoutAction("agent_on_yours"), dryRun: true }).pipe(
        Effect.exit,
      )
      const action = Exit.isSuccess(replay) ? "agent_on_yours" : "combine"
      return { canonical: canonical.path, frozenHead, promotion: { ...promotion, checkoutAction: checkoutAction(action) } }
    })
  const battle = (input: BattleInput) =>
    Effect.gen(function* () {
      const { canonical, frozenHead, promotion } = yield* arrange(input)
      const promoted = yield* promoteWinnerState(promotion)
      const accepted =
        promoted.conflicts.length > 0
          ? yield* acceptWinnerConflicts({ canonical, reported: promoted.conflicts })
          : { conflicts: [] as readonly string[] }
      yield* finishWinnerPromotion({ canonical, safetyRef: "refs/battles/public-edits/safety" })
      expect(yield* hasCherryPickInProgress(canonical)).toBe(false)
      return { canonical, frozenHead, promoted, accepted }
    })

  const unrelatedWork = (canonical: string) =>
    Effect.gen(function* () {
      yield* write(`${canonical}/notes.txt`, "notes\nuncommitted edit\n")
      yield* write(`${canonical}/scratch.txt`, "scratch\n")
      yield* write(`${canonical}/staged.txt`, "staged\n")
      yield* Effect.promise(() => $`git add staged.txt`.cwd(canonical).quiet())
    })
  const expectUnrelatedWork = (canonical: string) =>
    Effect.gen(function* () {
      expect(yield* read(`${canonical}/notes.txt`)).toBe("notes\nuncommitted edit\n")
      expect(yield* read(`${canonical}/scratch.txt`)).toBe("scratch\n")
      expect(yield* read(`${canonical}/staged.txt`)).toBe("staged\n")
      const lines = yield* status(canonical)
      expect(lines).toContain(" M notes.txt")
      expect(lines).toContain("?? scratch.txt")
      expect(lines).toContain("A  staged.txt")
    })

  it.live("A: an uncommitted public edit that overlaps the winner's commit conflicts once, and other work survives", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("Title: developer")
      yield* expectUnrelatedWork(b.canonical)
      expect(yield* status(b.canonical)).toContain(" M README.md")
    }),
  )

  it.live("B: a staged public edit that overlaps the winner's commit conflicts once, and other work survives", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git add README.md`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("Title: developer")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("C: a zero-commit winner that conflicts with a public commit keeps the developer's other work", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) => write(`${w}/README.md`, "Title: agents\n"),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git commit -qam c2`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      expect(yield* head(b.canonical)).not.toBe(b.frozenHead)
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("Title: developer")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("D: public deletions, staged and unstaged, survive a conflicted replay", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git commit -qam c2`.cwd(c).quiet())
            yield* Effect.promise(() => $`git rm -q lib.js`.cwd(c).quiet())
            yield* Effect.promise(() => fs.rm(`${c}/notes.txt`))
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      expect(yield* status(b.canonical)).toEqual([" D notes.txt", " M README.md", "D  lib.js"])
    }),
  )

  it.live("E: an untracked public file the winner also committed becomes one conflicted file", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/new.txt`, "winner\n")
            yield* Effect.promise(() => $`git add new.txt && git commit -qm add`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/new.txt`, "public\n")
            yield* unrelatedWork(c)
          }),
      })
      const newFile = yield* read(`${b.canonical}/new.txt`)
      expect(newFile).toContain("public")
      expect(newFile).toContain("winner")
      expect(b.accepted.conflicts).toEqual(["new.txt"])
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("F: an uncommitted public edit to the file that already conflicts does not nest markers", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git commit -qam c2`.cwd(c).quiet())
            yield* write(`${c}/README.md`, "Title: developer\nuncommitted line\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("uncommitted line")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("G: a clean replay over a public commit keeps the developer's other work", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/lib.js`, "export const x = 2;\n")
            yield* Effect.promise(() => $`git commit -qam c2`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.promoted.conflicts).toEqual([])
      expect((yield* Effect.promise(() => $`git log --format=%s -3`.cwd(b.canonical).quiet().text())).trim()).toBe("retitle\nc2\nc1")
      expect(yield* read(`${b.canonical}/README.md`)).toBe("Title: agents\n")
      expect(yield* read(`${b.canonical}/lib.js`)).toBe("export const x = 2;\n")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("H: a public edit in another hunk of a file the winner committed merges without conflict", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/shared.txt`, "winner\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n")
            yield* Effect.promise(() => $`git commit -qam top`.cwd(w).quiet())
          }),
        developer: (c) => write(`${c}/shared.txt`, "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\npublic\n"),
      })
      expect(b.promoted.conflicts).toEqual([])
      expect(yield* read(`${b.canonical}/shared.txt`)).toBe("winner\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\npublic\n")
      expect(yield* status(b.canonical)).toEqual([" M shared.txt"])
    }),
  )

  it.live("J: an uncommitted public edit to a file the winner deleted keeps the developer's copy", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) => Effect.promise(() => $`git rm -q lib.js && git commit -qm drop`.cwd(w).quiet()),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/lib.js`, "export const x = 1;\nexport const y = 2;\n")
            yield* unrelatedWork(c)
          }),
      })
      expect((yield* Effect.promise(() => $`git log --format=%s -1`.cwd(b.canonical).quiet().text())).trim()).toBe("drop")
      expect(yield* read(`${b.canonical}/lib.js`)).toBe("export const x = 1;\nexport const y = 2;\n")
      expect(b.accepted.conflicts).toEqual(["lib.js"])
      expect(yield* status(b.canonical)).toContain("?? lib.js")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("K: an uncommitted public edit to a file the winner renamed follows the rename", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) => Effect.promise(() => $`git mv lib.js util.js && git commit -qm rename`.cwd(w).quiet()),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/lib.js`, "export const x = 1;\nexport const y = 2;\n")
            yield* unrelatedWork(c)
          }),
      })
      expect((yield* Effect.promise(() => $`git log --format=%s -1`.cwd(b.canonical).quiet().text())).trim()).toBe("rename")
      // Rename detection carries the developer's edit into the renamed file.
      expect(yield* read(`${b.canonical}/util.js`)).toBe("export const x = 1;\nexport const y = 2;\n")
      expect(yield* Effect.promise(() => fs.access(`${b.canonical}/lib.js`).then(() => true, () => false))).toBe(false)
      expect(b.accepted.conflicts).toEqual([])
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("L: a zero-commit winner and an uncommitted public edit to the same file conflict once", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) => write(`${w}/README.md`, "Title: agents\n"),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("Title: developer")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("M: an uncommitted public edit to a file whose directory the winner removed comes back", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) => Effect.promise(() => $`git rm -q src/deep.js && git commit -qm drop-dir`.cwd(w).quiet()),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/src/deep.js`, "deep\nedited\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(yield* read(`${b.canonical}/src/deep.js`)).toBe("deep\nedited\n")
      expect(b.accepted.conflicts).toEqual(["src/deep.js"])
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("N: a public deletion of a file the winner committed to keeps the winner's copy and reports it", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/lib.js`, "export const x = 2;\n")
            yield* Effect.promise(() => $`git commit -qam bump`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => fs.rm(`${c}/lib.js`))
            yield* unrelatedWork(c)
          }),
      })
      expect((yield* Effect.promise(() => $`git log --format=%s -1`.cwd(b.canonical).quiet().text())).trim()).toBe("bump")
      expect(b.accepted.conflicts).toEqual(["lib.js"])
      expect(yield* read(`${b.canonical}/lib.js`)).toBe("export const x = 2;\n")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("O: a public rename of a file the winner committed to carries the edit into the new name", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/lib.js`, "export const x = 2;\n")
            yield* Effect.promise(() => $`git commit -qam bump`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => $`git mv lib.js util.js`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual([])
      // Rename detection carries the winner's edit into the renamed file.
      expect(yield* read(`${b.canonical}/util.js`)).toBe("export const x = 2;\n")
      expect(yield* Effect.promise(() => fs.access(`${b.canonical}/lib.js`).then(() => true, () => false))).toBe(false)
      expect(yield* status(b.canonical)).toContain("R  lib.js -> util.js")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("P: a public commit that deleted a file the winner committed to ends as one reported conflict", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/lib.js`, "export const x = 2;\n")
            yield* Effect.promise(() => $`git commit -qam bump`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => $`git rm -q lib.js && git commit -qm drop`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["lib.js"])
      expect(yield* read(`${b.canonical}/lib.js`)).toBe("export const x = 2;\n")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("Q: a staged copy that differs from the working copy keeps both copies, each with markers", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: staged\n")
            yield* Effect.promise(() => $`git add README.md`.cwd(c).quiet())
            yield* write(`${c}/README.md`, "Title: worktree\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      expect(readme).toContain("Title: agents")
      expect(readme).toContain("Title: worktree")
      const staged = yield* Effect.promise(() => $`git show :README.md`.cwd(b.canonical).quiet().text())
      expect(markers(staged)).toBe(1)
      expect(staged).toContain("Title: agents")
      expect(staged).toContain("Title: staged")
      expect(yield* status(b.canonical)).toContain("MM README.md")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("the safety net reports a staged copy that neither the index nor the working tree would keep", () =>
    Effect.gen(function* () {
      // Trees as the old index reset produced them for case Q: the working tree carries markers
      // with the developer's working copy, but the index went back to HEAD, so the staged copy
      // "Title: staged" is nowhere in the state about to be written.
      const repo = yield* scopedTmpdir({ git: true })
      yield* write(`${repo.path}/README.md`, "Title: original\n")
      yield* write(`${repo.path}/notes.txt`, "notes\n")
      yield* Effect.promise(() => $`git add -A && git commit -qm c1`.cwd(repo.path).quiet())
      const treeWith = (files: Record<string, string>) =>
        Effect.gen(function* () {
          const index = `${repo.path}/.git/scratch-index`
          const env = { ...process.env, GIT_INDEX_FILE: index }
          yield* Effect.promise(() => $`git read-tree HEAD`.cwd(repo.path).env(env).quiet())
          for (const [path, content] of Object.entries(files)) {
            const blob = (yield* Effect.promise(() => $`git hash-object -w --stdin < ${new Response(content)}`.cwd(repo.path).quiet().text())).trim()
            yield* Effect.promise(() => $`git update-index --add --cacheinfo 100644,${blob},${path}`.cwd(repo.path).env(env).quiet())
          }
          return (yield* Effect.promise(() => $`git write-tree`.cwd(repo.path).env(env).quiet().text())).trim()
        })
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(repo.path).quiet().text())).trim()
      const staged = yield* treeWith({ "README.md": "Title: staged\n" })
      const working = yield* treeWith({ "README.md": "Title: worktree\n", "notes.txt": "notes\nedit\n" })
      const winner = yield* treeWith({ "README.md": "Title: agents\n" })
      const merged = yield* treeWith({
        "README.md": "<<<<<<< ours\nTitle: worktree\n=======\nTitle: agents\n>>>>>>> theirs\n",
        "notes.txt": "notes\nedit\n",
      })
      const check = (input: { readonly indexTree: string; readonly stagedCopiesKept: ReadonlySet<string> }) =>
        Effect.gen(function* () {
          const git = yield* Git.Service
          return yield* unrecoverablePublicEdits(git, repo.path, {
            publicBase: head,
            publicWorkingTree: working,
            publicIndexBase: head,
            publicIndexTree: staged,
            winnerWorktree: winner,
            winnerIndex: winner,
            worktreeTree: merged,
            conflicts: ["README.md"],
            ...input,
          })
        })
      // Index reset to HEAD: the staged copy is lost, and the message names it.
      const lost = yield* check({ indexTree: head, stagedCopiesKept: new Set() })
      expect(lost).toEqual([{ path: "README.md", layers: ["staged"] }])
      expect(publicEditsAtRiskMessage(lost)).toContain("README.md (staged copy)")
      // The same trees with the index entry rebuilt around the staged copy: nothing is at risk.
      const stagedMarkers = yield* treeWith({
        "README.md": "<<<<<<< ours\nTitle: staged\n=======\nTitle: agents\n>>>>>>> theirs\n",
      })
      expect(yield* check({ indexTree: stagedMarkers, stagedCopiesKept: new Set(["README.md"]) })).toEqual([])
      // A working copy that the written tree drops in favour of the winner's side is reported too.
      const dropped = yield* Effect.gen(function* () {
        const git = yield* Git.Service
        return yield* unrecoverablePublicEdits(git, repo.path, {
          publicBase: head,
          publicWorkingTree: working,
          publicIndexBase: head,
          publicIndexTree: head,
          winnerWorktree: winner,
          winnerIndex: winner,
          worktreeTree: winner,
          indexTree: winner,
          conflicts: [],
          stagedCopiesKept: new Set(),
        })
      })
      expect(dropped.map((item) => item.path)).toEqual(["README.md", "notes.txt"])
    }),
  )

  it.live("R: the winner's own uncommitted edits survive a conflicted replay", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
            yield* write(`${w}/lib.js`, "export const x = 1;\n// winner note\n")
            yield* write(`${w}/winner-new.txt`, "winner new\n")
            yield* Effect.promise(() => $`git add winner-new.txt`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git commit -qam c2`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      expect(yield* read(`${b.canonical}/lib.js`)).toBe("export const x = 1;\n// winner note\n")
      expect(yield* read(`${b.canonical}/winner-new.txt`)).toBe("winner new\n")
      expect(yield* status(b.canonical)).toContain("A  winner-new.txt")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("S: an untracked public file identical to one the winner added is not a conflict", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        winner: (w) =>
          Effect.gen(function* () {
            yield* write(`${w}/new.txt`, "same\n")
            yield* Effect.promise(() => $`git add new.txt && git commit -qm add`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            yield* write(`${c}/new.txt`, "same\n")
            yield* unrelatedWork(c)
          }),
      })
      expect(b.promoted.conflicts).toEqual([])
      expect(yield* read(`${b.canonical}/new.txt`)).toBe("same\n")
      yield* expectUnrelatedWork(b.canonical)
    }),
  )

  it.live("I: a conflicted existing-branch replay still restores the developer's other work", () =>
    Effect.gen(function* () {
      const b = yield* battle({
        targetBranch: "arena-main",
        rawHead: true,
        winner: (w) =>
          Effect.gen(function* () {
            // arena-main exists at C1 in the host; the winner switches to it and commits there.
            yield* Effect.promise(() => $`git branch arena-main HEAD`.cwd(w).quiet())
            yield* Effect.promise(() => $`git switch arena-main`.cwd(w).quiet())
            yield* write(`${w}/README.md`, "Title: agents\n")
            yield* Effect.promise(() => $`git commit -qam retitle`.cwd(w).quiet())
          }),
        developer: (c) =>
          Effect.gen(function* () {
            // The canonical arena-main moves to a conflicting commit while the developer keeps
            // editing on the chat branch.
            // Worktrees share refs, so the winner's branch already exists here; put it back at C1.
            yield* Effect.promise(() => $`git branch -f arena-main HEAD`.cwd(c).quiet())
            const chatBranch = (yield* Effect.promise(() => $`git branch --show-current`.cwd(c).quiet().text())).trim()
            yield* Effect.promise(() => $`git switch -q arena-main`.cwd(c).quiet())
            yield* write(`${c}/README.md`, "Title: developer\n")
            yield* Effect.promise(() => $`git commit -qam main-retitle`.cwd(c).quiet())
            yield* Effect.promise(() => $`git switch -q ${chatBranch}`.cwd(c).quiet())
            yield* unrelatedWork(c)
          }),
      })
      expect(b.accepted.conflicts).toEqual(["README.md"])
      expect((yield* Effect.promise(() => $`git branch --show-current`.cwd(b.canonical).quiet().text())).trim()).toBe("arena-main")
      const readme = yield* read(`${b.canonical}/README.md`)
      expect(markers(readme)).toBe(1)
      yield* expectUnrelatedWork(b.canonical)
    }),
  )
})

/**
 * A contestant worktree is kept between turns and synced back to the frozen base. Each case leaves
 * the worktree the way a contestant could, checks that verification notices, then syncs and expects
 * the worktree to match the canonical checkout the base was frozen from, as a new one would.
 */
describe("ArenaGit contestant worktree sync", () => {
  type Target = "branch" | "detached"
  type Arrange = {
    readonly dirty?: boolean
    readonly target?: Target
    readonly gitlink?: boolean
    /** Canonical edits after the base commit and before the freeze. */
    readonly developer?: (canonical: string) => Effect.Effect<void>
    /** Where the worktree and its host go; a fresh temporary directory by default. */
    readonly parent?: (canonical: string) => Effect.Effect<string>
    /**
     * Whether the worktree's `git status` reads as the canonical checkout's. It does not when the
     * checkout holds an embedded repository: the contestant has its files and no `.git`.
     */
    readonly sameStatus?: boolean
  }
  type Fixture = {
    readonly canonical: string
    readonly host: string
    readonly slot: string
    readonly branch?: string
    readonly state: VerifyContestantStateInput
    /** `git status` of the canonical checkout at the freeze. */
    readonly expected: string
  }

  const git = (cwd: string, ...args: string[]) =>
    Effect.promise(() => $`git ${args}`.cwd(cwd).quiet().text()).pipe(Effect.map((text) => text.trim()))
  const write = (file: string, content: string) =>
    Effect.promise(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
    })
  const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))
  const exists = (file: string) => Effect.promise(async () => Boolean(await fs.lstat(file).catch(() => undefined)))
  const names = (directory: string) => Effect.promise(() => fs.readdir(directory))
  const status = (cwd: string) => git(cwd, "status", "--porcelain=v1", "--untracked-files=all")
  // One name, composed as git writes it on macOS and decomposed as another tool may.
  const composed = `caf${String.fromCodePoint(0xe9)}`
  const decomposed = `cafe${String.fromCodePoint(0x301)}`
  const failure = <A>(effect: Effect.Effect<A, OperationError, Git.Service>) =>
    Effect.flip(effect).pipe(
      Effect.map((error) => {
        expect(error).toBeInstanceOf(OperationError)
        return error.operation
      }),
    )

  const arrange = (options: Arrange = {}) =>
    Effect.gen(function* () {
      const canonical = (yield* scopedTmpdir({ git: true })).path
      yield* write(`${canonical}/README.md`, "readme\n")
      yield* write(`${canonical}/.gitignore`, "*.log\n")
      yield* write(`${canonical}/src/a.txt`, "a\n")
      yield* write(`${canonical}/src/b.txt`, "b\n")
      yield* write(`${canonical}/src/lib/c.txt`, "c\n")
      yield* write(`${canonical}/docs/guide.md`, "guide\n")
      if (options.gitlink) {
        const root = yield* git(canonical, "rev-parse", "HEAD")
        yield* git(canonical, "update-index", "--add", "--cacheinfo", `160000,${root},vendor/lib`)
        yield* Effect.promise(() => fs.mkdir(`${canonical}/vendor/lib`, { recursive: true }))
      }
      yield* git(canonical, "add", "-A")
      yield* git(canonical, "commit", "-qm", "base")
      if (options.dirty) {
        yield* write(`${canonical}/src/a.txt`, "a staged\n")
        yield* git(canonical, "add", "src/a.txt")
        yield* write(`${canonical}/src/a.txt`, "a staged and unstaged\n")
        yield* write(`${canonical}/src/b.txt`, "b unstaged\n")
        yield* write(`${canonical}/staged.txt`, "staged\n")
        yield* git(canonical, "add", "staged.txt")
        yield* write(`${canonical}/src/new/untracked.txt`, "untracked\n")
        yield* Effect.promise(() => fs.rm(`${canonical}/docs/guide.md`))
      }
      if (options.developer) yield* options.developer(canonical)
      const base = yield* snapshotBase({ canonical })
      const parent = options.parent ? yield* options.parent(canonical) : (yield* scopedTmpdir()).path
      const slot = path.join(parent, "slot")
      const host = `${slot}.git`
      // What the worktree module builds: a copy of the canonical git directory, bare, without the
      // canonical index, with a worktree added for the frozen HEAD.
      yield* Effect.promise(() => $`cp -R ${canonical}/.git ${host}`.quiet())
      yield* git(host, "config", "--file", `${host}/config`, "core.bare", "true")
      yield* Effect.promise(() => fs.rm(`${host}/index`, { force: true }))
      yield* write(`${host}/info/exclude`, "/.agent-duel/\n")
      const branch = options.target === "detached" ? undefined : base.branch
      yield* git(
        parent,
        "--git-dir",
        host,
        "worktree",
        "add",
        "-q",
        ...(branch ? ["-B", branch] : ["--detach"]),
        slot,
        base.frozenHead,
      )
      const state = {
        worktree: slot,
        frozenHead: base.frozenHead,
        indexTree: base.indexTree,
        workingTree: base.baseTree,
        ...(branch ? { branch } : {}),
      } satisfies VerifyContestantStateInput
      // A new worktree goes through the same sync as a kept one.
      yield* syncContestantState(state)
      yield* verifyContestantState(state)
      const expected = yield* status(canonical)
      if (options.sameStatus !== false) expect(yield* status(slot)).toBe(expected)
      return { canonical, host, slot, ...(branch ? { branch } : {}), state, expected } satisfies Fixture
    })

  const leftovers = (fixture: Fixture) =>
    Effect.gen(function* () {
      const slot = fixture.slot
      yield* write(`${slot}/src/a.txt`, "agent staged\n")
      yield* write(`${slot}/agent-untracked.txt`, "agent\n")
      yield* git(slot, "add", "-A")
      yield* write(`${slot}/debug.log`, "staged although ignored\n")
      yield* git(slot, "add", "-f", "debug.log")
      yield* write(`${slot}/src/b.txt`, "agent unstaged\n")
      yield* write(`${slot}/src/lib/scratch.txt`, "agent untracked\n")
      yield* Effect.promise(() => fs.rm(`${slot}/src/lib/c.txt`))
      yield* write(`${slot}/empty-parent/deep/file.txt`, "agent\n")
    })

  type Scenario = {
    readonly name: string
    readonly arrange?: Arrange
    /** Skip unless the worktree's filesystem folds case, as APFS does by default. */
    readonly foldsCase?: boolean
    /** Skip where the filesystem cannot hold what the scenario leaves behind. */
    readonly unsupported?: boolean
    /** The operation verification fails with before the sync. */
    readonly caught: string
    readonly leave: (fixture: Fixture) => Effect.Effect<void>
    readonly check?: (fixture: Fixture, synced: SyncedContestantState) => Effect.Effect<void>
  }

  const scenarios: Scenario[] = [
    ...(
      [
        { dirty: false, target: "branch" },
        { dirty: true, target: "branch" },
        { dirty: false, target: "detached" },
        { dirty: true, target: "detached" },
      ] satisfies { dirty: boolean; target: Target }[]
    ).map(
      (base): Scenario => ({
        name: `staged, unstaged and untracked leftovers on a ${base.dirty ? "dirty" : "clean"} base, ${base.target} HEAD`,
        arrange: base,
        caught: "verify_contestant_index",
        leave: leftovers,
        check: (fixture) =>
          Effect.gen(function* () {
            expect(yield* exists(`${fixture.slot}/debug.log`)).toBe(false)
            expect(yield* exists(`${fixture.slot}/empty-parent`)).toBe(false)
            expect(yield* read(`${fixture.slot}/src/lib/c.txt`)).toBe("c\n")
          }),
      }),
    ),
    {
      name: "commits on the branch",
      caught: "verify_contestant_head",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* write(`${slot}/src/a.txt`, "agent\n")
          yield* git(slot, "commit", "-qam", "agent one")
          yield* write(`${slot}/agent.txt`, "agent\n")
          yield* git(slot, "add", "agent.txt")
          yield* git(slot, "commit", "-qm", "agent two")
        }),
      check: ({ slot, branch, state }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`)
          expect(yield* git(slot, "rev-parse", `refs/heads/${branch}`)).toBe(state.frozenHead)
        }),
    },
    {
      name: "a switch to a new branch",
      caught: "verify_contestant_branch",
      leave: ({ slot }) => git(slot, "switch", "-q", "-c", "feature").pipe(Effect.asVoid),
      check: ({ slot, branch }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`)
        }),
    },
    {
      name: "a detached HEAD",
      caught: "verify_contestant_branch",
      leave: ({ slot }) => git(slot, "switch", "-q", "--detach").pipe(Effect.asVoid),
      check: ({ slot, branch }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`)
        }),
    },
    {
      name: "a branch checked out where the base was detached",
      arrange: { target: "detached", dirty: true },
      caught: "verify_contestant_head",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* git(slot, "switch", "-q", "-c", "scratch")
          yield* git(slot, "commit", "-qam", "scratch")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "rev-parse", "--symbolic-full-name", "HEAD")).toBe("HEAD")
        }),
    },
    {
      name: "a deleted branch ref",
      caught: "verify_contestant_head",
      leave: ({ slot, branch }) => git(slot, "update-ref", "-d", `refs/heads/${branch}`).pipe(Effect.asVoid),
      check: ({ slot, branch, state }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "rev-parse", `refs/heads/${branch}`)).toBe(state.frozenHead)
        }),
    },
    {
      name: "a branch turned into a symbolic ref",
      caught: "verify_contestant_branch",
      leave: ({ slot, branch }) =>
        Effect.gen(function* () {
          yield* git(slot, "branch", "other")
          yield* git(slot, "symbolic-ref", `refs/heads/${branch}`, "refs/heads/other")
        }),
      check: ({ slot, branch }) =>
        Effect.gen(function* () {
          const symbolic = yield* Effect.promise(() =>
            $`git symbolic-ref -q ${`refs/heads/${branch}`}`.cwd(slot).quiet().nothrow(),
          )
          expect(symbolic.exitCode).toBe(1)
        }),
    },
    {
      name: "HEAD attached through a symbolic ref to the branch",
      caught: "verify_contestant_branch",
      leave: ({ slot, branch }) =>
        Effect.gen(function* () {
          yield* git(slot, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`)
          yield* git(slot, "symbolic-ref", "HEAD", "refs/heads/alias")
        }),
      check: ({ slot, branch }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "symbolic-ref", "--no-recurse", "HEAD")).toBe(`refs/heads/${branch}`)
        }),
    },
    {
      name: "an intent-to-add entry for a file the base has untracked",
      arrange: { dirty: true },
      caught: "verify_contestant_index",
      leave: ({ slot }) => git(slot, "add", "-N", "src/new/untracked.txt").pipe(Effect.asVoid),
    },
    {
      name: "an untracked nested repository",
      caught: "verify_contestant_nested_repos",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* write(`${slot}/nested/n.txt`, "nested\n")
          yield* git(`${slot}/nested`, "init", "-q")
          yield* git(`${slot}/nested`, "add", "-A")
          yield* git(`${slot}/nested`, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "nested")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* exists(`${slot}/nested`)).toBe(false)
        }),
    },
    {
      name: "a .git inside tracked directories",
      caught: "verify_contestant_nested_git",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* git(`${slot}/src`, "init", "-q")
          yield* write(`${slot}/src/lib/.git`, "gitdir: /nowhere\n")
        }),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.nestedGitRemoved).toBe(2)
          expect(yield* exists(`${slot}/src/.git`)).toBe(false)
          expect(yield* exists(`${slot}/src/lib/.git`)).toBe(false)
          expect(path.resolve(yield* git(`${slot}/src`, "rev-parse", "--show-toplevel"))).toBe(slot)
        }),
    },
    {
      name: "skip-worktree and assume-unchanged flags",
      caught: "verify_contestant_index_flags",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* git(slot, "update-index", "--skip-worktree", "src/b.txt")
          yield* Effect.promise(() => fs.rm(`${slot}/src/b.txt`))
          yield* git(slot, "update-index", "--assume-unchanged", "src/a.txt")
          yield* write(`${slot}/src/a.txt`, "hidden edit\n")
        }),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.indexRebuilt).toBe(true)
          expect(yield* read(`${slot}/src/a.txt`)).toBe("a\n")
          expect(yield* read(`${slot}/src/b.txt`)).toBe("b\n")
          const tags = (yield* git(slot, "ls-files", "-v")).split("\n").map((line) => line.slice(0, 2))
          expect(new Set(tags)).toEqual(new Set(["H "]))
        }),
    },
    {
      name: "case-only renames of directories and a file",
      foldsCase: true,
      caught: "verify_contestant_name_case",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.rename(`${slot}/src`, `${slot}/Src`))
          yield* Effect.promise(() => fs.rename(`${slot}/Src/lib`, `${slot}/Src/LIB`))
          yield* Effect.promise(() => fs.rename(`${slot}/Src/a.txt`, `${slot}/Src/A.txt`))
        }),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          // Git compares no stat data for a directory, so only the walk renames one back. The file
          // is rewritten under its exact name by the reset when the rename moved its ctime into a
          // later second than the index recorded, and renamed back by the walk otherwise.
          expect(synced.caseFixes).toBeGreaterThanOrEqual(2)
          expect(yield* names(slot)).toContain("src")
          expect(yield* names(slot)).not.toContain("Src")
          expect((yield* names(`${slot}/src`)).sort()).toEqual(["a.txt", "b.txt", "lib"])
        }),
    },
    {
      name: "a Unicode normalization-only rename",
      foldsCase: true,
      // NTFS keeps the two forms apart, so there the rename is an ordinary one.
      unsupported: process.platform === "win32",
      arrange: {
        developer: (canonical) =>
          Effect.gen(function* () {
            yield* write(`${canonical}/${composed}/menu.txt`, "coffee\n")
            yield* git(canonical, "add", "-A")
            yield* git(canonical, "commit", "-qm", "coffee")
          }),
      },
      caught: "verify_contestant_name_case",
      // APFS stores the decomposed name it is given and matches it to the composed one git wrote.
      leave: ({ slot }) => Effect.promise(() => fs.rename(`${slot}/${composed}`, `${slot}/${decomposed}`)),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.caseFixes).toBe(1)
          expect(yield* names(slot)).toContain(composed)
          expect(yield* names(slot)).not.toContain(decomposed)
        }),
    },
    {
      name: "a stale untracked .gitignore hiding a file",
      caught: "verify_contestant_worktree",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* write(`${slot}/src/.gitignore`, "gen.txt\n")
          yield* write(`${slot}/src/gen.txt`, "generated\n")
        }),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.cleanPasses).toBe(2)
          expect(yield* exists(`${slot}/src/gen.txt`)).toBe(false)
        }),
    },
    {
      name: "a leftover the frozen .gitignore no longer ignores",
      arrange: { developer: (canonical) => write(`${canonical}/.gitignore`, "") },
      caught: "verify_contestant_worktree",
      leave: ({ slot }) => write(`${slot}/debug.log`, "leftover\n"),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          // One pass: the clean already reads the frozen .gitignore.
          expect(synced.cleanPasses).toBe(1)
          expect(yield* exists(`${slot}/debug.log`)).toBe(false)
        }),
    },
    {
      name: "a populated gitlink directory",
      arrange: { gitlink: true },
      caught: "verify_contestant_gitlinks",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* write(`${slot}/vendor/lib/file.txt`, "checked out\n")
          yield* write(`${slot}/vendor/lib/deeper/file.txt`, "checked out\n")
        }),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.gitlinksEmptied).toBe(1)
          expect(yield* names(`${slot}/vendor/lib`)).toEqual([])
        }),
    },
    {
      name: "a FIFO in a tracked directory",
      // Git Bash's mkfifo leaves a plain file on Windows, which has no FIFOs on disk.
      unsupported: process.platform === "win32",
      caught: "verify_contestant_special_files",
      leave: ({ slot }) => Effect.promise(() => $`mkfifo ${`${slot}/src/pipe`}`.quiet()).pipe(Effect.asVoid),
      check: ({ slot }, synced) =>
        Effect.gen(function* () {
          expect(synced.specialFilesRemoved).toBe(1)
          expect(yield* exists(`${slot}/src/pipe`)).toBe(false)
        }),
    },
    {
      name: "a symlink in place of a tracked directory",
      unsupported: !FSUtil.canSymlink(),
      caught: "verify_contestant_worktree",
      leave: ({ slot }) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.rename(`${slot}/src`, `${slot}-outside`))
          yield* Effect.promise(() => fs.symlink(`${slot}-outside`, `${slot}/src`))
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect((yield* Effect.promise(() => fs.lstat(`${slot}/src`))).isDirectory()).toBe(true)
          expect(yield* read(`${slot}/src/b.txt`)).toBe("b\n")
          expect((yield* names(`${slot}-outside`)).sort()).toEqual(["a.txt", "b.txt", "lib"])
        }),
    },
  ]

  it.live("syncs an embedded repository's files into a worktree as plain files and verifies them", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange({
        sameStatus: false,
        developer: (canonical) =>
          Effect.gen(function* () {
            yield* write(`${canonical}/vendor/lib/lib.txt`, "library\n")
            yield* git(`${canonical}/vendor/lib`, "init", "-q")
            yield* git(`${canonical}/vendor/lib`, "add", "-A")
            yield* git(`${canonical}/vendor/lib`, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "lib")
          }),
      })
      expect(yield* read(`${fixture.slot}/vendor/lib/lib.txt`)).toBe("library\n")
      expect(yield* exists(`${fixture.slot}/vendor/lib/.git`)).toBe(false)
      expect(yield* status(fixture.slot)).toBe("?? vendor/lib/lib.txt")

      // A kept worktree whose contestant edited the files is brought back to the frozen base.
      yield* write(`${fixture.slot}/vendor/lib/lib.txt`, "edited\n")
      expect(yield* failure(verifyContestantState(fixture.state))).toBe("verify_contestant_worktree")
      yield* syncContestantState(fixture.state)
      yield* verifyContestantState(fixture.state)
      expect(yield* read(`${fixture.slot}/vendor/lib/lib.txt`)).toBe("library\n")
    }),
  )

  for (const scenario of scenarios) {
    const live = scenario.unsupported ? it.live.skip : it.live
    live(`syncs a kept worktree after ${scenario.name}`, () =>
      Effect.gen(function* () {
        const fixture = yield* arrange(scenario.arrange)
        if (scenario.foldsCase) {
          const folds = yield* Effect.promise(() =>
            $`git config --bool core.ignoreCase`.cwd(fixture.slot).quiet().nothrow().text(),
          )
          if (folds.trim() !== "true") return
        }
        yield* scenario.leave(fixture)
        expect(yield* failure(verifyContestantState(fixture.state))).toBe(scenario.caught)
        const synced = yield* syncContestantState(fixture.state)
        yield* verifyContestantState(fixture.state)
        expect(yield* status(fixture.slot)).toBe(fixture.expected)
        expect(synced.head).toBe(fixture.state.frozenHead)
        if (scenario.check) yield* scenario.check(fixture, synced)
      }),
    )
  }

  it.live("a second sync of a synced worktree changes nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange({ dirty: true })
      const before = yield* Effect.promise(() => fs.lstat(`${fixture.slot}/README.md`))
      const synced = yield* syncContestantState(fixture.state)
      expect(synced).toEqual({
        worktree: fixture.slot,
        branch: fixture.branch,
        head: fixture.state.frozenHead,
        indexRebuilt: false,
        cleanPasses: 1,
        caseFixes: 0,
        nestedGitRemoved: 0,
        gitlinksEmptied: 0,
        specialFilesRemoved: 0,
      })
      expect((yield* Effect.promise(() => fs.lstat(`${fixture.slot}/README.md`))).ino).toBe(before.ino)
      yield* verifyContestantState(fixture.state)
    }),
  )

  it.live("forceCheckout rewrites every tracked file", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange()
      const before = yield* Effect.promise(() => fs.lstat(`${fixture.slot}/README.md`))
      const synced = yield* syncContestantState({ ...fixture.state, forceCheckout: true })
      expect(synced.indexRebuilt).toBe(true)
      expect((yield* Effect.promise(() => fs.lstat(`${fixture.slot}/README.md`))).ino).not.toBe(before.ino)
      yield* verifyContestantState(fixture.state)
      expect(yield* status(fixture.slot)).toBe(fixture.expected)
    }),
  )

  it.live("syncs a worktree whose repository sets core.ignoreStat", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange()
      // Under it git flags every entry it writes assume-unchanged, and the host carries the checkout's config.
      yield* Effect.promise(() => $`git config core.ignoreStat true`.cwd(fixture.slot).quiet())
      yield* write(`${fixture.slot}/README.md`, "edited\n")
      yield* syncContestantState(fixture.state)
      yield* verifyContestantState(fixture.state)
      expect(yield* status(fixture.slot)).toBe(fixture.expected)
      const flags = yield* Effect.promise(() => $`git ls-files -v`.cwd(fixture.slot).quiet().text())
      expect(flags.split("\n").filter((line) => line && !line.startsWith("H "))).toEqual([])
    }),
  )

  it.live("verification names a skip-worktree flag even when the file is intact", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange()
      yield* git(fixture.slot, "update-index", "--skip-worktree", "src/b.txt")
      const error = yield* Effect.flip(verifyContestantState(fixture.state))
      expect(error.operation).toBe("verify_contestant_index_flags")
      expect(error.paths).toEqual(["src/b.txt"])
    }),
  )

  it.live("verification checks the host and the Arena directory, which sync leaves to other layers", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange()
      yield* write(`${fixture.slot}/.agent-duel/notes.md`, "left by a contestant\n")
      yield* syncContestantState(fixture.state)
      expect(yield* failure(verifyContestantState(fixture.state))).toBe("verify_contestant_private_dir")
      yield* Effect.promise(() => fs.rm(`${fixture.slot}/.agent-duel`, { recursive: true }))

      yield* git(fixture.slot, "worktree", "add", "-q", "--detach", `${fixture.slot}-extra`)
      expect(yield* failure(verifyContestantState(fixture.state))).toBe("verify_contestant_host_worktrees")
      yield* git(fixture.slot, "worktree", "remove", "--force", `${fixture.slot}-extra`)

      yield* git(fixture.slot, "update-ref", "refs/battles/chat/turn-1/base", fixture.state.frozenHead)
      expect(yield* failure(verifyContestantState(fixture.state))).toBe("verify_contestant_host_refs")
      yield* git(fixture.slot, "update-ref", "-d", "refs/battles/chat/turn-1/base")

      yield* verifyContestantState(fixture.state)
    }),
  )

  it.live("refuses a worktree whose git directory is not its own and leaves the canonical checkout alone", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange({
        dirty: true,
        // Arena keeps worktrees under the canonical checkout, so a worktree without its own `.git`
        // resolves to the developer's repository.
        parent: (canonical) =>
          Effect.gen(function* () {
            yield* write(`${canonical}/.git/info/exclude`, "/.agent-duel/\n")
            const parent = `${canonical}/.agent-duel/worktrees/chat`
            yield* Effect.promise(() => fs.mkdir(parent, { recursive: true }))
            return parent
          }),
      })
      const head = yield* git(fixture.canonical, "rev-parse", "HEAD")
      const canonicalIndex = yield* git(fixture.canonical, "write-tree")
      const link = `${fixture.slot}/.git`
      const original = yield* read(link)
      yield* write(`${fixture.slot}/src/a.txt`, "agent\n")
      const expectRefused = Effect.gen(function* () {
        expect(yield* failure(syncContestantState(fixture.state))).toBe("verify_contestant_location")
        expect(yield* failure(verifyContestantState(fixture.state))).toBe("verify_contestant_location")
        expect(yield* git(fixture.canonical, "rev-parse", "HEAD")).toBe(head)
        expect(yield* git(fixture.canonical, "write-tree")).toBe(canonicalIndex)
        expect(yield* status(fixture.canonical)).toBe(fixture.expected)
        expect(yield* read(`${fixture.slot}/src/a.txt`)).toBe("agent\n")
      })

      yield* Effect.promise(() => fs.rm(link))
      yield* expectRefused
      yield* write(link, `gitdir: ${fixture.canonical}/.git\n`)
      yield* expectRefused
      const other = `${fixture.canonical}/.agent-duel/worktrees/other`
      yield* git(fixture.canonical, "worktree", "add", "-q", "--detach", other)
      const otherGitDir = yield* git(other, "rev-parse", "--absolute-git-dir")
      yield* write(link, `gitdir: ${otherGitDir}\n`)
      yield* expectRefused
      yield* git(fixture.canonical, "worktree", "remove", "--force", other)

      yield* write(link, original)
      yield* syncContestantState(fixture.state)
      yield* verifyContestantState(fixture.state)
      expect(yield* status(fixture.slot)).toBe(fixture.expected)
    }),
  )

  it.live("fails before writing anything when a frozen object is missing", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange()
      yield* write(`${fixture.slot}/src/a.txt`, "agent\n")
      const missing = { ...fixture.state, workingTree: "0123456789abcdef0123456789abcdef01234567" }
      expect(yield* failure(syncContestantState(missing))).toBe("verify_contestant_objects")
      expect(yield* read(`${fixture.slot}/src/a.txt`)).toBe("agent\n")
    }),
  )

  /**
   * A kept worktree is synced from the base its last turn froze to the next turn's, after the
   * contestant left it dirty and the canonical checkout moved on. Each case syncs twice: a worktree
   * that already holds the new base must sync to it again.
   */
  type Transition = {
    readonly name: string
    readonly arrange?: Arrange
    /** What the contestant leaves besides the common leftovers. */
    readonly leave?: (fixture: Fixture) => Effect.Effect<void>
    /** The canonical checkout's move to the next turn's base. */
    readonly next: (canonical: string) => Effect.Effect<void>
    readonly check?: (fixture: Fixture) => Effect.Effect<void>
  }

  const commitAll = (canonical: string, message: string) =>
    Effect.gen(function* () {
      yield* git(canonical, "add", "-A")
      yield* git(canonical, "commit", "-qm", message)
    })

  const transitions: Transition[] = [
    {
      name: "a winner's commit",
      next: (canonical) =>
        Effect.gen(function* () {
          yield* write(`${canonical}/src/a.txt`, "winner\n")
          yield* write(`${canonical}/src/winner.txt`, "winner\n")
          yield* Effect.promise(() => fs.rm(`${canonical}/docs/guide.md`))
          yield* commitAll(canonical, "winner")
        }),
    },
    {
      name: "one dirty base to another",
      arrange: { dirty: true },
      next: (canonical) =>
        Effect.gen(function* () {
          yield* git(canonical, "checkout", "--", "docs/guide.md")
          yield* Effect.promise(() => fs.rm(`${canonical}/src/new`, { recursive: true }))
          yield* write(`${canonical}/src/b.txt`, "b staged\n")
          yield* git(canonical, "add", "src/b.txt")
          yield* write(`${canonical}/src/lib/c.txt`, "c unstaged\n")
          yield* write(`${canonical}/other/untracked.txt`, "other\n")
        }),
    },
    {
      name: "a switch to another branch",
      next: (canonical) =>
        Effect.gen(function* () {
          yield* git(canonical, "switch", "-q", "-c", "feature")
          yield* write(`${canonical}/src/a.txt`, "feature\n")
          yield* commitAll(canonical, "feature")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "symbolic-ref", "HEAD")).toBe("refs/heads/feature")
        }),
    },
    {
      name: "a detached HEAD",
      next: (canonical) =>
        Effect.gen(function* () {
          yield* git(canonical, "switch", "-q", "--detach")
          yield* write(`${canonical}/src/a.txt`, "detached\n")
          yield* commitAll(canonical, "detached")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* git(slot, "rev-parse", "--symbolic-full-name", "HEAD")).toBe("HEAD")
        }),
    },
    {
      name: "a tracked file becoming ignored",
      next: (canonical) =>
        Effect.gen(function* () {
          yield* git(canonical, "rm", "-q", "--cached", "src/b.txt")
          yield* write(`${canonical}/.gitignore`, "*.log\nsrc/b.txt\n")
          yield* commitAll(canonical, "ignore b")
        }),
    },
    {
      name: "an uncommitted .gitignore that un-ignores a file the worktree holds",
      leave: ({ slot }) => write(`${slot}/debug.log`, "stale ignored copy\n"),
      next: (canonical) =>
        Effect.gen(function* () {
          yield* write(`${canonical}/.gitignore`, "")
          yield* write(`${canonical}/debug.log`, "canonical\n")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* read(`${slot}/debug.log`)).toBe("canonical\n")
        }),
    },
    {
      name: "an uncommitted ignore rule over content the worktree holds",
      leave: ({ slot }) => write(`${slot}/.cache/data`, "copied\n"),
      next: (canonical) =>
        Effect.gen(function* () {
          yield* write(`${canonical}/.gitignore`, "*.log\n.cache/\n")
          yield* write(`${canonical}/.cache/data`, "copied\n")
        }),
      // HEAD's rules do not ignore it, the frozen ones do: it stays for the copy layer to judge.
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* read(`${slot}/.cache/data`)).toBe("copied\n")
        }),
    },
    {
      name: "a directory replaced by a file",
      leave: ({ slot }) => write(`${slot}/src/lib/build.log`, "ignored\n"),
      next: (canonical) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.rm(`${canonical}/src/lib`, { recursive: true }))
          yield* write(`${canonical}/src/lib`, "now a file\n")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          expect(yield* read(`${slot}/src/lib`)).toBe("now a file\n")
        }),
    },
    {
      name: "a committed case-only rename",
      next: (canonical) =>
        Effect.gen(function* () {
          yield* git(canonical, "mv", "src/a.txt", "src/A.txt")
          yield* git(canonical, "commit", "-qm", "rename")
        }),
      check: ({ slot }) =>
        Effect.gen(function* () {
          const listed = yield* names(`${slot}/src`)
          expect(listed).toContain("A.txt")
          expect(listed).not.toContain("a.txt")
        }),
    },
  ]

  for (const transition of transitions) {
    it.live(`syncs a kept worktree to the next turn's base after ${transition.name}`, () =>
      Effect.gen(function* () {
        const fixture = yield* arrange(transition.arrange)
        yield* leftovers(fixture)
        if (transition.leave) yield* transition.leave(fixture)
        yield* transition.next(fixture.canonical)
        const base = yield* snapshotBase({ canonical: fixture.canonical })
        // The next turn's host is a new copy of the canonical git directory; borrowing the canonical
        // objects stands in for it.
        yield* write(`${fixture.host}/objects/info/alternates`, `${fixture.canonical}/.git/objects\n`)
        const state = {
          worktree: fixture.slot,
          frozenHead: base.frozenHead,
          indexTree: base.indexTree,
          workingTree: base.baseTree,
          ...(base.branch ? { branch: base.branch } : {}),
        } satisfies VerifyContestantStateInput
        const expected = yield* status(fixture.canonical)
        for (const _ of [1, 2]) {
          yield* syncContestantState(state)
          yield* verifyContestantState(state)
          expect(yield* status(fixture.slot)).toBe(expected)
        }
        if (transition.check) yield* transition.check(fixture)
      }),
    )
  }

  // Git reads GIT_CONFIG_COUNT/KEY/VALUE as command-line config, above every config file.
  const withGitConfig = (config: Record<string, string>) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const values: Record<string, string> = { GIT_CONFIG_COUNT: String(Object.keys(config).length) }
        Object.entries(config).forEach(([key, value], index) => {
          values[`GIT_CONFIG_KEY_${index}`] = key
          values[`GIT_CONFIG_VALUE_${index}`] = value
        })
        const saved = Object.keys(values).map((name) => [name, process.env[name]] as const)
        Object.assign(process.env, values)
        return saved
      }),
      (saved) =>
        Effect.sync(() => {
          for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
          }
        }),
    )

  it.live("sync, verification and patches ignore the developer's diff config", () =>
    Effect.gen(function* () {
      const fixture = yield* arrange({ dirty: true })
      yield* leftovers(fixture)
      const delta = {
        canonical: fixture.canonical,
        baseCommit: fixture.state.frozenHead,
        resultCommit: fixture.state.workingTree,
      }
      const plain = yield* resultPatch(delta)
      const patch = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* withGitConfig({
            "diff.noprefix": "true",
            "diff.mnemonicPrefix": "true",
            "diff.relative": "true",
            "diff.submodule": "log",
            "diff.external": "false",
            "color.ui": "always",
          })
          // The config reaches git: porcelain `git diff` now prints no prefixes.
          const porcelain = yield* (yield* Git.Service).run(
            ["diff", "--no-ext-diff", fixture.state.frozenHead, fixture.state.workingTree],
            { cwd: fixture.canonical },
          )
          expect(porcelain.text()).not.toContain("diff --git a/")
          yield* syncContestantState(fixture.state)
          yield* verifyContestantState(fixture.state)
          return yield* resultPatch(delta)
        }),
      )
      expect(yield* status(fixture.slot)).toBe(fixture.expected)
      expect(patch).toBe(plain)
      expect(patch.startsWith("diff --git a/")).toBe(true)
      // The worktree holds the result, so the patch applies to it in reverse.
      const check = yield* Effect.promise(() =>
        $`git apply --check -R < ${new Response(patch)}`.cwd(fixture.slot).quiet().nothrow(),
      )
      expect(check.stderr.toString()).toBe("")
      expect(check.exitCode).toBe(0)
    }),
  )
})

/**
 * A winner that takes ignore rules away makes Git list the developer's ignored files as new, right
 * after the apply. They are not part of the result, so they must not make the vote fail.
 */
describe("ArenaGit apply of a winner that stops ignoring files", () => {
  const safetyRef = "refs/battles/unignore/public-safety"
  const sh = (cwd: string, command: string) =>
    Effect.promise(() => $`sh -c ${command}`.cwd(cwd).quiet().text()).pipe(Effect.map((text) => text.trim()))

  /**
   * `web` has its own .gitignore and the root one ignores `out` and logs. Both checkouts hold the
   * ignored files, as a contestant's copy does. `during` runs in the developer's after the start.
   */
  const battle = (winner: string, during = "true", setup = "true") =>
    Effect.gen(function* () {
      const root = (yield* scopedTmpdir({ git: true })).path
      const candidate = (yield* scopedTmpdir()).path
      // A global excludes file commonly lists .DS_Store.
      yield* Effect.promise(() => $`git config core.excludesFile /dev/null`.cwd(root).quiet())
      yield* sh(
        root,
        `mkdir web && echo a > web/a.ts && printf 'dist/\n.env.local\n' > web/.gitignore && printf 'out/\n*.log\n' > .gitignore && echo base > shared.txt && git add -A && git commit -q -m base`,
      )
      yield* sh(root, setup)
      const frozenHead = yield* sh(root, "git rev-parse HEAD")
      yield* sh(root, `git worktree add -q --detach '${candidate}' ${frozenHead}`)
      yield* Effect.addFinalizer(() => sh(root, `git worktree remove --force '${candidate}'`).pipe(Effect.ignore))
      for (const checkout of [root, candidate])
        yield* sh(
          checkout,
          "mkdir -p web/dist out && echo KEY=mine > web/.env.local && echo built > web/dist/app.js && echo built > out/a.js",
        )
      yield* sh(candidate, winner)
      const result = yield* finalize({
        worktree: candidate,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/unignore/a",
      })
      yield* sh(root, during)
      const promote = promoteWinnerState({
        canonical: root,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef,
        ...(result.agentCommit ? { checkoutAction: { action: "agent" as const, agent: result.agentCommit } } : {}),
      })
      return { root, promote }
    })
  const files = (root: string) =>
    sh(root, "find . -path ./.git -prune -o -type f -print").pipe(Effect.map((text) => text.split("\n").sort()))

  const web = ["./web/.env.local", "./web/dist/app.js"]
  for (const scenario of [
    {
      name: "renames a folder with its own .gitignore",
      winner: "mkdir frontend && mv web/a.ts web/.gitignore frontend/ && rm -rf web",
      expected: ["./.gitignore", "./frontend/.gitignore", "./frontend/a.ts", "./out/a.js", "./shared.txt", ...web],
    },
    {
      name: "deletes a folder with its own .gitignore",
      winner: "rm -rf web",
      expected: ["./.gitignore", "./out/a.js", "./shared.txt", ...web],
    },
    {
      name: "commits the deletion of a folder with its own .gitignore",
      winner: "rm -rf web && git add -A && git commit -q -m winner",
      expected: ["./.gitignore", "./out/a.js", "./shared.txt", ...web],
    },
    {
      name: "deletes every file Git knows",
      winner: "rm -rf web out shared.txt .gitignore",
      expected: ["./out/a.js", ...web],
    },
    {
      name: "deletes a folder whose ignored files cannot all be read",
      winner: "rm -rf web",
      during: "echo secret > web/dist/secret && chmod 000 web/dist/secret",
      expected: ["./.gitignore", "./out/a.js", "./shared.txt", "./web/dist/secret", ...web],
    },
    {
      name: "stops ignoring files, and new ones appear during the battle",
      winner: "echo 'node_modules/' > .gitignore",
      during: "echo log > server.log && echo finder > out/.DS_Store",
      expected: ["./.gitignore", "./out/.DS_Store", "./out/a.js", "./server.log", "./shared.txt"].concat(
        ["./web/.gitignore", "./web/a.ts"],
        web,
      ),
    },
  ])
    it.live(`applies a winner that ${scenario.name}`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle(scenario.winner, scenario.during)
        expect((yield* promote).conflicts).toEqual([])
        expect(yield* files(root)).toEqual([...scenario.expected].sort())
        expect(yield* sh(root, "cat web/.env.local web/dist/app.js")).toBe("KEY=mine\nbuilt")
      }),
    )

  for (const [where, folder, repository] of [
    ["", "lib", "."],
    [" in a folder that is a repository", "nested/lib", "nested"],
  ] as const)
    it.live(`applies a winner that removes a submodule${where}, and leaves its folder as a Git checkout does`, () =>
      Effect.gen(function* () {
        const library = (yield* scopedTmpdir({ git: true })).path
        yield* sh(library, "echo lib > lib.txt && git add -A && git commit -q -m lib")
        const { root, promote } = yield* battle(
          `git rm -r -q --cached ${folder} && rm -rf ${folder} .gitmodules`,
          "true",
          `git -c protocol.file.allow=always submodule --quiet add '${library}' ${folder} && git commit -q -m submodule && git init -q ${repository}`,
        )
        expect((yield* promote).conflicts).toEqual([])
        expect(yield* sh(root, `cat ${folder}/lib.txt && ls .gitmodules 2>/dev/null || true`)).toBe("lib")
      }),
    )

  it.live("applies a winner that removes a submodule never checked out, with a file of the developer's in it", () =>
    Effect.gen(function* () {
      const library = (yield* scopedTmpdir({ git: true })).path
      yield* sh(library, "echo lib > lib.txt && git add -A && git commit -q -m lib")
      const { root, promote } = yield* battle(
        "git rm -q --cached lib && rm -rf lib .gitmodules",
        "git submodule --quiet deinit -f lib && echo mine > lib/notes.txt",
        `git -c protocol.file.allow=always submodule --quiet add '${library}' lib && git commit -q -m submodule`,
      )
      expect((yield* promote).conflicts).toEqual([])
      expect(yield* sh(root, "cat lib/notes.txt")).toBe("mine")
    }),
  )

  it.live("applies a winner that turns a submodule into files, and leaves the ones it dropped", () =>
    Effect.gen(function* () {
      const library = (yield* scopedTmpdir({ git: true })).path
      yield* sh(library, "echo kept > kept.txt && echo dropped > dropped.txt && git add -A && git commit -q -m lib")
      const { root, promote } = yield* battle(
        "git rm -q --cached lib && rm -rf lib .gitmodules && mkdir lib && echo changed > lib/kept.txt",
        "true",
        `git -c protocol.file.allow=always submodule --quiet add '${library}' lib && git commit -q -m submodule`,
      )
      expect((yield* promote).conflicts).toEqual([])
      expect(yield* sh(root, "cat lib/kept.txt lib/dropped.txt")).toBe("changed\ndropped")
    }),
  )

  for (const [name, winner, looks] of [
    ["only adds and edits files", "echo new > new.txt && echo winner > shared.txt", 0],
    ["removes a file", "rm shared.txt", 1],
    ["renames a file", "mv shared.txt moved.txt", 1],
  ] as const)
    it.live(`looks for files left behind ${looks ? "once" : "never"} after a winner that ${name}`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle(winner)
        const { git, calls } = yield* recordingGit
        expect((yield* promote.pipe(Effect.provideService(Git.Service, git))).conflicts).toEqual([])
        const check = calls.slice(calls.findIndex((args) => args[0] === "checkout-index" || args[0] === "update-index"))
        expect(check.filter((args) => args[0] === "write-tree")).toHaveLength(1)
        expect(check.filter(looksForNewFiles)).toHaveLength(looks)
        // Both trees are known, so the index is laid over the result alone.
        expect(check.filter((args) => args[0] === "read-tree")).toHaveLength(1)
        expect(yield* sh(root, "ls new.txt shared.txt 2>/dev/null || true")).toBe(looks ? "" : "new.txt\nshared.txt")
      }),
    )

  /** Real Git, with `damage` run in the checkout right after the winner's files are written. */
  const damaging = (root: string, damage: string) =>
    Effect.gen(function* () {
      const real = yield* Git.Service
      const git: Git.Interface = {
        ...real,
        run: (args, opts) =>
          real.run(args, opts).pipe(Effect.tap(() => (args[0] === "checkout-index" ? sh(root, damage) : Effect.void))),
      }
      return git
    })

  for (const [name, write] of [
    ["a dev server writes to a folder that was ignored", "echo built > web/dist/later.js"],
    ["a sync tool copies an ignored file", "cp web/.env.local 'web/.env 2.local'"],
    ["another tool adds a worktree inside the project", "git worktree add -q --detach .wt/one"],
    ["a new file appears", "echo log > other.txt"],
  ] as const)
    it.live(`applies a winner while ${name}`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle("rm -rf web && echo new > new.txt")
        const git = yield* damaging(root, write)
        expect((yield* promote.pipe(Effect.provideService(Git.Service, git))).conflicts).toEqual([])
        expect(yield* sh(root, "cat new.txt web/.env.local")).toBe("new\nKEY=mine")
      }),
    )

  for (const [name, damage] of [
    ["is missing", "rm new.txt"],
    ["has other content", "echo other > new.txt"],
    ["lost its executable bit", "chmod 644 run.sh"],
    ["was to be removed and is still there", "echo a > web/a.ts"],
  ] as const)
    it.live(`still refuses an apply where a file ${name}`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle(
          "rm -rf web && echo new > new.txt && echo 'echo hi' > run.sh && chmod 755 run.sh",
        )
        const git = yield* damaging(root, damage)
        const refused = yield* promote.pipe(Effect.provideService(Git.Service, git), Effect.flip)
        expect((refused as OperationError).operation).toBe("verify_winner_promotion")
      }),
    )

  it.live("still refuses an apply with a file in the place of a removed submodule Git is told to ignore", () =>
    Effect.gen(function* () {
      const library = (yield* scopedTmpdir({ git: true })).path
      const { root, promote } = yield* battle(
        "git rm -q --cached lib && rm -rf lib && echo new > new.txt && git add new.txt && git commit -q -m winner",
        "true",
        `git -c protocol.file.allow=always submodule --quiet add '${library}' lib && git config -f .gitmodules submodule.lib.ignore all && git add -A && git commit -q -m submodule`,
      )
      const git = yield* damaging(root, "rm -rf lib && echo other > lib")
      const refused = yield* promote.pipe(Effect.provideService(Git.Service, git), Effect.flip)
      expect((refused as OperationError).operation).toBe("verify_winner_promotion")
    }),
  )

  for (const [file, winner, folder] of [
    [".gitignore", "echo '*.log' > .gitignore", "out"],
    ["web/.gitignore", "echo .env.local > web/.gitignore", "web/dist"],
  ] as const)
    it.live(`still refuses an apply that shows Git a damaged worktree ${file} ignored before`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle(
          winner,
          `git worktree add -q --detach ${folder}/copy && : > .git/worktrees/copy/commondir`,
        )
        const refused = yield* promote.pipe(Effect.flip)
        yield* sh(root, "rm -rf .git/worktrees/copy")
        expect((refused as OperationError).operation).toBe("list_extra_files")
      }),
    )

  it.live("still refuses an apply that left a removed file whose name isn't UTF-8", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle(
        "rm name-X.txt && echo new > new.txt",
        "true",
        "echo x > name-X.txt && git add -A && git commit -q -m name",
      )
      // macOS can't hold such a name, so Git's output reads as it does on Linux once decoded.
      const real = yield* Git.Service
      const git: Git.Interface = {
        ...real,
        run: (args, opts) =>
          real
            .run(args, opts)
            .pipe(
              Effect.map((result) => ({ ...result, text: () => result.text().replaceAll("name-X", "name-\uFFFD") })),
            ),
      }
      const refused = yield* promote.pipe(Effect.provideService(Git.Service, git), Effect.flip)
      expect((refused as OperationError).operation).toBe("verify_winner_promotion")
    }),
  )

  for (const [kind, write] of [
    ["file", 'echo new > "$tree"'],
    ["folder", 'mkdir "$tree" && echo new > "$tree/new.txt"'],
  ] as const)
    it.live(`applies a winner that adds a ${kind} named like the tree the apply starts from`, () =>
      Effect.gen(function* () {
        // Git can't tell such a name from the tree unless it is told where the paths begin.
        const { root, promote } = yield* battle(`tree=$(git rev-parse 'HEAD^{tree}') && ${write}`)
        const tree = yield* sh(root, "git rev-parse 'HEAD^{tree}'")
        expect((yield* promote).conflicts).toEqual([])
        expect(yield* sh(root, `cat ${tree} 2>/dev/null || cat ${tree}/new.txt`)).toBe("new")
      }),
    )

  it.live("applies a winner that removes one of two files whose names read the same", () =>
    Effect.gen(function* () {
      // The rule that hid name-Z goes with the winner, so Git lists it as new.
      const { root, promote } = yield* battle(
        "rm name-\uFFFD.txt .gitignore",
        "echo z > name-Z.txt",
        "echo x > name-\uFFFD.txt && echo y > name-Y.txt && echo name-Z.txt > .gitignore && git add -A && git commit -q -m names",
      )
      // name-Y and name-Z stand for names that aren't UTF-8, as above.
      const real = yield* Git.Service
      const text = (result: Git.Result) => result.text().replace(/name-[YZ]/g, "name-\uFFFD")
      const git: Git.Interface = {
        ...real,
        run: (args, opts) =>
          real.run(args, opts).pipe(Effect.map((result) => ({ ...result, text: () => text(result) }))),
      }
      yield* promote.pipe(Effect.provideService(Git.Service, git))
      expect(yield* sh(root, "ls name-*")).toBe("name-Y.txt\nname-Z.txt")
    }),
  )

  it.live("never applies a winner while a file it deleted is still there, under a path too long to remove", () =>
    Effect.gen(function* () {
      // Git reaches the file from the checkout's root. On macOS its full path is over the system's limit.
      const deep = Array.from({ length: 4 }, () => "d".repeat(240)).join("/")
      const { root, promote } = yield* battle(
        `rm -rf ${"d".repeat(240)} && echo new > new.txt`,
        "true",
        `mkdir -p ${deep} && echo deep > ${deep}/a.txt && git add -A && git commit -q -m deep`,
      )
      yield* Effect.addFinalizer(() => sh(root, `rm -rf ${"d".repeat(240)}`).pipe(Effect.ignore))
      const applied = (yield* Effect.exit(promote))._tag === "Success"
      expect(applied).toBe((yield* sh(root, `ls ${deep}/a.txt 2>/dev/null || true`)) === "")
    }),
  )

  // `nested` is tracked and also a repository of its own, which Git lists by its directory alone.
  const nested =
    "mkdir nested && echo n > nested/n.txt && git add nested && git commit -q -m nested && git init -q nested"
  for (const [where, during, damage] of [
    ["in a folder that is a repository", "true", "echo n > nested/n.txt"],
    ["in a folder the disk spells another way", "mv web Web", "echo a > web/a.ts"],
    ["in such a repository the disk spells another way", "mv nested Nested", "echo n > nested/n.txt"],
  ] as const)
    it.live(`still refuses an apply that left a removed file ${where}`, () =>
      Effect.gen(function* () {
        const { root, promote } = yield* battle("rm -rf web nested && echo new > new.txt", during, nested)
        const ignoresCase = yield* sh(root, "git config --bool core.ignoreCase || true")
        if (during !== "true" && ignoresCase !== "true") return
        const git = yield* damaging(root, damage)
        const refused = yield* promote.pipe(Effect.provideService(Git.Service, git), Effect.flip)
        expect((refused as OperationError).operation).toBe("verify_winner_promotion")
      }),
    )
})

/**
 * Where the disk ignores capitals so does Git: it sees no rename from `Card.tsx` to `card.tsx`, though the
 * disk has the new name. And Git tracks no folders, so one the winner emptied stays unless it is removed.
 * Both are done when the vote is finished, since a restore before that looks for the old names.
 */
describe("ArenaGit capitals and emptied folders of an applied winner", () => {
  const safetyRef = "refs/battles/names/public-safety"
  const sh = (cwd: string, command: string) =>
    Effect.promise(() => $`sh -c ${command}`.cwd(cwd).quiet().text()).pipe(Effect.map((text) => text.trim()))
  /** Every file and folder as the disk spells it. */
  const listing = (root: string) =>
    sh(root, "find . -path ./.git -prune -o -print").pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter((line) => line !== ".")
          .map((line) => line.slice(2))
          .sort(),
      ),
    )

  /** `during` runs in the developer's checkout once the sides have started, `setup` before that. */
  const battle = (winner: string, during = "true", setup = "true") =>
    Effect.gen(function* () {
      const root = (yield* scopedTmpdir({ git: true })).path
      const candidate = (yield* scopedTmpdir()).path
      // Not through `sh`. On Windows Git then gets `nul`, which it refuses as an exclude file.
      yield* Effect.promise(() => $`git config core.excludesFile /dev/null`.cwd(root).quiet())
      yield* sh(
        root,
        "mkdir -p src/old/deep lib && printf '1\\n2\\n3\\n4\\n5\\n' > src/Card.tsx && echo ./Card > src/app.ts && echo o > src/old/deep/o.ts && echo l > lib/l.ts && echo '*.log' > .gitignore && git add -A && git commit -q -m base",
      )
      yield* sh(root, setup)
      const frozenHead = yield* sh(root, "git rev-parse HEAD")
      const expectedBranch = yield* sh(root, "git branch --show-current")
      yield* sh(root, `git worktree add -q --detach '${candidate}' ${frozenHead}`)
      yield* Effect.addFinalizer(() => sh(root, `git worktree remove --force '${candidate}'`).pipe(Effect.ignore))
      yield* sh(candidate, winner)
      const result = yield* finalize({ worktree: candidate, baseSHA: frozenHead, permanentRef: "refs/battles/names/a" })
      yield* sh(root, during)
      const promote = (
        publicChoice?: { action: "yours" | "agent"; paths: string[] },
        branch: "yours" | "agent" = "agent",
        targetBranch?: string,
      ) =>
        promoteWinnerState({
          canonical: root,
          expectedBranch,
          frozenHead,
          baseWorkingTree: frozenHead,
          baseIndexTree: frozenHead,
          resultCommit: result.finalCommit,
          finalIndexTree: result.finalIndexTree,
          safetyRef,
          retainSafetyRef: true,
          ...(publicChoice ? { publicChoice } : {}),
          ...(targetBranch ? { targetBranch } : {}),
          ...(result.agentCommit ? { checkoutAction: { action: branch, agent: result.agentCommit } } : {}),
        })
      const finish = finishWinnerPromotion({ canonical: root, safetyRef, chatFolders: Effect.succeed([root]) })
      const restore = recoverFailedPromotion({ canonical: root, safetyRef, expectedBranch })
      const ignoresCase = (yield* sh(root, "git config --bool core.ignoreCase || true")) === "true"
      return { root, candidate, result, promote, finish, restore, ignoresCase }
    })

  const old = ["src/old", "src/old/deep", "src/old/deep/o.ts"]
  const base = [".gitignore", "lib", "lib/l.ts", "src", "src/Card.tsx", "src/app.ts", ...old]
  const without = (...gone: string[]) => base.filter((path) => !gone.includes(path))
  for (const scenario of [
    {
      name: "renames a file by its capitals",
      winner: "mv src/Card.tsx src/card.tsx && echo ./card > src/app.ts",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
    },
    {
      name: "renames a file by its capitals and leaves another one unreadable",
      winner: "mv src/Card.tsx src/card.tsx && echo ./card > src/app.ts && chmod 000 lib/l.ts",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
    },
    {
      name: "commits its work and renames a file by its capitals",
      winner: "mv src/Card.tsx src/card.tsx && echo ./card > src/app.ts && git add -A && git commit -q -m winner",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
    },
    {
      name: "commits renames by capitals with git mv",
      winner:
        "mkdir Ui && echo n > Ui/n.ts && git add -A && mkdir -p ui Lib && git mv Ui/n.ts ui/n.ts && git mv src/Card.tsx src/card.tsx && git mv lib/l.ts Lib/l.ts && git commit -q -m winner",
      expected: [...without("src/Card.tsx", "lib", "lib/l.ts"), "Lib", "Lib/l.ts", "src/card.tsx", "ui", "ui/n.ts"],
    },
    {
      name: "commits a rename by capitals that its own disk doesn't have",
      winner: "git mv src/Card.tsx src/card.tsx && git commit -q -m winner && mv src/card.tsx src/Card.tsx",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
      onlyIgnoringCase: true,
    },
    {
      name: "renames a folder and a file in it by their capitals",
      winner: "mv lib Lib && mv Lib/l.ts Lib/L.ts && echo n > Lib/n.ts",
      expected: [...without("lib", "lib/l.ts"), "Lib", "Lib/L.ts", "Lib/n.ts"],
    },
    {
      name: "renames a folder where every file is new",
      winner: "rm lib/l.ts && mv lib Lib && echo n > Lib/n.ts",
      during: "echo k > lib/k.log",
      expected: [...without("lib", "lib/l.ts"), "Lib", "Lib/k.log", "Lib/n.ts"],
      onlyIgnoringCase: true,
    },
    {
      name: "renames a file by its capitals that it added itself",
      winner: "echo n > src/New.ts && git add -A && mv src/New.ts src/new.ts",
      expected: [...base, "src/new.ts"],
    },
    {
      name: "makes a rename the developer made too",
      winner: "mv src/Card.tsx src/card.tsx",
      during: "mv src/Card.tsx src/card.tsx",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
    },
    {
      name: "adds a file to a folder the developer renamed by its capitals",
      winner: "echo n > lib/n.ts",
      during: "mv lib Lib",
      expected: [...without("lib", "lib/l.ts"), "Lib", "Lib/l.ts", "Lib/n.ts"],
      onlyIgnoringCase: true,
      onlyDisk: true,
    },
    {
      name: "adds folders the developer added too, in other capitals",
      winner: "mkdir utils logs && echo n > utils/n.ts && echo n > logs/n.ts",
      during: "mkdir Utils Logs && echo mine > Utils/a.ts && echo k > Logs/k.log",
      expected: [...base, "Logs", "Logs/k.log", "Logs/n.ts", "Utils", "Utils/a.ts", "Utils/n.ts"],
      onlyIgnoringCase: true,
      onlyDisk: true,
    },
    {
      name: "renames a file the developer renamed too, to other capitals",
      winner: "mv src/Card.tsx src/card.tsx",
      during: "git mv src/Card.tsx src/CARD.tsx",
      expected: [...without("src/Card.tsx"), "src/CARD.tsx"],
      onlyIgnoringCase: true,
    },
    {
      name: "renames a file by its capitals that the developer made a folder",
      winner: "mv src/Card.tsx src/card.tsx",
      during: "rm src/Card.tsx && mkdir src/Card.tsx && echo i > src/Card.tsx/i.ts",
      expected: [...base, "src/Card.tsx/i.ts"],
      onlyIgnoringCase: true,
      onlyDisk: true,
      status: " D src/Card.tsx\n?? src/Card.tsx/i.ts",
    },
    {
      name: "renames a file and a folder by their capitals that became the other kind while the vote waited",
      winner: "mv src/Card.tsx src/card.tsx && mv lib Lib",
      parked:
        "rm -r src/Card.tsx lib && mkdir src/Card.tsx && echo i > src/Card.tsx/i.ts && echo f > lib && git add -A",
      expected: [...without("lib/l.ts"), "src/Card.tsx/i.ts"],
      onlyIgnoringCase: true,
      onlyDisk: true,
    },
    {
      name: "renames a file by its capitals that the developer moved and put another in its place",
      setup:
        "seq 200 > src/Card.tsx && seq 300 500 > src/b.ts && git add -A && git commit -q -m long && git config diff.renameLimit 1",
      winner: "mv src/Card.tsx src/card.tsx",
      during:
        "mkdir ui && (cat src/Card.tsx; echo x) > ui/Card.tsx && (cat src/b.ts; echo x) > ui/b.ts && rm src/b.ts && seq 600 900 > src/Card.tsx && git add -A && git commit -q -m mine",
      expected: [...base, "ui", "ui/Card.tsx", "ui/b.ts"],
      onlyIgnoringCase: true,
      status: "",
    },
    {
      name: "renames a file by its capitals that the developer deleted and later wrote anew",
      setup: "seq 200 > src/Card.tsx && git commit -q -a -m long",
      winner: "mv src/Card.tsx src/card.tsx",
      during:
        "git rm -q src/Card.tsx && git commit -q -m gone && seq 600 900 > src/Card.tsx && git add -A && git commit -q -m other",
      expected: base,
      onlyIgnoringCase: true,
      status: "",
    },
    {
      name: "renames a file by its capitals that the developer replaced with a link",
      winner: "mv src/Card.tsx src/card.tsx",
      during: "rm src/Card.tsx && ln -s app.ts src/Card.tsx",
      expected: base,
      onlyIgnoringCase: true,
      status: " T src/Card.tsx",
    },
    {
      name: "renames a folder by its capitals that the developer moved a file out of",
      setup: "seq 200 > lib/m.ts && git add -A && git commit -q -m m",
      winner: "mv lib Lib",
      during: "git mv lib/m.ts src/m.ts",
      expected: [...without("lib", "lib/l.ts"), "Lib", "Lib/l.ts", "src/m.ts"],
      onlyIgnoringCase: true,
      status: "R  lib/l.ts -> Lib/l.ts\nR  lib/m.ts -> src/m.ts",
    },
    {
      name: "renames two folders by their capitals where the developer left only files of their own",
      setup: "mkdir ui && echo u > ui/u.ts && git add -A && git commit -q -m ui",
      winner: "mv lib Lib && mv ui Ui",
      during: "git mv lib library && mkdir lib && echo own > lib/own.ts && rm ui/u.ts && echo mine > ui/mine.ts",
      expected: [...without("lib/l.ts"), "lib/own.ts", "library", "library/l.ts", "ui", "ui/mine.ts"],
      onlyIgnoringCase: true,
      status: "R  lib/l.ts -> library/l.ts\n D ui/u.ts\n?? lib/own.ts\n?? ui/mine.ts",
    },
    {
      name: "renames a file by its capitals that Git tracks and ignores",
      winner: "echo '*.tsx' >> $(git rev-parse --git-common-dir)/info/exclude && mv src/Card.tsx src/card.tsx",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
      onlyIgnoringCase: true,
    },
    {
      name: "renames two files by their capitals, one of which the developer deleted",
      winner: "mv src/Card.tsx src/card.tsx && mv lib/l.ts lib/L.ts",
      during: "rm src/Card.tsx",
      expected: [...without("src/Card.tsx", "lib/l.ts"), "lib/L.ts"],
      onlyIgnoringCase: true,
      status: "R  lib/l.ts -> lib/L.ts\n D src/Card.tsx",
    },
    {
      name: "renames a file by its capitals that the developer's index doesn't have",
      winner: "mv src/Card.tsx src/card.tsx",
      during: "git rm -q --cached src/Card.tsx",
      expected: [...without("src/Card.tsx"), "src/card.tsx"],
      onlyIgnoringCase: true,
    },
    { name: "deletes a folder", winner: "rm -rf src/old", expected: without(...old) },
    {
      name: "commits the deletion of a folder",
      winner: "git rm -r -q src/old && git commit -q -m winner",
      expected: without(...old),
    },
    {
      name: "deletes a folder that holds the developer's ignored file",
      winner: "rm -rf src/old",
      during: "echo k > src/old/k.log",
      expected: [...without("src/old/deep", "src/old/deep/o.ts"), "src/old/k.log"],
    },
    {
      name: "deletes a folder beside the developer's empty one",
      winner: "rm -rf src/old/deep",
      during: "mkdir src/old/empty",
      expected: [...without("src/old/deep", "src/old/deep/o.ts"), "src/old/empty"],
    },
    {
      name: "puts a submodule in place of a folder",
      winner:
        'git init -q sub && git -C sub -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --allow-empty -m s && git rm -r -q src/old && git -c protocol.file.allow=always submodule add -q "$PWD/sub" src/old && rm -rf sub && git commit -q -m winner',
      expected: [...without("src/old/deep", "src/old/deep/o.ts"), ".gitmodules"],
      onlyDisk: true,
    },
    {
      name: "puts a submodule in place of a folder, in other capitals",
      winner:
        'git init -q sub && git -C sub -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --allow-empty -m s && git rm -r -q src/old && git -c protocol.file.allow=always submodule add -q "$PWD/sub" src/Old && rm -rf sub && git commit -q -m winner',
      expected: [...without(...old), ".gitmodules", "src/Old"],
      onlyIgnoringCase: true,
      onlyDisk: true,
      status: "",
    },
    {
      name: "deletes a folder where the developer staged a submodule while the vote waited",
      winner: "git rm -r -q src/old && git commit -q -m winner",
      parked: "mkdir -p src/old && git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),src/old",
      expected: without("src/old/deep", "src/old/deep/o.ts"),
      onlyDisk: true,
    },
    {
      name: "puts a link to the developer's folder in place of a folder",
      winner: "rm -rf src/old && ln -s ../lib src/old",
      during: "mkdir lib/deep",
      expected: [...without("src/old/deep", "src/old/deep/o.ts"), "lib/deep"],
      onlyDisk: true,
    },
    {
      name: "deletes one file of a folder the developer empties while the vote waits",
      setup: "echo m > lib/m.ts && git add -A && git commit -q -m more",
      winner: "rm lib/l.ts",
      parked: "mv lib/m.ts src/m.ts",
      expected: [...without("lib/l.ts"), "src/m.ts"],
      onlyDisk: true,
    },
    {
      name: "renames a folder by its capitals that the developer empties while the vote waits",
      winner: "git mv lib tmp && git mv tmp Lib && git commit -q -m winner",
      parked: "mv lib/l.ts src/l.ts",
      expected: [...without("lib", "lib/l.ts"), "Lib", "src/l.ts"],
      onlyIgnoringCase: true,
      onlyDisk: true,
    },
  ])
    it.live(`finishes a winner that ${scenario.name}`, () =>
      Effect.gen(function* () {
        const { root, promote, finish, ignoresCase } = yield* battle(scenario.winner, scenario.during, scenario.setup)
        if (scenario.onlyIgnoringCase && !ignoresCase) return
        expect((yield* promote()).conflicts).toEqual([])
        if (scenario.parked) yield* sh(root, scenario.parked)
        yield* finish
        expect(yield* listing(root)).toEqual([...scenario.expected].sort())
        if (scenario.status !== undefined) {
          const status = yield* Effect.promise(() => $`git status --porcelain -uall`.cwd(root).quiet().text())
          expect(status.trimEnd()).toBe(scenario.status)
        }
        if (scenario.onlyDisk) return
        // Git has the same names, so the next battle starts with them.
        const next = yield* snapshotBase({ canonical: root })
        const files = (yield* listing(root)).filter((path) => /\.tsx?$|ignore$/.test(path))
        expect((yield* sh(root, `git ls-tree -r --name-only ${next.baseTree}`)).split("\n").sort()).toEqual(files)
      }),
    )

  // After a restart a chat can't load without the folder it is open in.
  for (const { chat, winner, expected } of [
    { chat: "src/old", winner: "rm -rf src/old", expected: without("src/old/deep", "src/old/deep/o.ts") },
    { chat: "src/old/deep", winner: "rm -rf src/old", expected: without("src/old/deep/o.ts") },
    {
      chat: "src/old/deep",
      winner: "git mv src/old lib/old && git commit -q -m winner",
      expected: [...without("src/old/deep/o.ts"), "lib/old", "lib/old/deep", "lib/old/deep/o.ts"],
    },
    { chat: "link", winner: "rm -rf src/old", expected: without("src/old/deep", "src/old/deep/o.ts") },
    { chat: "SRC/Old", winner: "rm -rf src/old", expected: without("src/old/deep", "src/old/deep/o.ts") },
  ])
    it.live(`keeps the folder a chat is open in, ${chat}, when the winner runs ${winner}`, () =>
      Effect.gen(function* () {
        const { root, candidate, promote, ignoresCase } = yield* battle(winner)
        if (chat === "SRC/Old" && !ignoresCase) return
        yield* promote()
        const outside = (yield* scopedTmpdir()).path
        yield* sh(outside, `ln -s '${root}/src/old' link`)
        const folder = path.join(chat === "link" ? outside : root, chat)
        yield* finishWinnerPromotion({ canonical: root, safetyRef, chatFolders: Effect.succeed([candidate, folder]) })
        expect(yield* listing(root)).toEqual([...expected].sort())
      }),
    )

  it.live("keeps the emptied folders when the folders chats are open in are unknown", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle("rm -rf src/old")
      yield* promote()
      yield* finishWinnerPromotion({ canonical: root, safetyRef })
      expect(yield* listing(root)).toEqual(without("src/old/deep/o.ts").sort())
    }),
  )

  it.live("keeps the emptied folders and finishes the names when reading the folders chats are open in dies", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle("mv src/Card.tsx src/card.tsx && rm -rf src/old")
      yield* promote()
      yield* finishWinnerPromotion({ canonical: root, safetyRef, chatFolders: Effect.die(new Error("disk I/O error")) })
      expect(yield* listing(root)).toEqual([...without("src/Card.tsx", "src/old/deep/o.ts"), "src/card.tsx"].sort())

      const again = yield* battle("rm -rf src/old")
      yield* again.promote()
      const stopped = yield* Effect.exit(
        finishWinnerPromotion({ canonical: again.root, safetyRef, chatFolders: Effect.interrupt }),
      )
      expect(Exit.hasInterrupts(stopped)).toBe(true)
    }),
  )

  it.live("looks up nothing behind a link the winner put in place of a folder", () =>
    Effect.gen(function* () {
      const { root, promote, finish } = yield* battle("rm -rf src/old && ln -s ../lib src/old")
      yield* promote()
      const looked = spyOn(nodeFs, "lstat")
      const paths: string[] = []
      const collect = Effect.sync(() => {
        paths.push(...looked.mock.calls.map(([file]) => String(file)))
        looked.mockRestore()
      })
      yield* finish.pipe(Effect.ensuring(collect))
      expect(paths.filter((file) => file.endsWith("/src/old"))).toHaveLength(1)
      expect(paths.filter((file) => file.endsWith("/src/old/deep"))).toEqual([])
    }),
  )

  it.live("keeps the folder a program runs in, and every folder when the programs are unknown", () =>
    Effect.gen(function* () {
      const { root, promote, finish } = yield* battle("rm -rf src/old lib")
      yield* promote()
      const listed = spyOn(processes, "processDirectories").mockResolvedValueOnce(undefined)
      yield* finish.pipe(Effect.ensuring(Effect.sync(() => listed.mockRestore())))
      expect(yield* listing(root)).toEqual(without("src/old/deep/o.ts", "lib/l.ts").sort())

      const again = yield* battle("rm -rf src/old lib")
      yield* again.promote()
      const server = Bun.spawn(["sleep", "60"], { cwd: path.join(again.root, "src/old") })
      yield* again.finish.pipe(Effect.ensuring(Effect.sync(() => server.kill())))
      expect(yield* listing(again.root)).toEqual(without("src/old/deep", "src/old/deep/o.ts", "lib", "lib/l.ts").sort())
    }),
  )

  it.live("copies ignored files once the vote can't fail any more and before the emptied folders go", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle("rm -rf src/old")
      yield* promote()
      const finish = finishWinnerPromotion({
        canonical: root,
        safetyRef,
        chatFolders: Effect.succeed([root]),
        copyIgnored: sh(root, "echo KEY=1 > src/old/.env"),
      })
      yield* sh(root, "printf '100644 %s 1\tlib/l.ts\n' $(git rev-parse :lib/l.ts) | git update-index --index-info")
      expect(Exit.isFailure(yield* Effect.exit(finish))).toBe(true)
      expect(yield* listing(root)).toEqual(without("src/old/deep/o.ts").sort())
      yield* sh(root, "git reset -q")
      // Another Git command holds one of the refs.
      const lock = `.git/${safetyRef}-applied.lock`
      yield* sh(root, `: > ${lock}`)
      expect(Exit.isFailure(yield* Effect.exit(finish))).toBe(true)
      expect(yield* listing(root)).toEqual(without("src/old/deep/o.ts").sort())
      yield* sh(root, `rm ${lock}`)
      yield* finish
      const copied = [...without("src/old/deep", "src/old/deep/o.ts"), "src/old/.env"].sort()
      expect(yield* listing(root)).toEqual(copied)
      // The app quit before the copy and finishes the vote again.
      yield* sh(root, "rm src/old/.env")
      yield* finish
      expect(yield* listing(root)).toEqual(copied)
    }),
  )

  it.live("reads neither the files nor the index when the winner only edits", () =>
    Effect.gen(function* () {
      const { promote, finish } = yield* battle("echo 6 >> src/Card.tsx")
      yield* promote()
      const real = yield* Git.Service
      const calls: string[] = []
      const run: Git.Interface["run"] = (args, opts) => {
        calls.push(args.find((arg) => /^[a-z]+-[a-z-]+$/.test(arg)) ?? args.join(" "))
        return real.run(args, opts)
      }
      yield* finish.pipe(Effect.provideService(Git.Service, { ...real, run }))
      expect(calls).not.toContain("ls-tree")
      expect(calls).not.toContain("ls-files")
    }),
  )

  // Both sides start with a copy of the developer's ignored files, so a winner that stops ignoring them either
  // has the copy in its result or deleted it.
  for (const winner of ["rm -rf src/old/deep && echo copy > src/old/k.log", "rm -rf src/old"])
    for (const chat of [undefined, "src/old/deep"])
      it.live(`keeps the developer's ignored file, chat in ${chat}, when the winner ignores nothing and runs ${winner}`, () =>
        Effect.gen(function* () {
          const { root, promote } = yield* battle(`${winner} && : > .gitignore`, "echo mine > src/old/k.log")
          expect((yield* promote()).conflicts).toEqual([])
          const chatFolders = Effect.succeed([path.join(root, chat ?? ".")])
          yield* finishWinnerPromotion({ canonical: root, safetyRef, chatFolders })
          const gone = chat ? ["src/old/deep/o.ts"] : ["src/old/deep", "src/old/deep/o.ts"]
          expect(yield* listing(root)).toEqual([...without(...gone), "src/old/k.log"].sort())
          expect(yield* sh(root, "cat src/old/k.log")).toBe("mine")
        }),
      )

  it.live("restores the old names and folders when the vote was not finished", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo 6 >> src/card.tsx && rm -rf src/old",
        "echo mine > notes.txt",
      )
      const state = Effect.all([
        listing(root),
        sh(root, "git status --porcelain -uall; git ls-files -s; cat src/*.ts* notes.txt"),
      ])
      const before = yield* state
      yield* promote()
      expect(yield* restore).toBe(true)
      expect(yield* state).toEqual(before)
    }),
  )

  it.live("keeps the name and the edits of a file the developer edited", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo 6 >> src/card.tsx",
        "sed -i.log s/1/mine/ src/Card.tsx && rm src/*.log",
      )
      if (!ignoresCase) return
      expect((yield* promote()).conflicts).toEqual([])
      yield* finish
      expect(yield* listing(root)).toEqual([...base].sort())
      expect(yield* sh(root, "cat src/Card.tsx && git diff --name-only")).toBe("mine\n2\n3\n4\n5\n6\nsrc/Card.tsx")
    }),
  )

  it.live("keeps an edit the developer stages while the names are being changed", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle("mv src/Card.tsx src/card.tsx")
      if (!ignoresCase) return
      yield* promote()
      const real = yield* Git.Service
      // The index is read for the names, and once more before the write.
      let reads = 0
      const git: Git.Interface = {
        ...real,
        run: (args, opts) =>
          real.run(args, opts).pipe(
            Effect.tap(() => {
              if (!args.includes("-v") || ++reads !== 1) return Effect.void
              return sh(root, "echo mine > src/Card.tsx && git add src/Card.tsx")
            }),
          ),
      }
      yield* finish.pipe(Effect.provideService(Git.Service, git))
      expect(reads).toBe(2)
      expect(yield* sh(root, "git show :src/card.tsx && cat src/card.tsx")).toBe("mine\nmine")
    }),
  )

  it.live("gives the same commit when a side with many new names is saved again", () =>
    Effect.gen(function* () {
      const { candidate, result } = yield* battle(
        "for i in 1 2 3 4 5 6 7 8; do mkdir c$i && echo n > c$i/New.ts; done && git add -A && for i in 1 2 3 4 5 6 7 8; do mv c$i/New.ts c$i/new.ts; done",
      )
      const baseSHA = yield* sh(candidate, "git rev-parse HEAD")
      for (let i = 0; i < 10; i++) {
        const again = yield* finalize({ worktree: candidate, baseSHA, permanentRef: "refs/battles/names/a" })
        expect(again.finalCommit).toBe(result.finalCommit)
      }
    }),
  )

  it.live("keeps an edit hidden that the developer hides from Git", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv lib Lib",
        "git update-index --assume-unchanged lib/l.ts && echo mine > lib/l.ts",
      )
      if (!ignoresCase) return
      yield* promote()
      yield* finish
      expect(yield* sh(root, "cat lib/l.ts; git status --porcelain")).toBe("mine")
    }),
  )

  it.live("leaves the name of a file the developer kept as theirs", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo winner > src/card.tsx && mv src Src",
        "echo mine > src/Card.tsx",
      )
      if (!ignoresCase) return
      yield* promote({ action: "yours", paths: ["src/Card.tsx"] })
      yield* finish
      // The other files in the folder are the winner's, so the folder has its new name.
      expect(yield* listing(root)).toEqual(base.map((path) => path.replace(/^src/, "Src")).sort())
      expect(yield* sh(root, "cat Src/Card.tsx")).toBe("mine")
    }),
  )

  it.live("leaves every name when the developer kept their branch without the winner's commits", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo winner > src/card.tsx && mv lib Lib && git commit -q -a -m winner",
        "echo mine > src/Card.tsx && git commit -q -a -m mine",
      )
      if (!ignoresCase) return
      yield* promote(undefined, "yours")
      yield* finish
      expect(yield* listing(root)).toEqual([...base].sort())
      expect(yield* sh(root, "cat src/Card.tsx && git status --porcelain")).toBe("mine")
    }),
  )

  it.live("leaves the name of a file that is different on the branch the winner switched to", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && mv lib Lib",
        "true",
        "git switch -q -c other && echo other > src/Card.tsx && git commit -q -a -m other && git switch -q -",
      )
      if (!ignoresCase) return
      yield* promote(undefined, "agent", "other")
      yield* finish
      expect(yield* listing(root)).toEqual(base.map((path) => path.replace(/^lib/, "Lib")).sort())
      expect(yield* sh(root, "git branch --show-current && cat src/Card.tsx")).toBe("other\nother")
    }),
  )

  it.live("keeps a staged copy that is in the way of a new name", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "echo w > src/Config && git add -A && mv src/Config src/config && mv lib Lib",
        // Both copies are only in the index, a file under the new name and one that has the new name of a folder.
        "mkdir src/config && echo mine > src/config/a.txt && git add -A && rm -r src/config && git update-index --add --cacheinfo 100644,$(git rev-parse :src/config/a.txt),Lib",
      )
      if (!ignoresCase) return
      yield* promote()
      yield* finish
      expect(yield* sh(root, "git show :src/config/a.txt && git show :Lib")).toBe("mine\nmine")
    }),
  )

  it.live("keeps a staged copy when two files would get the same new name", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "echo w > lib/a.ts && git add -A && mv lib/a.ts lib/A.ts && mv lib Lib",
        "echo mine > lib/A.ts && git add -A && rm lib/A.ts",
      )
      if (!ignoresCase) return
      yield* promote()
      yield* finish
      expect(yield* sh(root, "git ls-files -s | cut -d' ' -f2 | xargs -n1 git cat-file -p")).toContain("mine")
      expect(yield* listing(root)).toContain("lib")
    }),
  )

  it.live("leaves a folder's name when the developer kept their branch and the winner staged a new one", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "echo winner > src/Card.tsx && git commit -q -a -m winner && git mv lib tmp && git mv tmp Lib",
        "echo mine > src/Card.tsx && git commit -q -a -m mine",
      )
      if (!ignoresCase) return
      yield* promote(undefined, "yours")
      yield* finish
      expect(yield* listing(root)).toEqual([...base].sort())
    }),
  )

  it.live("renames a file by its capitals that the developer took the winner's version of", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo winner > src/card.tsx",
        "echo mine > src/Card.tsx",
      )
      if (!ignoresCase) return
      yield* promote({ action: "agent", paths: ["src/Card.tsx"] })
      yield* finish
      expect(yield* listing(root)).toEqual([...without("src/Card.tsx"), "src/card.tsx"].sort())
      expect(yield* sh(root, "cat src/card.tsx")).toBe("winner")
    }),
  )

  it.live("finishes with the old names when they can't be checked", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "mv src/Card.tsx src/card.tsx && echo ./card > src/app.ts",
      )
      let failed = false
      const real = yield* Git.Service
      const git: Git.Interface = {
        ...real,
        run: (args, opts) => {
          if (args[0] !== "cat-file" || args[1] !== "commit") return real.run(args, opts)
          failed = true
          return real.run(["cat-file", "nothing"], opts)
        },
      }
      yield* promote().pipe(Effect.provideService(Git.Service, git))
      yield* finish
      expect(yield* sh(root, "cat src/app.ts")).toBe("./card")
      if (!ignoresCase) return
      expect(failed).toBe(true)
      expect(yield* listing(root)).toEqual([...base].sort())
      expect(yield* sh(root, "git ls-files src/card.tsx src/Card.tsx")).toBe("src/Card.tsx")
    }),
  )

  it.live("takes no names from a note the winner forged for a file it doesn't have", () =>
    Effect.gen(function* () {
      const { root, promote, finish } = yield* battle(
        `echo n > n.ts && git add -A && GIT_COMMITTER_NAME='OpenCode Arena' GIT_COMMITTER_EMAIL=arena@localhost git commit -q -m x -m 'Agent-Duel-Case-Renames: [["mine.ts","MINE.ts"]]'`,
        "echo m > mine.ts",
      )
      yield* promote()
      yield* finish
      expect(yield* listing(root)).toEqual([...base, "mine.ts", "n.ts"].sort())
    }),
  )

  it.live("leaves the names on a disk that tells capitals apart", () =>
    Effect.gen(function* () {
      // The names come from a disk that doesn't, so here the side writes the note itself.
      const { root, promote, finish, ignoresCase } = yield* battle(
        `echo n > n.ts && git add -A && GIT_COMMITTER_NAME='OpenCode Arena' GIT_COMMITTER_EMAIL=arena@localhost git commit -q -m x -m 'Agent-Duel-Case-Renames: [["src/Card.tsx","card.tsx"]]'`,
      )
      if (ignoresCase) return
      yield* promote()
      yield* finish
      expect(yield* listing(root)).toEqual([...base, "n.ts"].sort())
      expect(yield* sh(root, "git status --porcelain")).toBe("")
    }),
  )

  it.live("removes an emptied folder beside a file with that name in other capitals", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle(
        "rm -r lib",
        "true",
        "[ $(git config core.ignoreCase) ] || (echo r > LIB && git add -A && git commit -q -m r)",
      )
      if (ignoresCase) return
      yield* promote()
      yield* finish
      expect(yield* listing(root)).toEqual([...without("lib", "lib/l.ts"), "LIB"].sort())
    }),
  )

  it.live("doesn't hide a renamed file's later edits under core.ignoreStat", () =>
    Effect.gen(function* () {
      const { root, promote, finish, ignoresCase } = yield* battle("mv src/Card.tsx src/card.tsx")
      if (!ignoresCase) return
      yield* sh(root, "git config core.ignoreStat true")
      yield* promote()
      yield* finish
      expect(yield* sh(root, "git ls-files -v src/card.tsx")).toBe("H src/card.tsx")
    }),
  )

  it.live("takes no names from a commit the winner wrote", () =>
    Effect.gen(function* () {
      const names = JSON.stringify([
        ["src/Card.tsx", "../../Card.tsx"],
        ["src/app.ts", "evil.ts"],
        ["lib/", "Lib"],
      ])
      const { root, promote, finish } = yield* battle(
        `echo n > n.ts && git add -A && git commit -q -m 'x' -m 'Agent-Duel-Case-Renames: ${names}'`,
      )
      yield* promote()
      yield* finish
      expect(yield* listing(root)).toEqual([...base, "n.ts"].sort())
    }),
  )
})

/**
 * A contestant starts with a copy of the developer's ignored files. A winner that stops ignoring them has
 * those copies in its result, and the developer's own are in no snapshot of the checkout: an apply that
 * wrote over them, or a restore that took them for files the apply added, would lose them for good.
 */
describe("ArenaGit apply where the checkout holds ignored files the winner has too", () => {
  const safetyRef = "refs/battles/occupied/public-safety"
  const sh = (cwd: string, command: string) =>
    Effect.promise(() => $`sh -c ${command}`.cwd(cwd).quiet().text()).pipe(Effect.map((text) => text.trim()))
  const unignore = "echo node_modules/ > .gitignore"
  const commit = "git add -A && git commit -q -m winner"

  /**
   * `.env`, `dist`, `cache` and `web/.env` are ignored and in both checkouts. `winner` runs in the
   * contestant's, and `during` in the developer's once the contestant is done. `base` runs before the
   * first commit. The apply keeps its record, as a quit does.
   */
  const battle = (winner: string, during = "true", base = "true") =>
    Effect.gen(function* () {
      const root = (yield* scopedTmpdir({ git: true })).path
      const candidate = (yield* scopedTmpdir()).path
      yield* Effect.promise(() => $`git config core.excludesFile /dev/null`.cwd(root).quiet())
      yield* sh(
        root,
        "printf '.env\\ndist/\\ncache\\n' > .gitignore && echo a > app.ts && mkdir web && echo a > web/a.ts",
      )
      yield* sh(root, `${base} && git add -A && git commit -q -m base`)
      const frozenHead = yield* sh(root, "git rev-parse HEAD")
      const branch = yield* sh(root, "git branch --show-current")
      yield* sh(root, `git worktree add -q --detach '${candidate}' ${frozenHead}`)
      yield* Effect.addFinalizer(() => sh(root, `git worktree remove --force '${candidate}'`).pipe(Effect.ignore))
      for (const checkout of [root, candidate])
        yield* sh(
          checkout,
          "echo KEY=mine > .env && chmod 600 .env && mkdir dist && echo built > dist/app.js && echo cached > cache && echo KEY=web > web/.env",
        )
      yield* sh(candidate, winner)
      const result = yield* finalize({
        worktree: candidate,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/occupied/a",
      })
      yield* sh(root, during)
      const promote = promoteWinnerState({
        canonical: root,
        expectedBranch: branch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef,
        retainSafetyRef: true,
        ...(result.agentCommit ? { checkoutAction: { action: "agent" as const, agent: result.agentCommit } } : {}),
      })
      const restore = recoverFailedPromotion({ canonical: root, safetyRef, expectedBranch: branch })
      return { root, promote, restore }
    })
  /** Every file with its mode and content, links as links, and what Git says of them. */
  const state = (root: string) =>
    sh(
      root,
      'git rev-parse HEAD && git status --short --ignored && find . -path ./.git -prune -o ! -type d -print | sort | while read -r f; do ls -l "$f" | cut -c1-10; echo "$f"; [ -L "$f" ] && readlink "$f" || cat "$f"; done',
    )

  it.live("leaves the developer's files as they are, and writes the rest of the result", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle(
        `${unignore} && echo winner > app.ts && echo new > dist/new.js`,
        "echo KEY=edited > .env",
      )
      expect((yield* promote).conflicts).toEqual([])
      expect(yield* sh(root, "cat .env dist/app.js cache dist/new.js app.ts .gitignore")).toBe(
        "KEY=edited\nbuilt\ncached\nnew\nwinner\nnode_modules/",
      )
      if (process.platform !== "win32")
        expect((yield* Effect.promise(() => fs.stat(`${root}/.env`))).mode & 0o777).toBe(0o600)
    }),
  )

  // The index follows the winner, so a file it tracks shows as modified where the developer's differs.
  for (const [how, track, status] of [
    ["left them untracked", "true", "M .gitignore\n?? .env\n?? cache\n?? dist/\n?? web/.env"],
    ["staged them", "git add -A", "AM .env\nM  .gitignore\nA  cache\nA  dist/app.js\nA  dist/new.js\nA  web/.env"],
    ["committed them", commit, "M .env"],
  ] as const)
    it.live(`a restore takes back only what the apply wrote when the winner ${how}`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(
          `${unignore} && echo new > dist/new.js && ${track}`,
          "echo KEY=edited > .env",
        )
        const before = yield* state(root)
        yield* promote
        expect(yield* sh(root, "git status --short")).toBe(status)
        expect(yield* sh(root, "cat .env")).toBe("KEY=edited")
        expect(yield* restore).toBe(true)
        expect(yield* state(root)).toBe(before)
        // The same result applies again, as after "Try again".
        yield* promote
        expect(yield* sh(root, "cat .env dist/app.js dist/new.js")).toBe("KEY=edited\nbuilt\nnew")
      }),
    )

  // A Git that was killed leaves `index.lock` behind. The apply then stops with its record made and no
  // file written, and the developer's files are the same bytes as the copies that record would name.
  it.live("a restore after an apply that wrote nothing leaves them too", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* battle(unignore)
      const before = yield* state(root)
      yield* sh(root, "touch .git/index.lock")
      expect(((yield* promote.pipe(Effect.flip)) as OperationError).operation).toBe("write_promoted_index")
      yield* sh(root, "rm .git/index.lock")
      expect(yield* restore).toBe(true)
      expect(yield* state(root)).toBe(before)
    }),
  )

  const folder = "rm cache && mkdir cache && echo data > cache/data.txt"
  const submodule = (at: string) =>
    `rm -rf ${at} && git init -q ${at} && git -C ${at} -c user.name=w -c user.email=w@example.com -c commit.gpgsign=false commit -q --allow-empty -m sub && git add ${at}`
  for (const [what, winner, kept] of [
    ["one where the winner has a submodule", submodule("cache"), "cat cache"],
    ["a folder of them where the winner has a submodule", submodule("dist"), "cat dist/app.js"],
  ] as const)
    it.live(`leaves ${what}, and a restore does too`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(`${unignore} && echo winner > app.ts && ${winner}`)
        const before = yield* state(root)
        const mine = yield* sh(root, kept)
        yield* promote
        expect(yield* sh(root, `cat app.ts && ${kept} 2>/dev/null || echo gone`)).toBe(`winner\n${mine}`)
        expect(yield* restore).toBe(true)
        expect(yield* state(root)).toBe(before)
      }),
    )

  // Nothing can be written beside what is in the way, and leaving the winner's paths out there would apply
  // half of a change, a folder's tracked files gone and nothing in their place.
  for (const [what, winner, during, name] of [
    ["file where a folder holds only ignored files", "rm -rf dist && echo file > dist", "true", "dist"],
    ["file where a folder holds tracked files and an ignored one", "rm -rf web && echo file > web", "true", "web"],
    ["folder where an ignored file stands", `${unignore} && ${folder}`, "true", "cache"],
    ["committed folder where an ignored file stands", `${unignore} && ${folder} && ${commit}`, "true", "cache"],
    ["folder where an ignored link stands", `${unignore} && ${folder}`, "ln -sf app.ts cache", "cache"],
  ] as const)
    it.live(`refuses a winner's ${what}, before it writes anything`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(`echo winner > app.ts && ${winner}`, during)
        const before = yield* state(root)
        const refused = yield* promote.pipe(Effect.exit)
        const error = Exit.isFailure(refused) ? (Cause.squash(refused.cause) as OperationError) : undefined
        expect([error?.operation, error?.paths]).toEqual(["write_over_ignored_files", [name]])
        expect(yield* state(root)).toBe(before)
        // Nothing was recorded, so there is nothing to restore.
        expect(yield* restore).toBe(false)
      }),
    )

  // What a folder that cannot be read holds is unknown, so it is in the way as well.
  it.live("refuses a winner's file where a folder cannot be read", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* battle("rm -rf dist && echo file > dist", "chmod 000 dist")
      yield* Effect.addFinalizer(() => sh(root, "chmod 755 dist").pipe(Effect.ignore))
      const error = (yield* promote.pipe(Effect.flip)) as OperationError
      expect([error.operation, error.paths]).toEqual(["write_over_ignored_files", ["dist"]])
      expect(yield* sh(root, "chmod 755 dist && cat dist/app.js app.ts")).toBe("built\na")
    }),
  )

  it.live("leaves them under the spelling the disk has, and a restore does too", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* battle(
        `${unignore} && ${commit}`,
        "mv .env e && mv e .ENV && echo KEY=edited > .ENV && mv dist d && mv d Dist",
      )
      const before = yield* state(root)
      yield* promote
      expect(yield* sh(root, "ls -A | grep -i -e env -e dist && cat .ENV Dist/app.js")).toContain("KEY=edited\nbuilt")
      expect(yield* restore).toBe(true)
      expect(yield* state(root)).toBe(before)
    }),
  )

  // A record with one parent, as versions before this wrote it, names nothing the apply left out. A file in
  // neither tree then reads as made since, and the restore stops.
  it.live("a restore by a record that names nothing left out stops at them", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* battle(`${unignore} && git add -A`)
      yield* promote
      const applied = `${safetyRef}-applied`
      yield* sh(root, `git update-ref ${applied} $(git commit-tree ${applied}^{tree} -p ${applied}^ -m old)`)
      const before = yield* state(root)
      expect(yield* restore.pipe(Effect.flip)).toBeInstanceOf(PublicEditsAtRiskError)
      expect(yield* state(root)).toBe(before)
    }),
  )

  // The winner staged a file it does not have on disk, so the apply wrote none, and one there now was made
  // since. On a disk that folds names, a file the restore writes takes the place of what answers to its
  // name, and a removal goes through a link that answers to a folder's. These nine pass on main too.
  const respell = "mv web w && mv w Web"
  // The winner has only an ignored file in `d` under the new name of the folder around it.
  const had = (folder: string) => `mkdir -p ${folder}/d && echo x > ${folder}/d/x && echo k > ${folder}/d/.env`
  const left = (from: string, to: string) =>
    `${unignore} && git rm -q -r --cached ${from} && rm -r ${from} && mkdir -p ${to}/d && echo k > ${to}/d/.env && echo b > ${to}/b && git add ${to}/b`
  for (const [what, winner, since, mine, base] of [
    [
      "in a folder it would replace",
      "git rm -q app.ts && mkdir App.ts && echo a > App.ts/a && echo l > App.ts/local && git add -A && rm App.ts/local",
      "echo mine > App.ts/local",
      "App.ts/local",
      "true",
    ],
    [
      "where it would write",
      `git rm -q -r --cached web && ${respell} && echo b > Web/b && git add Web/a.ts Web/b && rm Web/a.ts`,
      "echo mine > Web/a.ts",
      "Web/a.ts",
      "true",
    ],
    [
      "where it needs a folder",
      `git rm -q -r --cached web && rm -r web/d && ${respell} && echo d > Web/d && echo b > Web/b && git add Web/b Web/d && rm Web/d`,
      `rm -rf web/d && ${respell} && echo mine > Web/d`,
      "Web/d",
      "mkdir web/d && echo x > web/d/x",
    ],
    [
      "behind a link where it would remove one",
      `mkdir web/d && echo x > web/d/x && echo b > web/b && git add web/d/x && for f in b d; do git update-index --add --cacheinfo 100644,$(git hash-object -w web/b),Web/$f; done`,
      `mkdir .git/away && echo mine > .git/away/x && rm -r web/d && ${respell} && ln -s ../.git/away Web/d`,
      "Web/d/x",
      "true",
    ],
    [
      "that only the disk takes for the same name",
      "git rm -q app.ts && echo w > app.t\u017f && git add app.t\u017f && rm app.t\u017f",
      "echo mine > app.t\u017f",
      "app.t\u017f",
      "true",
    ],
    [
      "where the folder of a file the apply left alone was",
      left("web", "Web"),
      "rm -rf web && mkdir Web && echo mine > Web/d",
      "Web/d",
      had("web"),
    ],
    [
      "and only staged where such a folder was",
      left("web", "Web"),
      "rm -rf web && mkdir Web && echo mine > Web/d && git add Web/d && rm Web/d",
      "Web/d",
      had("web"),
    ],
    [
      "where such a folder was, with SS for a sharp s,",
      left("stra\u00dfe", "STRASSE"),
      "rm -rf stra\u00dfe && mkdir STRASSE && echo mine > STRASSE/d",
      "STRASSE/d",
      had("stra\u00dfe"),
    ],
    [
      "where a folder left alone for a submodule was",
      `${unignore} && git rm -q -r --cached web && rm -r web && mkdir Web && ${submodule("Web/d")} && echo b > Web/b && git add Web/b`,
      "rm -rf web && mkdir Web && echo mine > Web/d",
      "Web/d",
      had("web"),
    ],
  ] as const)
    it.live(`a restore leaves a file made since ${what} under another spelling`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(winner, "true", base)
        if ((yield* sh(root, "git config --bool core.ignoreCase || true")) !== "true") return
        yield* promote
        yield* sh(root, since)
        expect(yield* restore.pipe(Effect.flip)).toBeInstanceOf(PublicEditsAtRiskError)
        expect(yield* sh(root, `cat ${mine} 2>/dev/null || git show :${mine}`)).toBe("mine")
      }),
    )

  // The winner has only its `.env` under the folder's new name, and that is not written.
  const renamed = `${unignore} && git rm -q -r --cached web && rm web/a.ts && ${respell}`
  for (const [what, winner] of [
    ["the winner's name for it", renamed],
    ["the name of the winner's submodule", `${unignore} && git rm -q -r --cached web && rm -r web && ${submodule("Web")}`],
  ] as const)
    it.live(`a restore writes in an empty folder made since under ${what}`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(winner)
        // Where capitals count, no folder is there for the submodule and the apply fails its own check, as on main.
        if (winner !== renamed && (yield* sh(root, "git config --bool core.ignoreCase || true")) !== "true") return
        yield* promote
        yield* sh(root, "rm -rf web Web && mkdir Web")
        expect(yield* restore).toBe(true)
        expect(yield* sh(root, "cat web/a.ts && git status --short")).toBe("a")
      }),
    )

  it.live("a restore passes an ignored link the apply left in a folder the winner renamed", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* battle(renamed, "rm web/.env && ln -s ../app.ts web/.ENV")
      const before = yield* state(root)
      yield* promote
      expect(yield* restore).toBe(true)
      expect(yield* state(root)).toBe(before)
    }),
  )

  // Passes on main too. On a disk that folds names the old name's file answers to the new one, and it is the
  // write's own to replace, not a file in the way. Such a disk folds more than capitals and accents. The
  // dotless i removed beside it is another file there, though it has the same capital.
  for (const [what, from, to] of [
    ["by capitals alone", "I.md", "i.md"],
    ["from SS to a sharp s", "STRASSE.md", "stra\u00dfe.md"],
    ["from a capital sharp s to a small one", "STRA\u1e9eE.md", "stra\u00dfe.md"],
    ["from one Greek sigma to the other", "\u039f\u0394\u039f\u03a3.md", "\u03bf\u03b4\u03bf\u03c2.md"],
    ["from the micro sign to the Greek letter", "\u00b5m.ts", "\u03bcm.ts"],
    ["from an s to a long s", "s", "\u017f"],
  ] as const)
    it.live(`still writes a file the winner renamed ${what}, and a restore takes it back`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* battle(
          `git rm -q \u0131.md && git mv ${from} t && git mv t ${to}`,
          "true",
          `echo a > ${from} && echo b > \u0131.md`,
        )
        const before = yield* state(root)
        expect((yield* promote).conflicts).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(root))).toContain(to)
        expect(yield* sh(root, `cat ${to}`)).toBe("a")
        expect(yield* restore).toBe(true)
        expect(yield* state(root)).toBe(before)
      }),
    )
})

/**
 * The apply records what it is about to write, so a restore after a quit puts back only that. The
 * apply here is the real one, left as a quit leaves it by keeping its safety refs as the service does.
 */
describe("ArenaGit restore of a cut-off apply by its record", () => {
  const safetyRef = "refs/battles/record/public-safety"
  const sh = (cwd: string, command: string) =>
    Effect.promise(() => $`sh -c ${command}`.cwd(cwd).quiet().nothrow().text()).pipe(Effect.map((text) => text.trim()))
  const write = (file: string, content: string) => Effect.promise(() => fs.writeFile(file, content, "utf8"))
  const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))
  const exists = (file: string) => Effect.promise(() => fs.exists(file))
  const refs = (root: string) => sh(root, `git for-each-ref --format='%(refname)' '${safetyRef}*'`)

  /**
   * A winner that rewrites `shared.txt` and adds `winner.txt`, applied over the developer's `notes.txt`.
   * On a branch of its own it also deletes `gone.txt` and `sub/gone.txt` and adds `new/winner.txt`, and
   * the apply switches the checkout to that branch.
   */
  const apply = (winnerCommits = false, winnerBranch?: string) =>
    Effect.gen(function* () {
      const canonical = yield* scopedTmpdir({ git: true })
      const candidate = yield* scopedTmpdir()
      const root = canonical.path
      yield* write(`${root}/shared.txt`, "shared\n")
      yield* write(`${root}/gone.txt`, "gone\n")
      yield* sh(
        root,
        "mkdir sub && echo gone > sub/gone.txt && git add shared.txt gone.txt sub && git commit -q -m base",
      )
      const frozenHead = yield* sh(root, "git rev-parse HEAD")
      const branch = yield* sh(root, "git branch --show-current")
      yield* sh(root, `git worktree add --detach '${candidate.path}' ${frozenHead}`)
      yield* Effect.addFinalizer(() => sh(root, `git worktree remove --force '${candidate.path}'`).pipe(Effect.ignore))
      yield* write(`${candidate.path}/shared.txt`, "shared, winner\n")
      yield* write(`${candidate.path}/winner.txt`, "winner\n")
      if (winnerBranch) {
        yield* sh(
          candidate.path,
          `git switch -q -c ${winnerBranch} && git rm -q gone.txt sub/gone.txt && mkdir new && echo winner > new/winner.txt`,
        )
      }
      if (winnerCommits) yield* sh(candidate.path, "git add -A && git commit -q -m winner")
      const result = yield* finalize({
        worktree: candidate.path,
        baseSHA: frozenHead,
        permanentRef: "refs/battles/record/a",
      })
      if (winnerBranch) yield* sh(candidate.path, `git switch -q --detach && git branch -q -D ${winnerBranch}`)
      yield* write(`${root}/notes.txt`, "notes\n")
      const promotion = {
        canonical: root,
        expectedBranch: branch,
        frozenHead,
        baseWorkingTree: frozenHead,
        baseIndexTree: frozenHead,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
        safetyRef,
        retainSafetyRef: true,
        ...(winnerBranch ? { targetBranch: winnerBranch } : {}),
        ...(winnerCommits ? { checkoutAction: { action: "agent" as const, agent: result.agentCommit! } } : {}),
      }
      const promote = promoteWinnerState(promotion)
      const restore = recoverFailedPromotion({
        canonical: root,
        safetyRef,
        expectedBranch: branch,
        ...(winnerBranch ? { targetBranch: winnerBranch } : {}),
      })
      return { root, worktree: candidate.path, branch, frozenHead, promotion, promote, restore }
    })

  it.live("records what the apply writes, and a finished apply leaves no record", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* apply()
      yield* promote
      expect(yield* sh(root, `git rev-parse ${safetyRef}-applied^ HEAD`)).toMatch(/^(\w+)\n\1$/)
      expect(yield* sh(root, `git show ${safetyRef}-applied:winner.txt`)).toBe("winner")
      expect(yield* sh(root, `git show ${safetyRef}-applied:notes.txt`)).toBe("notes")
      expect(yield* sh(root, `git rev-parse ${safetyRef}-applied-index^{tree}`)).toBe(yield* sh(root, "git write-tree"))
      yield* finishWinnerPromotion({ canonical: root, safetyRef, chatFolders: Effect.succeed([root]) })
      expect(yield* refs(root)).toBe("")
    }),
  )

  // `shared.txt`, which the winner edits, is outside the developer's sparse checkout, as `later.txt` will be.
  const hideShared = (root: string) => sh(root, "git sparse-checkout set --no-cone '*' '!shared.txt' '!later.txt'")

  it.live("starts the next battle from what a winner wrote outside the folders of a sparse checkout", () =>
    Effect.gen(function* () {
      const { root, promote } = yield* apply()
      yield* hideShared(root)
      expect(yield* exists(`${root}/shared.txt`)).toBe(false)
      yield* promote
      yield* finishWinnerPromotion({ canonical: root, safetyRef })
      const next = yield* snapshotBase({ canonical: root })
      expect(yield* sh(root, `git show ${next.baseTree}:shared.txt`)).toBe("shared, winner")
      expect(yield* sh(root, "git sparse-checkout list")).toBe("*\n!shared.txt\n!later.txt")
    }),
  )

  for (const mode of ["--no-sparse-index", "--sparse-index"]) {
    it.live(`keeps what a winner moved or deleted outside the folders of a sparse checkout (${mode})`, () =>
      Effect.gen(function* () {
        const { root, worktree, promotion } = yield* apply()
        yield* sh(worktree, "mv sub/gone.txt sub/moved.txt")
        const result = yield* finalize({
          worktree,
          baseSHA: promotion.frozenHead,
          permanentRef: "refs/battles/record/moved",
        })
        yield* sh(root, `git sparse-checkout set --cone ${mode} app`)
        expect(yield* exists(`${root}/sub/gone.txt`)).toBe(false)
        yield* promoteWinnerState({
          ...promotion,
          resultCommit: result.finalCommit,
          finalIndexTree: result.finalIndexTree,
        })
        yield* finishWinnerPromotion({ canonical: root, safetyRef })
        expect((yield* sh(root, "git status --porcelain -uall")).split("\n")).toEqual(
          expect.arrayContaining(["D  sub/gone.txt", "?? sub/moved.txt"]),
        )
        const next = yield* snapshotBase({ canonical: root })
        expect(yield* sh(root, `git ls-tree -r --name-only ${next.baseTree} sub/`)).toBe("sub/moved.txt")
      }),
    )
  }

  // Git reads this one as unchanged because the developer said so, not because it is outside the folders.
  it.live("stages no deletion of a file the developer hid by hand in a full checkout", () =>
    Effect.gen(function* () {
      const { root, worktree, promotion } = yield* apply()
      yield* sh(worktree, "rm sub/gone.txt")
      const result = yield* finalize({
        worktree,
        baseSHA: promotion.frozenHead,
        permanentRef: "refs/battles/record/hidden",
      })
      yield* sh(root, "git update-index --skip-worktree sub/gone.txt")
      yield* promoteWinnerState({
        ...promotion,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
      })
      yield* finishWinnerPromotion({ canonical: root, safetyRef })
      expect(yield* exists(`${root}/sub/gone.txt`)).toBe(false)
      expect(yield* sh(root, "git diff --cached --name-status")).toBe("")
    }),
  )

  it.live("keeps a staged copy outside the folders of a sparse checkout when the winner deleted that file", () =>
    Effect.gen(function* () {
      const { root, worktree, promotion } = yield* apply()
      // Staged before the battle, so each side starts with it too. Nothing else of the developer's holds this text.
      const stage = "echo staged > sub/gone.txt && git add sub/gone.txt"
      yield* sh(root, `${stage} && git sparse-checkout set --cone app`)
      const base = yield* snapshotBase({ canonical: root })
      yield* sh(worktree, `${stage} && rm sub/gone.txt`)
      const result = yield* finalize({
        worktree,
        baseSHA: promotion.frozenHead,
        permanentRef: "refs/battles/record/deleted",
      })
      yield* promoteWinnerState({
        ...promotion,
        baseWorkingTree: base.baseTree,
        baseIndexTree: base.indexTree,
        resultCommit: result.finalCommit,
        finalIndexTree: result.finalIndexTree,
      })
      yield* finishWinnerPromotion({ canonical: root, safetyRef })
      expect(yield* sh(root, "git show :sub/gone.txt")).toBe("staged")
    }),
  )

  it.live("never writes a winner over the developer's own edit outside the folders of a sparse checkout", () =>
    Effect.gen(function* () {
      const { root, promotion } = yield* apply()
      yield* hideShared(root)
      yield* write(`${root}/shared.txt`, "shared, developer\n")
      // The vote's own first step, which leaves a conflict for the developer to settle.
      expect((yield* promoteWinnerState({ ...promotion, dryRun: true })).conflicts).toEqual(["shared.txt"])
      expect(yield* read(`${root}/shared.txt`)).toBe("shared, developer\n")
    }),
  )

  it.live("restores a sparse checkout, and keeps what was done since outside its folders", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* apply(true)
      yield* hideShared(root)
      yield* promote
      yield* write(`${root}/shared.txt`, "shared, edited since\n")
      yield* write(`${root}/later.txt`, "new since\n")
      expect((yield* restore.pipe(Effect.flip)).message).toContain("shared.txt changed")
      expect(yield* read(`${root}/shared.txt`)).toBe("shared, edited since\n")
      // The developer can also delete what the apply wrote. In a full checkout that would stop the restore.
      yield* sh(root, "rm shared.txt")
      expect(yield* restore).toBe(true)
      expect(yield* sh(root, "git status --porcelain")).toBe("?? later.txt\n?? notes.txt")
      expect(yield* refs(root)).toBe("")
    }),
  )

  // Its merges are computed after the snapshot is taken, so a quit can come before anything is written.
  // The record then still holds the snapshot: nothing to put back, and nothing done since is touched.
  it.live("a quit before the apply wrote anything leaves what was done since alone", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* apply()
      // Refuses the second write of the record, the one just before the checkout is written.
      const hook = `${root}/.git/hooks/reference-transaction`
      yield* write(
        hook,
        `#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngrep -q -- '-applied$' || exit 0\n[ -e "$0.seen" ] && exit 1\ntouch "$0.seen"\n`,
      )
      yield* Effect.promise(() => fs.chmod(hook, 0o755))
      expect(Exit.isFailure(yield* promote.pipe(Effect.exit))).toBe(true)
      yield* Effect.promise(() => fs.rm(hook))
      expect(yield* read(`${root}/shared.txt`)).toBe("shared\n")
      yield* write(`${root}/notes.txt`, "notes, more since\n")
      yield* write(`${root}/later.txt`, "new since\n")
      expect(yield* restore).toBe(true)
      expect(yield* read(`${root}/notes.txt`)).toBe("notes, more since\n")
      expect(yield* read(`${root}/later.txt`)).toBe("new since\n")
      expect(yield* refs(root)).toBe("")
    }),
  )

  // The apply moved the branch to the winner's commit. Moving it back is the apply's own undo only while
  // nothing is on top; a commit made since stays where it is, and so does everything else.
  it.live("puts back a branch the apply moved, and nothing at all once a commit is on top of it", () =>
    Effect.gen(function* () {
      const { root, branch, frozenHead, promote, restore } = yield* apply(true)
      yield* promote
      expect(yield* sh(root, "git rev-parse HEAD")).not.toBe(frozenHead)
      yield* sh(root, "echo later > later.txt && git add later.txt && git commit -q -m later")
      const later = yield* sh(root, "git rev-parse HEAD")
      const status = yield* sh(root, "git status --short")
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain(`the branch ${branch}`)
      expect(yield* sh(root, "git rev-parse HEAD")).toBe(later)
      expect(yield* sh(root, "git status --short")).toBe(status)
      expect(yield* exists(`${root}/winner.txt`)).toBe(true)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)

      // Without the commit on top, the branch goes back to where the apply found it.
      yield* sh(root, "git reset -q --soft HEAD^ && git rm -q --cached later.txt")
      expect(yield* restore).toBe(true)
      expect(yield* sh(root, "git rev-parse HEAD")).toBe(frozenHead)
      expect(yield* sh(root, "git branch --show-current")).toBe(branch)
      expect(yield* exists(`${root}/winner.txt`)).toBe(false)
      expect(yield* read(`${root}/later.txt`)).toBe("later\n")
      expect(yield* read(`${root}/notes.txt`)).toBe("notes\n")
      expect(yield* sh(root, "git status --short")).toBe("?? later.txt\n?? notes.txt")
      expect(yield* refs(root)).toBe("")
    }),
  )

  // A quit can cut off the restore too. Here it stops once the files and the index are back, where it
  // moves the branch back, and the next start runs it again from the top.
  it.live("a restore stopped between its steps finishes when it runs again", () =>
    Effect.gen(function* () {
      const { root, branch, frozenHead, promote, restore } = yield* apply(true)
      yield* promote
      yield* write(`${root}/notes.txt`, "notes, more since\n")
      yield* write(`${root}/later.txt`, "new since\n")
      // Refuses the restore's move of the branch, the step after the files and the index.
      const hook = `${root}/.git/hooks/reference-transaction`
      yield* write(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\n! grep -q ' refs/heads/'\n`)
      yield* Effect.promise(() => fs.chmod(hook, 0o755))
      const stopped = yield* restore.pipe(Effect.flip)
      expect((stopped as OperationError).operation).toBe("restore_applied_ref")
      yield* Effect.promise(() => fs.rm(hook))
      expect(yield* read(`${root}/shared.txt`)).toBe("shared\n")
      expect(yield* exists(`${root}/winner.txt`)).toBe(false)
      expect(yield* sh(root, "git rev-parse HEAD")).not.toBe(frozenHead)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)

      expect(yield* restore).toBe(true)
      expect(yield* sh(root, "git rev-parse HEAD")).toBe(frozenHead)
      expect(yield* sh(root, "git branch --show-current")).toBe(branch)
      expect(yield* read(`${root}/shared.txt`)).toBe("shared\n")
      expect(yield* exists(`${root}/winner.txt`)).toBe(false)
      expect(yield* read(`${root}/notes.txt`)).toBe("notes, more since\n")
      expect(yield* read(`${root}/later.txt`)).toBe("new since\n")
      expect(yield* sh(root, "git status --short")).toBe("?? later.txt\n?? notes.txt")
      expect(yield* refs(root)).toBe("")
    }),
  )

  // The apply created the winner's branch, switched to it, and deleted a file there. The restore
  // switches back, deletes the branch, brings the file back in both layers, and keeps the rest.
  it.live("switches back from a branch the apply created and keeps what was done since", () =>
    Effect.gen(function* () {
      const { root, branch, frozenHead, promote, restore } = yield* apply(true, "arena-feature")
      yield* promote
      expect(yield* sh(root, "git branch --show-current")).toBe("arena-feature")
      expect(yield* exists(`${root}/gone.txt`)).toBe(false)
      yield* write(`${root}/notes.txt`, "notes, more since\n")
      yield* write(`${root}/later.txt`, "new since\n")
      expect(yield* restore).toBe(true)
      expect(yield* sh(root, "git branch --show-current")).toBe(branch)
      expect(yield* sh(root, "git rev-parse HEAD")).toBe(frozenHead)
      expect(yield* sh(root, "git branch --list arena-feature")).toBe("")
      expect(yield* read(`${root}/gone.txt`)).toBe("gone\n")
      expect(yield* read(`${root}/sub/gone.txt`)).toBe("gone\n")
      expect(yield* read(`${root}/shared.txt`)).toBe("shared\n")
      expect(yield* exists(`${root}/winner.txt`)).toBe(false)
      expect(yield* exists(`${root}/new/winner.txt`)).toBe(false)
      expect(yield* read(`${root}/notes.txt`)).toBe("notes, more since\n")
      expect(yield* read(`${root}/later.txt`)).toBe("new since\n")
      expect(yield* sh(root, "git status --short")).toBe("?? later.txt\n?? notes.txt")
      expect(yield* refs(root)).toBe("")
    }),
  )

  // Since the quit the developer switched back by hand and checked the winner's branch out in another
  // worktree. Deleting the branch would leave that worktree on a branch that is gone, so nothing is written.
  it.live("leaves a branch the apply created alone while another worktree has it checked out", () =>
    Effect.gen(function* () {
      const { root, branch, promote, restore } = yield* apply(true, "arena-feature")
      const elsewhere = yield* scopedTmpdir()
      yield* promote
      yield* sh(root, `git switch -q ${branch} && git worktree add -q '${elsewhere.path}/look' arena-feature`)
      yield* Effect.addFinalizer(() =>
        sh(root, `git worktree remove --force '${elsewhere.path}/look'`).pipe(Effect.ignore),
      )
      const head = yield* sh(root, "git rev-parse HEAD arena-feature")
      const status = yield* sh(root, "git status --short --untracked-files=all")
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain("arena-feature is checked out in another worktree")
      expect(yield* sh(root, "git rev-parse HEAD arena-feature")).toBe(head)
      expect(yield* sh(root, "git status --short --untracked-files=all")).toBe(status)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)
    }),
  )

  // The apply switched to the winner's branch, and since then the branch it started on was checked out
  // in another worktree. Switching back would put two worktrees on one branch, so nothing is written.
  it.live("stays on the winner's branch while another worktree has the original one checked out", () =>
    Effect.gen(function* () {
      const { root, branch, promote, restore } = yield* apply(true, "arena-feature")
      const elsewhere = yield* scopedTmpdir()
      yield* promote
      yield* sh(root, `git worktree add -q '${elsewhere.path}/look' ${branch}`)
      yield* Effect.addFinalizer(() =>
        sh(root, `git worktree remove --force '${elsewhere.path}/look'`).pipe(Effect.ignore),
      )
      const head = yield* sh(root, `git symbolic-ref HEAD && git rev-parse HEAD ${branch} arena-feature`)
      const status = yield* sh(root, "git status --short --untracked-files=all")
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain(`${branch} is checked out in another worktree`)
      expect(yield* sh(root, `git symbolic-ref HEAD && git rev-parse HEAD ${branch} arena-feature`)).toBe(head)
      expect(yield* sh(root, "git status --short --untracked-files=all")).toBe(status)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)
    }),
  )

  // The winner deleted `gone.txt` and `sub/gone.txt` and added `new/winner.txt`. Since then a directory
  // was made where the first was, a file where the second's directory was, and a link to a folder
  // elsewhere where the third's directory was. Putting the three back would write over the first two
  // and delete through the link, so nothing is written.
  it.live("keeps what was made since where the apply's own paths were", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* apply(true, "arena-feature")
      const elsewhere = yield* scopedTmpdir()
      yield* promote
      yield* Effect.promise(() => fs.mkdir(`${root}/gone.txt`))
      yield* write(`${root}/gone.txt/later.txt`, "new since\n")
      yield* Effect.promise(() => fs.rm(`${root}/sub`, { recursive: true, force: true }))
      yield* write(`${root}/sub`, "a file since\n")
      yield* write(`${elsewhere.path}/winner.txt`, "not the winner's\n")
      yield* Effect.promise(() => fs.rm(`${root}/new`, { recursive: true, force: true }))
      yield* Effect.promise(() => fs.symlink(elsewhere.path, `${root}/new`))
      const status = yield* sh(root, "git status --short --untracked-files=all")
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain("gone.txt/later.txt, new, sub changed after that")
      expect(yield* read(`${root}/gone.txt/later.txt`)).toBe("new since\n")
      expect(yield* read(`${root}/sub`)).toBe("a file since\n")
      expect(yield* read(`${elsewhere.path}/winner.txt`)).toBe("not the winner's\n")
      expect(yield* sh(root, "git status --short --untracked-files=all")).toBe(status)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)
    }),
  )

  for (const scenario of ["index only", "ignored", "different case"]) {
    it.live(`leaves a path in the way of a restored file alone (${scenario})`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* apply(true, "arena-feature")
        yield* promote
        if (scenario === "different case") {
          if ((yield* sh(root, "git config --bool core.ignoreCase")) !== "true") return
          yield* write(`${root}/Gone.txt`, "later\n")
        } else {
          yield* Effect.promise(() => fs.mkdir(`${root}/gone.txt`))
          yield* write(`${root}/gone.txt/local.txt`, "later\n")
          if (scenario === "index only") {
            yield* sh(root, "git add gone.txt/local.txt")
            yield* Effect.promise(() => fs.unlink(`${root}/gone.txt/local.txt`))
            expect(yield* sh(root, "git show :gone.txt/local.txt")).toBe("later")
          } else {
            yield* Effect.promise(() => fs.appendFile(`${root}/.git/info/exclude`, "\nlocal.txt\n"))
            expect(yield* sh(root, "git check-ignore gone.txt/local.txt")).toBe("gone.txt/local.txt")
          }
        }
        const before = yield* sh(root, "git symbolic-ref HEAD && git show-ref && git ls-files --stage")
        const refused = yield* restore.pipe(Effect.flip)
        expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
        expect(refused.message.toLowerCase()).toContain("gone.txt")
        expect(yield* sh(root, "git symbolic-ref HEAD && git show-ref && git ls-files --stage")).toBe(before)
        expect(yield* read(`${root}/winner.txt`)).toBe("winner\n")
        if (scenario === "different case") expect(yield* read(`${root}/Gone.txt`)).toBe("later\n")
        if (scenario === "ignored") expect(yield* read(`${root}/gone.txt/local.txt`)).toBe("later\n")
      }),
    )
  }

  it.live("a refused initial record leaves no half-written safety snapshot", () =>
    Effect.gen(function* () {
      const { root, promote, restore } = yield* apply()
      const hook = `${root}/.git/hooks/reference-transaction`
      yield* write(hook, "#!/bin/sh\n[ \"$1\" = prepared ] || exit 0\n! grep -q -- '-applied-index$'\n")
      yield* Effect.promise(() => fs.chmod(hook, 0o755))
      expect(Exit.isFailure(yield* promote.pipe(Effect.exit))).toBe(true)
      yield* Effect.promise(() => fs.rm(hook))
      expect(yield* refs(root)).toBe("")
      expect(yield* restore).toBe(false)
      expect(yield* read(`${root}/notes.txt`)).toBe("notes\n")
    }),
  )

  for (const suffix of ["-applied-index", "-applied", "-index", ""]) {
    it.live(`refuses an incomplete apply record without ${safetyRef}${suffix}`, () =>
      Effect.gen(function* () {
        const { root, promote, restore } = yield* apply(true)
        yield* promote
        yield* sh(root, `git update-ref -d ${safetyRef}${suffix}`)
        yield* sh(
          root,
          "echo staged > notes.txt && git add notes.txt && echo later > notes.txt && echo new > later.txt",
        )
        const before = yield* sh(root, "git show-ref && git ls-files --stage")
        const refused = yield* restore.pipe(Effect.flip)
        expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
        expect(refused.message).toContain(`${safetyRef}${suffix}`)
        expect(yield* sh(root, "git show-ref && git ls-files --stage")).toBe(before)
        expect(yield* sh(root, "cat notes.txt later.txt winner.txt")).toBe("later\nnew\nwinner")
      }),
    )
  }

  // A merge since the quit stopped on a conflict. Its index cannot be read as a tree, and the merge is
  // the developer's, so nothing is written and the restore names the file instead of failing.
  it.live("leaves a merge stopped on a conflict since as it is", () =>
    Effect.gen(function* () {
      const { root, branch, promote, restore } = yield* apply()
      yield* promote
      yield* sh(
        root,
        `git switch -q -c side && echo side > gone.txt && git commit -q -m side -- gone.txt && git switch -q ${branch} && echo mine > gone.txt && git commit -q -m mine -- gone.txt && git merge -q side`,
      )
      expect(yield* sh(root, "git diff --name-only --diff-filter=U")).toBe("gone.txt")
      const status = yield* sh(root, "git status --short")
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain("a merge left conflicts in gone.txt")
      expect(yield* sh(root, "git status --short")).toBe(status)
      expect(yield* exists(`${root}/winner.txt`)).toBe(true)
      expect(yield* refs(root)).toContain(`${safetyRef}-applied`)
    }),
  )

  // The refusal reaches the developer as a toast and on the battle card, so a long list is cut short.
  it.live("names the first five files and counts the rest", () =>
    Effect.gen(function* () {
      const { root, branch, promote, restore } = yield* apply()
      yield* promote
      const files = ["c1", "c2", "c3", "c4", "c5", "c6"]
      yield* sh(
        root,
        `git switch -q -c side && for f in ${files.join(" ")}; do echo side > $f; done && git add ${files.join(" ")} && git commit -q -m side && git switch -q ${branch} && for f in ${files.join(" ")}; do echo mine > $f; done && git add ${files.join(" ")} && git commit -q -m mine && git merge -q side`,
      )
      const refused = yield* restore.pipe(Effect.flip)
      expect(refused).toBeInstanceOf(PublicEditsAtRiskError)
      expect(refused.message).toContain("a merge left conflicts in c1, c2, c3, c4, c5, and 1 more after that")
      expect((refused as PublicEditsAtRiskError).paths).toEqual(files)
    }),
  )
})
