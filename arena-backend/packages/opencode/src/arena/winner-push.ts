import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, open, writeFile, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { constants } from "node:fs"
import { tmpdir } from "node:os"
import { Effect } from "effect"
import { redactGitText } from "./research-snapshot/environment"
import { Git } from "@/git"
import { ShellSelect } from "@opencode/core/shell/select"
import { buildWindowsGitLauncher } from "./engine-runtime/windows-git-launcher"
import bashInit from "./engine-runtime/git-bash-env.txt"
import ghScript from "./engine-runtime/contestant-gh.txt"
import script from "./engine-runtime/contestant-git.txt"

export type PushAction = { args: string[]; branches: string[] }
export type RequestedPr = { head: string; base?: string; draft?: boolean; title?: string; body?: string }
export type PushProposal = { id: string; branch: string; branches?: string[]; commit: string; origin: string; actions?: PushAction[]; pullRequest?: RequestedPr }
export type PublishOffer = Pick<PushProposal, "id" | "commit" | "branch" | "branches" | "pullRequest">
export function winnerPublishOffer(proposal: PushProposal | null | undefined, appliedHead: string): PublishOffer | undefined {
  if (!proposal || proposal.commit !== appliedHead) return
  const { id, branch, branches, commit, pullRequest } = proposal
  return { id, branch, branches, commit, pullRequest }
}

export type PushOutcome = { branch: string; branches?: string[]; state: "published" | "failed" | "unknown"; reason?: string; pullRequestUrl?: string }

// The shim belongs to the engine. Only the receipt lives in a contestant-writable directory.
declare const ARENA_BUNDLED_GIT_LAUNCHER: string
let shim: Promise<string> | undefined
async function installShim() {
  const windows = process.platform === "win32"
  if (windows && typeof ARENA_BUNDLED_GIT_LAUNCHER === "string") {
    return path.join(path.dirname(process.execPath), ARENA_BUNDLED_GIT_LAUNCHER)
  }
  // Source builds run their launcher from the checkout. Installed apps run their shipped copy.
  const parent = windows ? path.resolve(import.meta.dirname, "../../node_modules/.cache") : tmpdir()
  if (windows) await mkdir(parent, { recursive: true })
  const bin = await mkdtemp(path.join(parent, "arena-git-"))
  if (windows) {
    const exe = path.join(bin, "git.exe")
    await buildWindowsGitLauncher(exe)
    await copyFile(exe, path.join(bin, "gh.exe"))
    await writeFile(path.join(bin, "contestant-gh.sh"), ghScript)
    await writeFile(path.join(bin, "contestant-git.sh"), script)
    await writeFile(path.join(bin, "bash-env"), bashInit)
  } else {
    await writeFile(path.join(bin, "gh"), ghScript, { mode: 0o700 })
    await writeFile(path.join(bin, "git"), script, { mode: 0o700 })
  }
  return bin
}

export async function contestantGitEnvironment(tmp: string, worktree: string, env: NodeJS.ProcessEnv = process.env) {
  // Nested engines can inherit another contestant's shim. Only delegate to a real Git.
  const basePath = (env.PATH ?? env.Path ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => !/^arena-git-(?:tools|[A-Za-z0-9]{6})$/.test(path.basename(entry)))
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
    /^arena-git-(?:tools|[A-Za-z0-9]{6})$/.test(path.basename(path.dirname(env.BASH_ENV)))
      ? env.ARENA_USER_BASH_ENV
      : env.BASH_ENV
  return {
    PATH: [bin, basePath].join(path.delimiter),
    ...(bash ? { ARENA_GIT_BASH: bash, BASH_ENV: startup, ARENA_USER_BASH_ENV: inheritedStartup ?? "" } : {}),
    ARENA_REAL_GIT: shellPath(git),
    ARENA_REAL_GH: shellPath(Bun.which(windows ? "gh.exe" : "gh", { PATH: basePath }) ?? ""),
    ARENA_PUSH_RECEIPT: shellPath(path.join(tmp, "origin-pushes")),
    ARENA_PUSH_WORKTREE: shellPath(await realpath(worktree).catch(() => worktree)),
  }
}

export const originTarget = Effect.fn("Arena.originTarget")(function* (cwd: string) {
  const git = yield* Git.Service
  const result = yield* git.run(["remote", "get-url", "--push", "--all", "origin"], { cwd })
  const url = result.text().trim()
  if (result.exitCode !== 0 || !url || /[\r\n]/.test(url)) return
  const slug =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      url,
    )
  return {
    github: slug ? { owner: slug[1], repo: slug[2] } : undefined,
    fingerprint: createHash("sha256").update(url).digest("hex"),
  }
})

// Read only regular bounded receipts from this contestant. Never run a recorded command.
async function readReceipt(filePath: string, limit: number) {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => undefined)
  if (!file) return ""
  try {
    if (!(await file.stat()).isFile()) return ""
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    return bytesRead < limit ? buffer.toString("utf8", 0, bytesRead) : ""
  } finally {
    await file.close()
  }
}

export const requestedWinnerPr = Effect.fn("Arena.requestedWinnerPr")(function* (cwd: string, tmp: string, proposal: PushProposal) {
  const receipt = yield* Effect.promise(() => readReceipt(path.join(tmp, "origin-pushes.pr"), 65536).catch(() => ""))
  if (!receipt.endsWith("\0")) return
  const [tip, branch, repoOverride, ...argv] = receipt.slice(0, -1).split("\0")
  if (tip !== proposal.commit) return
  const target = yield* originTarget(cwd)
  if (!target?.github || target.fingerprint !== proposal.origin) return
  const slug = target.github.owner + "/" + target.github.repo
  let repo = repoOverride
  const pr: RequestedPr = { head: branch }
  const command: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...inline] = argv[i].split("=")
    const value = () => inline.length ? inline.join("=") : argv[++i]
    switch (flag) {
      case "pr": case "create": command.push(flag); break
      case "new": command.push("create"); break
      case "-R": case "--repo": repo = value(); break
      case "-H": case "--head": pr.head = value(); break
      case "-B": case "--base": pr.base = value(); break
      case "-t": case "--title": pr.title = value(); break
      case "-b": case "--body": pr.body = value(); break
      case "-d": case "--draft": pr.draft = true; break
      case "--fill": break
      default: return
    }
    if (i >= argv.length) return
  }
  if (command.join(" ") !== "pr create" || (repo && repo.toLowerCase() !== slug.toLowerCase())) return
  if (!(proposal.branches ?? [proposal.branch]).includes(pr.head)) return
  const git = yield* Git.Service
  if (pr.base === undefined) {
    const base = yield* git.run(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd })
    if (base.exitCode === 0) pr.base = base.text().trim().replace(/^refs\/remotes\/origin\//, "")
  }
  if (pr.base !== undefined && (pr.base === pr.head || (yield* git.run(["check-ref-format", "refs/heads/" + pr.base], { cwd })).exitCode !== 0)) return
  if (!pr.title) {
    const subject = yield* git.run(["show", "-s", "--format=%s", proposal.commit], { cwd })
    pr.title = subject.text().trim() || pr.head
  }
  return pr
})

export function clearPushReceipt(tmp: string) {
  return Promise.all(["origin-pushes", "origin-pushes.pr"].map(file => rm(path.join(tmp, file), { force: true })))
}

export const readPushProposal = Effect.fn("Arena.readPushProposal")(function* (
  tmp: string,
  worktree: string,
  head: string,
) {
  const contents = yield* Effect.promise(() => readReceipt(path.join(tmp, "origin-pushes"), 8192).catch(() => ""))
  // Retried pushes to one destination supersede the previous tip. Only the winning
  // commit can be sent, even if an earlier version was intended for another branch.
  const latest = new Map<string, string>()
  const requests: { tip: string; action: PushAction }[] = []
  for (const line of contents.trimEnd().split("\n")) {
    const [resolved, command, ...args] = line.split("\t")
    const [tip, ...branches] = resolved.split(" ")
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip) || !branches.length || branches.some(name => !name)) return null
    if (command !== undefined && command !== "push") return null
    // Older receipts held one resolved destination per line.
    const action = { args: command ? args : ["origin", ...branches.map(name => `HEAD:refs/heads/${name}`)], branches }
    requests.push({ tip, action })
    for (const name of branches) latest.set(name, tip)
  }
  const actions = requests
    .filter(({ tip, action }) => tip === head && action.branches.every(name => latest.get(name) === head))
    .map(({ action }) => action)
  const branches = [...new Set(actions.flatMap(action => action.branches))]
  const branch = branches[0]
  if (!branch) return null
  const git = yield* Git.Service
  for (const name of branches) {
    if ((yield* git.run(["check-ref-format", `refs/heads/${name}`], { cwd: worktree })).exitCode !== 0) return null
  }
  const origin = yield* git.run(["config", "--get", "arena.originPushFingerprint"], { cwd: worktree })
  const fingerprint = origin.text().trim()
  return /^[0-9a-f]{64}$/.test(fingerprint) ? { id: randomUUID(), actions, branch, ...(branches.length > 1 ? { branches } : {}), commit: head, origin: fingerprint } : null
})

const pushWinnerCommit = Effect.fn("Arena.pushWinnerCommit")(function* (
  cwd: string,
  proposal: PushProposal,
  appliedHead: string,
  reconcile = false,
) {
  const destination = { branch: proposal.branch, ...(proposal.branches ? { branches: proposal.branches } : {}) }
  const branches = proposal.branches ?? [proposal.branch]
  const failed: PushOutcome = { ...destination, state: "failed" }
  if (proposal.commit !== appliedHead) return { ...failed, reason: "The applied commit differs from the requested commit." }
  const git = yield* Git.Service
  const target = yield* originTarget(cwd)
  if (target?.fingerprint !== proposal.origin) return { ...failed, reason: "The origin has changed." }
  if (reconcile) {
    const refs = branches.map(branch => "refs/heads/" + branch)
    const remote = yield* git.run(["ls-remote", "--refs", "--", "origin", ...refs], { cwd, env: { GIT_TERMINAL_PROMPT: "0" } })
    if (remote.exitCode !== 0) return { ...destination, state: "unknown" as const, reason: "Could not verify the remote branches." }
    const lines = new Set(remote.text().trim().split(/\r?\n/))
    if (refs.every(ref => lines.has(proposal.commit + "\t" + ref))) return { ...destination, state: "published" as const }
  }
  const head = yield* git.run(["rev-parse", "--verify", "HEAD"], { cwd })
  if (head.exitCode !== 0 || head.text().trim() !== proposal.commit) return { ...failed, reason: "The local checkout has moved since the vote." }
  // Use the named remote so Git runs the developer’s pre-push hook with origin and updates
  // its configured tracking ref. Pin the source so a later checkout cannot change what is sent.
  const pushed = yield* git.run(
    [
      "-c",
      "remote.origin.mirror=false",
      "push",
      ...(branches.length > 1 ? ["--atomic"] : []),
      "--no-force",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      "origin",
      ...branches.map(branch => `${proposal.commit}:refs/heads/${branch}`),
    ],
    { cwd, env: { GIT_TERMINAL_PROMPT: "0" } },
  )
  if (pushed.exitCode === 0) return { ...destination, state: "published" as const }
  // A transport error can arrive after the server has accepted the update.
  const stderr = pushed.stderr.toString("utf8").trim()
  const reason = redactGitText(stderr) || "Git could not confirm the push."
  const rejected = /\[(?:remote )?rejected\]/.test(stderr)
  return { ...destination, state: rejected ? "failed" as const : "unknown" as const, reason }
})

export function publishWinner(cwd: string, proposal: PushProposal, appliedHead: string, reconcile = false, timeoutMs = 60_000) {
  return pushWinnerCommit(cwd, proposal, appliedHead, reconcile).pipe(
    Effect.timeout(timeoutMs),
    Effect.catchCause(() => Effect.succeed<PushOutcome>({
      branch: proposal.branch, branches: proposal.branches, state: "unknown",
      reason: "Git did not confirm the push. Run actions again to check the remote.",
    })),
  )
}

const runCli = promisify(execFile)

/** PR creation never pushes. Resolve the base on GitHub and check the published head again on retry. */
export const createWinnerPullRequest = Effect.fn("Arena.createWinnerPullRequest")(function* (
  cwd: string,
  proposal: PushProposal,
) {
  const target = yield* originTarget(cwd)
  if (!target?.github || target.fingerprint !== proposal.origin) {
    return yield* Effect.fail(new Error("The published origin has changed."))
  }
  const pr = proposal.pullRequest
  if (!pr) return yield* Effect.fail(new Error("No pull request was requested."))
  const { owner, repo } = target.github
  const git = yield* Git.Service
  const title = (yield* git.run(["show", "-s", "--format=%s", proposal.commit], { cwd })).text().trim()
  return yield* Effect.tryPromise({
    try: async () => {
      const api = async (...args: string[]) =>
        (
          await runCli("gh", ["api", "--hostname", "github.com", ...args], {
            cwd,
            timeout: 15000,
            windowsHide: true,
            env: { ...process.env, GH_PROMPT_DISABLED: "1" },
          })
        ).stdout.trim()
      return await getOrCreatePublishedPr({ owner, repo, branch: pr.head, commit: proposal.commit, title: pr.title ?? title, base: pr.base, draft: pr.draft, body: pr.body }, api)
    },
    catch: (error) =>
      new Error(
        `Branch pushed. Could not open the pull request. ${error instanceof Error && "code" in error ? (error.code === "ENOENT" ? "Install the GitHub CLI to continue." : "Check GitHub CLI access and try again.") : String(error)}`,
      ),
  })
})

export async function getOrCreatePublishedPr(
  {
    owner,
    repo,
    branch,
    commit,
    title, base: requestedBase, draft, body,
  }: { owner: string; repo: string; branch: string; commit: string; title: string; base?: string; draft?: boolean; body?: string },
  api: (...args: string[]) => Promise<string>,
) {
  const endpoint = `repos/${owner}/${repo}`
  const base = requestedBase ?? await api(endpoint, "--jq", ".default_branch")
  if (base === branch) throw new Error("The published branch is the repository’s default branch.")
  const sha = await api(`${endpoint}/branches/${encodeURIComponent(branch)}`, "--jq", ".commit.sha")
  if (sha !== commit) throw new Error("The published branch has changed.")
  const pulls = endpoint + "/pulls"
  const find = () =>
    api(pulls, "--method", "GET", "-f", `head=${owner}:${branch}`, "-f", `base=${base}`, "--jq", ".[0].number // empty")
  let number = await find()
  if (!number) {
    try {
      number = await api(
        pulls,
        "--method",
        "POST",
        "-f",
        `head=${branch}`,
        "-f",
        `base=${base}`,
        "-f",
        `title=${title || branch}`,
        ...(body === undefined ? [] : ["-f", `body=${body}`]),
        ...(draft ? ["-F", "draft=true"] : []),
        "--jq",
        ".number",
      )
    } catch (error) {
      number = await find()
      if (!number) throw error
    }
  }
  if (!/^[1-9]\d*$/.test(number)) throw new Error("GitHub returned an invalid pull request number.")
  return `https://github.com/${owner}/${repo}/pull/${number}`
}
