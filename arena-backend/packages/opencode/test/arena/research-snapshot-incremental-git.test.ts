import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { exportTreeArchive } from "../../src/arena/research-snapshot/archive"
import { makeGitDelta, rememberGit, type IncrementalCandidate } from "../../src/arena/research-snapshot/incremental-git"
import type { SnapshotJob } from "../../src/arena/research-snapshot/jobs"
import { exportSidePatch } from "../../src/arena/research-snapshot/patch"
import { freezeRepository, verifyRepoBundle } from "../../src/arena/research-snapshot/repo-bundle"

const limits = { maxArchiveBytes: 8_000_000, maxFiles: 1000, maxPatchBytes: 8_000_000, deniedPaths: [".env", ".env.*"] }
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

// If the private control-plane checkout is available, also pass the actual emitted bytes to its v1 restore path.
const cloud = process.env.AGENT_DUEL_GIT_READER_CHECKOUT
const readers = cloud ? path.join(cloud, "packages/control-plane/src/research-snapshots") : undefined

for (const format of ["sha1", "sha256"] as const) {
  test(
    "incremental " + format + " base, winner, edits and rewritten history",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "incremental-git-test-"))
      const root = path.join(directory, "repo")
      const repository = { root }
      const cacheDirectory = path.join(directory, "cache")
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "test@localhost",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "test@localhost",
          },
        })
          .toString()
          .trim()
      const commit = (message: string) => {
        git("add", "-A")
        git("commit", "-qm", message)
        return git("rev-parse", "HEAD")
      }
      const treeOf = (ref: string) => git("rev-parse", ref + "^{tree}")
      const job = (kind: "base" | "side" | "repo", tree: string, turnID = "new", meta: object = {}) =>
        ({
          kind,
          projectRoot: root,
          projectID: "project",
          chatID: "chat",
          turnID,
          baseTree: tree,
          engine: JSON.stringify({ turnID }),
          stagedMeta: JSON.stringify(meta),
        }) as SnapshotJob
      const candidate = (kind: IncrementalCandidate["kind"], tree?: string): IncrementalCandidate => ({
        id: digest(kind),
        kind,
        chatID: "chat",
        turnID: "old",
        tree,
        sha256: digest("stored-" + kind),
        depth: 0,
      })
      const base = (tree: string, name: string) =>
        exportTreeArchive({
          repository,
          tree,
          engine: { turnID: name },
          limits,
          destination: path.join(directory, name + ".tar.zst"),
        })
      const history = async (name: string) => {
        const source = path.join(directory, name + "-source")
        await mkdir(path.join(directory, name + "-scratch"))
        await freezeRepository({ repository, destination: source, now: new Date(0).toISOString() })
        return verifyRepoBundle({
          source,
          scratch: path.join(directory, name + "-scratch"),
          destination: path.join(directory, name + ".bundle"),
          limits,
        })
      }
      type Dep = { id: string; kind: string; path: string; tree?: string; basePath?: string }
      const restore = async (kind: "base" | "repo", deltaPath: string, dep: Dep) => {
        const output = deltaPath + ".restored"
        const { restoreGitDelta } = await import(path.join(readers!, "incremental-git-reader.ts"))
        await restoreGitDelta({ kind, deltaPath, output, dependencies: [dep], temporaryDirectory: directory })
        return output
      }
      const checkBase = async (deltaPath: string, dep: Dep, expected: string) => {
        if (!readers) return
        const full = await restore("base", deltaPath, dep)
        const { inspectArchive } = await import(path.join(readers, "archive-reader.ts"))
        const result = await inspectArchive(full)
        expect(result.tree).toBe(expected)
        expect(result.meta.engine.turnID).toBe("new")
        const bytes = Buffer.from(Bun.zstdDecompressSync(await readFile(full)))
        for (const heldOut of ["LOCAL-ENV-FIXTURE", "LOSING-ANSWER-FIXTURE", "CURRENT-ANSWER-FIXTURE"])
          expect(bytes.includes(Buffer.from(heldOut))).toBe(false)
        await expect(restore("base", deltaPath, { ...dep, id: digest("wrong") })).rejects.toThrow()
      }
      try {
        await mkdir(root)
        git("init", "-q", "-b", "main", "--object-format=" + format)
        await writeFile(path.join(root, "unchanged"), randomBytes(120_000))
        await writeFile(path.join(root, ".env.fixture"), "LOCAL-ENV-FIXTURE")
        const start = commit("start")
        const from = await base(treeOf(start), "start")
        const prior = candidate("base", from.diagnostics.retainedBaseTree)
        const same = path.join(directory, "same")
        const opts = {
          job: job("base", treeOf(start)),
          fullPath: from.path,
          fullMeta: { ...from.diagnostics },
          output: same,
          candidates: [prior],
          limits,
          cacheDirectory,
        }
        expect(await makeGitDelta(opts)).toEqual({ dependencies: [prior.id] })
        expect((await stat(same)).size).toBeLessThan(from.bytes)
        await checkBase(same, { ...prior, path: from.path }, prior.tree!)
        for (const bad of [
          { ...prior, chatID: "other" },
          { ...prior, turnID: "new" },
          { ...prior, depth: 16 },
        ]) {
          expect(await makeGitDelta({ ...opts, output: same + "-refused", candidates: [bad] })).toBeUndefined()
        }
        await writeFile(path.join(directory, "small"), "x")
        expect(
          await makeGitDelta({ ...opts, fullPath: path.join(directory, "small"), output: same + "-big" }),
        ).toBeUndefined()

        git("checkout", "-qb", "agent-duel/loser")
        await writeFile(path.join(root, "losing-answer"), "LOSING-ANSWER-FIXTURE")
        const loser = commit("loser")
        git("checkout", "-q", "main")
        await writeFile(path.join(root, "message"), "prior winner\n")
        const winner = commit("winner")
        git("tag", "-a", "old-winner", "-m", "old annotation")
        const before = await history("before")
        const oldRepo = { ...candidate("repo"), sha256: before.sha256 }
        await rememberGit({
          job: { ...job("repo", treeOf(winner), "old", before.diagnostics), stagedSha256: before.sha256 },
          fullPath: before.path,
          objectID: oldRepo.id,
          cacheDirectory,
        })
        const previous = await base(treeOf(winner), "winning-start")
        const winning = candidate("side", previous.diagnostics.retainedBaseTree)
        const side = await exportSidePatch({
          repository,
          baseTree: treeOf(start),
          endTree: treeOf(winner),
          limits,
          destination: path.join(directory, "winner.patch"),
        })
        await rememberGit({
          job: { ...job("side", treeOf(start), "old", side.summary), endTree: treeOf(winner) },
          fullPath: side.path,
          objectID: winning.id,
          cacheDirectory,
        })
        const dep = { ...winning, path: side.path, basePath: from.path }
        const winnerOpts = {
          ...opts,
          job: job("base", treeOf(winner)),
          fullMeta: { ...previous.diagnostics },
          fullPath: previous.path,
          candidates: [winning],
          output: same + "-winner",
        }
        expect(await makeGitDelta(winnerOpts)).toEqual({ dependencies: [winning.id] })
        await checkBase(winnerOpts.output, dep, winning.tree!)

        git("checkout", "-q", "-b", "agent-duel/current")
        await writeFile(path.join(root, "current-answer"), "CURRENT-ANSWER-FIXTURE")
        const current = commit("current")
        git("checkout", "-q", "main")
        await writeFile(path.join(root, "message"), "user edits before battle\n")
        const edited = commit("edit")
        const after = await base(treeOf(edited), "edited")
        const patchOpts = {
          ...winnerOpts,
          job: job("base", treeOf(edited)),
          fullPath: after.path,
          fullMeta: { ...after.diagnostics },
          output: same + "-edit",
        }
        expect(await makeGitDelta(patchOpts)).toEqual({ dependencies: [winning.id] })
        await checkBase(patchOpts.output, dep, after.diagnostics.retainedBaseTree!)

        // Rewrite the only public branch and remove a tag. Neither the old tip nor any contestant ref belongs in the new bundle.
        git("checkout", "-q", "--detach", start)
        await writeFile(path.join(root, "rewritten"), "new public history")
        commit("replacement")
        git("branch", "-f", "main", "HEAD")
        git("tag", "-d", "old-winner")
        git("tag", "-a", "replacement", "-m", "replacement annotation")
        const next = await history("next")
        const derived = path.join(directory, "history.delta")
        const repoOpts = {
          ...opts,
          job: job("repo", treeOf("HEAD")),
          fullPath: next.path,
          fullMeta: { ...next.diagnostics },
          output: derived,
          candidates: [oldRepo],
        }
        expect(await makeGitDelta(repoOpts)).toEqual({ dependencies: [oldRepo.id] })
        expect((await stat(derived)).size).toBeLessThan(next.bytes)
        if (readers) {
          const bundle = await restore("repo", derived, { ...oldRepo, path: before.path })
          expect(git("bundle", "list-heads", bundle)).toBe(git("bundle", "list-heads", next.path))
          const mirror = path.join(directory, "restored.git")
          git("clone", "-q", "--mirror", bundle, mirror)
          const stored = git(
            "--git-dir",
            mirror,
            "cat-file",
            "--batch-all-objects",
            "--batch-check=%(objectname)",
          ).split("\n")
          for (const object of [
            git("rev-parse", loser + ":losing-answer"),
            git("rev-parse", current + ":current-answer"),
            git("rev-parse", start + ":.env.fixture"),
            git("rev-parse", winner + ":message"),
          ])
            expect(stored).not.toContain(object)
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    45_000,
  )
}
