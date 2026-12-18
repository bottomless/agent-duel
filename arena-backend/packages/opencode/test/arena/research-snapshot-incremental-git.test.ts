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

test(
  "a history cut at one year goes up as a delta, also after the cut moves and rewrites every commit",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "incremental-git-shallow-"))
    const root = path.join(directory, "repo")
    const repository = { root }
    const cacheDirectory = path.join(directory, "cache")
    const run = (cwd: string, args: string[], date?: string) =>
      execFileSync("git", args, {
        cwd,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "test@localhost",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "test@localhost",
          ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
        },
      })
        .toString()
        .trim()
    const git = (...args: string[]) => run(root, args)
    const commit = async (file: string, contents: string | Buffer, date: string) => {
      await writeFile(path.join(root, file), contents)
      run(root, ["add", "-A"], date)
      run(root, ["commit", "-qm", file], date)
      return git("rev-parse", "HEAD")
    }
    const job = (turnID: string, meta: object = {}) =>
      ({
        kind: "repo",
        projectRoot: root,
        projectID: "project",
        chatID: "chat",
        turnID,
        baseTree: git("rev-parse", "HEAD^{tree}"),
        engine: JSON.stringify({ turnID }),
        stagedMeta: JSON.stringify(meta),
      }) as SnapshotJob
    const history = async (name: string, now: string) => {
      const source = path.join(directory, name + "-source")
      await mkdir(path.join(directory, name + "-scratch"))
      await freezeRepository({ repository, destination: source, now })
      return verifyRepoBundle({
        source,
        scratch: path.join(directory, name + "-scratch"),
        destination: path.join(directory, name + ".bundle"),
        limits,
      })
    }
    // Every object a bundle holds, read the way the restore reads it: boundaries first.
    const objectsOf = (bundle: string) => {
      const into = path.join(directory, "objects-" + digest(bundle).slice(0, 12))
      run(directory, ["init", "-q", "--bare", into])
      const markers = run(directory, ["bundle", "list-heads", bundle])
        .split("\n")
        .filter((line) => line.includes(" refs/agent-duel-shallow/"))
        .map((line) => line.slice(0, line.indexOf(" ")))
      if (markers.length) execFileSync("sh", ["-c", `printf '%s\\n' ${markers.join(" ")} > shallow`], { cwd: into })
      run(into, ["fetch", "-q", bundle, "+refs/*:refs/*", "^refs/agent-duel-shallow/*"])
      return new Set(run(into, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).split("\n"))
    }
    const remember = async (turnID: string, staged: Awaited<ReturnType<typeof history>>) => {
      const stored = { id: digest("repo-" + turnID), kind: "repo" as const, chatID: "chat", turnID, sha256: staged.sha256, depth: 0 }
      await rememberGit({
        job: { ...job(turnID, staged.diagnostics), stagedSha256: staged.sha256 },
        fullPath: staged.path,
        objectID: stored.id,
        cacheDirectory,
      })
      return stored
    }
    const delta = async (turnID: string, staged: Awaited<ReturnType<typeof history>>, donor: IncrementalCandidate) => {
      const output = path.join(directory, turnID + ".delta")
      const made = await makeGitDelta({
        job: job(turnID),
        fullPath: staged.path,
        fullMeta: { ...staged.diagnostics },
        output,
        candidates: [donor],
        limits,
        cacheDirectory,
      })
      expect(made).toEqual({ dependencies: [donor.id] })
      return output
    }
    // The control plane's rebuild holds what the full bundle holds: refs, boundaries and objects.
    const checkRebuild = async (output: string, donor: IncrementalCandidate, donorPath: string, full: string) => {
      if (!readers) return
      const rebuilt = output + ".restored"
      const { restoreGitDelta } = await import(path.join(readers, "incremental-git-reader.ts"))
      await restoreGitDelta({ kind: "repo", deltaPath: output, output: rebuilt, dependencies: [{ ...donor, path: donorPath }], temporaryDirectory: directory })
      expect(run(directory, ["bundle", "list-heads", rebuilt])).toBe(run(directory, ["bundle", "list-heads", full]))
      expect([...objectsOf(rebuilt)].sort()).toEqual([...objectsOf(full)].sort())
    }
    try {
      await mkdir(root)
      run(directory, ["init", "-q", "-b", "main", root])
      // Excluded from every commit, so every retained commit is rewritten.
      await writeFile(path.join(root, ".env.fixture"), "LOCAL-ENV-FIXTURE")
      await commit("ancient", "before the window\n", "2025-03-01T12:00:00Z")
      await commit("big", randomBytes(300_000), "2025-06-05T12:00:00Z")
      await commit("middle", "kept\n", "2025-08-01T12:00:00Z")
      await commit("recent", "kept\n", "2026-05-01T12:00:00Z")

      const first = await history("first", "2028-06-01T12:00:00Z")
      expect(first.diagnostics.historyCutoff).toBe("2025-05-01T12:00:00.000Z")
      expect(first.diagnostics.shallowCount).toBe(1)
      const firstDonor = await remember("first", first)

      // The winner's branch and commit, minutes later: the same cut.
      git("checkout", "-qb", "feature")
      await commit("winner", "the answer\n", "2026-06-01T12:10:00Z")
      const second = await history("second", "2028-06-01T12:30:00Z")
      expect(second.diagnostics.boundaryDigest).toBe(first.diagnostics.boundaryDigest)
      const secondDelta = await delta("second", second, firstDonor)
      expect((await stat(secondDelta)).size).toBeLessThan(second.bytes / 20)
      await checkRebuild(secondDelta, firstDonor, first.path, second.path)
      const secondDonor = await remember("second", second)

      // Nine days on, the oldest kept commit falls out of the window and every commit ID changes.
      await commit("later", "next day\n", "2026-06-09T12:00:00Z")
      const third = await history("third", "2028-06-10T12:00:00Z")
      expect(third.diagnostics.boundaryDigest).not.toBe(second.diagnostics.boundaryDigest)
      const thirdDelta = await delta("third", third, secondDonor)
      expect((await stat(thirdDelta)).size).toBeLessThan(third.bytes / 20)
      await checkRebuild(thirdDelta, secondDonor, second.path, third.path)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  45_000,
)
