import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, open, writeFile, realpath } from "node:fs/promises"
import path from "node:path"
import { constants } from "node:fs"
import { tmpdir } from "node:os"
import { Effect } from "effect"
import { Git } from "@/git"
import script from "./engine-runtime/contestant-git.txt"

export type PushProposal = { id: string; branch: string; commit: string; origin: string }
export type PushOutcome = { branch: string; state: "published" | "failed" }

// The shim belongs to the engine. Only the receipt lives in a contestant-writable directory.
let shim: Promise<string> | undefined
async function installShim() {
  const bin = await mkdtemp(path.join(tmpdir(), "arena-git-"))
  await writeFile(path.join(bin, "git"), script, { mode: 0o700 })
  return bin
}

export async function contestantGitEnvironment(tmp: string, worktree: string, searchPath: string | undefined) {
  if (process.platform === "win32") return {}
  const git = Bun.which("git", { PATH: searchPath })
  if (!git) return {}
  const bin = await (shim ??= installShim().catch((error) => {
    shim = undefined
    throw error
  }))
  return {
    PATH: [bin, searchPath].filter(Boolean).join(path.delimiter),
    ARENA_REAL_GIT: git,
    ARENA_PUSH_RECEIPT: path.join(tmp, "origin-pushes"),
    ARENA_PUSH_WORKTREE: await realpath(worktree).catch(() => worktree),
  }
}

export const originTarget = Effect.fn("Arena.originTarget")(function* (cwd: string) {
  const git = yield* Git.Service
  const result = yield* git.run(["remote", "get-url", "--push", "--all", "origin"], { cwd })
  const url = result.text().trim()
  if (result.exitCode !== 0 || !url || /[\r\n]/.test(url)) return
  return { fingerprint: createHash("sha256").update(url).digest("hex") }
})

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
  const attempts = new Set(contents.trimEnd().split("\n").filter(Boolean))
  if (attempts.size !== 1) return null
  const [commit, branch, extra] = [...attempts][0].split(" ")
  if (extra !== undefined || !branch || commit !== head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return null
  const git = yield* Git.Service
  if ((yield* git.run(["check-ref-format", `refs/heads/${branch}`], { cwd: worktree })).exitCode !== 0) return null
  const origin = yield* git.run(["config", "--get", "arena.originPushFingerprint"], { cwd: worktree })
  const fingerprint = origin.text().trim()
  return /^[0-9a-f]{64}$/.test(fingerprint) ? { id: randomUUID(), branch, commit, origin: fingerprint } : null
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
