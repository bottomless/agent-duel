import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdtemp, open, writeFile, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { constants } from "node:fs"
import { tmpdir } from "node:os"
import { Effect } from "effect"
import { Git } from "@/git"
import { ShellSelect } from "@opencode/core/shell/select"
import { buildWindowsGitLauncher } from "./engine-runtime/windows-git-launcher"
import bashInit from "./engine-runtime/git-bash-env.txt"
import script from "./engine-runtime/contestant-git.txt"

export type PushProposal = { id: string; branch: string; commit: string; origin: string }
export type PushOutcome = { branch: string; state: "published" | "failed" }

// The shim belongs to the engine. Only the receipt lives in a contestant-writable directory.
declare const ARENA_BUNDLED_GIT_LAUNCHER: string
let shim: Promise<string> | undefined
async function installShim() {
  const bin = await mkdtemp(path.join(tmpdir(), "arena-git-"))
  if (process.platform === "win32") {
    const exe = path.join(bin, "git.exe")
    if (typeof ARENA_BUNDLED_GIT_LAUNCHER === "string") {
      await copyFile(path.join(path.dirname(process.execPath), ARENA_BUNDLED_GIT_LAUNCHER), exe)
    } else {
      await buildWindowsGitLauncher(exe)
    }
    await writeFile(path.join(bin, "contestant-git.sh"), script)
    await writeFile(path.join(bin, "bash-env"), bashInit)
  } else {
    await writeFile(path.join(bin, "git"), script, { mode: 0o700 })
  }
  return bin
}

export async function contestantGitEnvironment(tmp: string, worktree: string, env: NodeJS.ProcessEnv = process.env) {
  // Nested engines can inherit another contestant's shim. Only delegate to a real Git.
  const basePath = (env.PATH ?? env.Path ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => !/^arena-git-[A-Za-z0-9]{6}$/.test(path.basename(entry)))
    .join(path.delimiter)
  if (!basePath) return {}
  const windows = process.platform === "win32"
  const git = Bun.which(windows ? "git.exe" : "git", { PATH: basePath })
  if (!git) return {}
  const bash = windows ? ShellSelect.gitbash({ gitbash: process.env.OPENCODE_GIT_BASH_PATH }, basePath) : undefined
  if (windows && !bash) return {}
  const bin = await (shim ??= installShim().catch((error) => {
    shim = undefined
    throw error
  }))
  const shellPath = (file: string) => file.split(path.sep).join("/")
  const startup = shellPath(path.join(bin, "bash-env"))
  const inheritedStartup =
    env.BASH_ENV &&
    path.basename(env.BASH_ENV) === "bash-env" &&
    /^arena-git-[A-Za-z0-9]{6}$/.test(path.basename(path.dirname(env.BASH_ENV)))
      ? env.ARENA_USER_BASH_ENV
      : env.BASH_ENV
  return {
    PATH: [bin, basePath].join(path.delimiter),
    ...(bash ? { ARENA_GIT_BASH: bash, BASH_ENV: startup, ARENA_USER_BASH_ENV: inheritedStartup ?? "" } : {}),
    ARENA_REAL_GIT: shellPath(git),
    ARENA_PUSH_RECEIPT: shellPath(path.join(tmp, "origin-pushes")),
    ARENA_PUSH_WORKTREE: shellPath(await realpath(worktree).catch(() => worktree)),
  }
}

export const originTarget = Effect.fn("Arena.originTarget")(function* (cwd: string) {
  const git = yield* Git.Service
  const result = yield* git.run(["remote", "get-url", "--push", "--all", "origin"], { cwd })
  const url = result.text().trim()
  if (result.exitCode !== 0 || !url || /[\r\n]/.test(url)) return
  return { fingerprint: createHash("sha256").update(url).digest("hex") }
})

export function clearPushReceipt(tmp: string) {
  return rm(path.join(tmp, "origin-pushes"), { force: true })
}

export const readPushProposal = Effect.fn("Arena.readPushProposal")(function* (
  tmp: string,
  worktree: string,
  head: string,
) {
  const contents = yield* Effect.tryPromise(async () => {
    const file = await open(
      path.join(tmp, "origin-pushes"),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    ).catch(() => undefined)
    if (!file) return ""
    try {
      if (!(await file.stat()).isFile()) return ""
      const buffer = Buffer.alloc(8192)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      return bytesRead < buffer.length ? buffer.toString("utf8", 0, bytesRead) : ""
    } finally {
      await file.close()
    }
  }).pipe(Effect.orElseSucceed(() => ""))
  const attempts = contents.trimEnd().split("\n")
  const last = attempts.at(-1)?.match(/^([0-9a-f]{40}|[0-9a-f]{64}) ([^ ]+)$/)
  if (!last || last[1] !== head) return null
  const [, commit, branch] = last
  // A later commit may supersede an earlier one on the same destination. Multiple
  // destinations do not describe one publication the voter can authorize.
  if (!attempts.every((line) => line.slice(line.indexOf(" ") + 1) === branch)) return null
  const git = yield* Git.Service
  if ((yield* git.run(["check-ref-format", `refs/heads/${branch}`], { cwd: worktree })).exitCode !== 0) return null
  const origin = yield* git.run(["config", "--get", "arena.originPushFingerprint"], { cwd: worktree })
  const fingerprint = origin.text().trim()
  return /^[0-9a-f]{64}$/.test(fingerprint) ? { id: randomUUID(), branch, commit, origin: fingerprint } : null
})

/** Only display destinations the voter already knows. A new, contestant-named branch can
 * disclose the contestant's identity before the vote. */
export const knownPushDestination = Effect.fn("Arena.knownPushDestination")(function* (
  cwd: string,
  prompt: string,
  branch: string,
) {
  const names = new Set([branch, `origin/${branch}`, `refs/heads/${branch}`])
  if (prompt.split(/[\s`'":,;()]+/).some((word) => names.has(word.replace(/[.!?]$/, "")))) return true
  const git = yield* Git.Service
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if ((yield* git.run(["show-ref", "--verify", "--quiet", ref], { cwd })).exitCode === 0) return true
  }
  return false
})

export const publishWinner = Effect.fn("Arena.publishWinner")(function* (
  cwd: string,
  proposal: PushProposal,
  appliedHead: string,
) {
  const failed: PushOutcome = { branch: proposal.branch, state: "failed" }
  if (proposal.commit !== appliedHead) return failed
  const git = yield* Git.Service
  const target = yield* originTarget(cwd)
  if (target?.fingerprint !== proposal.origin) return failed
  const head = yield* git.run(["rev-parse", "--verify", "HEAD"], { cwd })
  if (head.exitCode !== 0 || head.text().trim() !== proposal.commit) return failed
  // Use the named remote so Git runs the developer’s pre-push hook with origin and updates
  // its configured tracking ref. Pin the source so a later checkout cannot change what is sent.
  const pushed = yield* git.run(
    [
      "-c",
      "remote.origin.mirror=false",
      "push",
      "--no-force",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      "origin",
      `${proposal.commit}:refs/heads/${proposal.branch}`,
    ],
    { cwd, env: { GIT_TERMINAL_PROMPT: "0" } },
  )
  return pushed.exitCode === 0 ? { branch: proposal.branch, state: "published" as const } : failed
})
