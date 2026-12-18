import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { rememberHistoryProjection } from "../../src/arena/research-snapshot/history-checkpoint"
import { makePinnedRepoDelta, type IncrementalCandidate } from "../../src/arena/research-snapshot/incremental-git"
import type { SnapshotJob } from "../../src/arena/research-snapshot/jobs"
import { freezeRepository, verifyRepoBundle } from "../../src/arena/research-snapshot/repo-bundle"

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const limits = { maxArchiveBytes: 2_000_000, maxFiles: 100, maxPatchBytes: 2_000_000, deniedPaths: [".env", ".env.*"] }
const policyDigest = sha("frozen-policy")

function gitAt(date: string, cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_COMMITTER_DATE: date,
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@fixture",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@fixture",
    },
  })
    .toString()
    .trim()
}

function job(turnID: string, stagedSha256 = "") {
  return {
    turnID,
    projectID: "p",
    chatID: "c",
    kind: "repo",
    stagedSha256,
    stagedMeta: JSON.stringify({ policyDigest }),
  } as SnapshotJob
}

async function restoreWithCloudReader(deltaPath: string, donor: IncrementalCandidate, donorPath: string) {
  const cloud = process.env.AGENT_DUEL_GIT_READER_CHECKOUT
  if (!cloud) return
  const { restoreGitDelta } = await import(
    path.join(cloud, "packages/control-plane/src/research-snapshots/incremental-git-reader.ts")
  )
  const output = deltaPath + ".restored"
  await restoreGitDelta({
    kind: "repo",
    deltaPath,
    output,
    dependencies: [{ ...donor, path: donorPath }],
    temporaryDirectory: path.dirname(deltaPath),
  })
  return output
}

for (const format of ["sha1", "sha256"] as const) {
  test(
    "pack-first historical and live Git " + format,
    async () => {
      const work = await mkdtemp(path.join(os.tmpdir(), "pack-first-spec-"))
      const root = path.join(work, "checkout")
      let commitDate = "2022-03-01T12:00:00Z"
      const git = (cwd: string, ...args: string[]) => gitAt(commitDate, cwd, ...args)
      const cacheDirectory = path.join(work, "cache")
      const commit = (msg: string) => {
        git(root, "add", "-A")
        git(root, "commit", "-qm", msg)
        return git(root, "rev-parse", "HEAD")
      }
      const freeze = async (name: string, head?: string) => {
        const source = path.join(work, name)
        const frozen = head
          ? { objectFormat: format, head: { oid: head, ref: null }, refs: [], shallow: false }
          : undefined
        const record = await freezeRepository({
          repository: { root },
          now: "2025-06-01T00:00:00Z",
          destination: source,
          pinObjects: true,
          frozen,
        })
        expect(record.pinned).toBe(true)
        expect(await stat(path.join(source, "repo.bundle")).catch(() => undefined)).toBeUndefined()
        return source
      }
      const full = async (source: string, name: string, rememberProjection: boolean) => {
        const scratch = path.join(work, name + "-verify")
        await mkdir(scratch)
        return verifyRepoBundle({
          source,
          destination: path.join(work, name + ".bundle"),
          limits,
          scratch,
          rememberProjection,
        })
      }
      try {
        await mkdir(root)
        git(root, "init", "-q", "-b", "main", "--object-format=" + format)
        await writeFile(path.join(root, "asset"), randomBytes(120000))
        await writeFile(path.join(root, ".env.example"), "EXCLUDED-OLD")
        commit("older")
        const asset = git(root, "rev-parse", "HEAD:asset")
        const legacyTreeFile = path.join(work, "legacy.tree")
        await writeFile(legacyTreeFile, Buffer.concat([Buffer.from("0100644 asset\0"), Buffer.from(asset, "hex")]))
        const legacyTree = git(root, "hash-object", "-t", "tree", "--literally", "-w", legacyTreeFile)
        const older = git(root, "commit-tree", legacyTree, "-p", "HEAD", "-m", "historical padded mode")
        git(root, "update-ref", "HEAD", older)
        git(root, "gc", "--quiet")
        await writeFile(path.join(work, "unrelated"), "unreachable secret")
        const unrelated = git(root, "hash-object", "-w", path.join(work, "unrelated"))
        await writeFile(path.join(root, "winner"), "retained winner")
        commitDate = "2023-03-01T12:00:00Z"
        const winner = commit("winner")
        const cold = await freeze("cold", winner)
        expect(
          await stat(path.join(cold, "pinned.git", "objects", unrelated.slice(0, 2), unrelated.slice(2))).catch(
            () => undefined,
          ),
        ).toBeUndefined()
        const baseline = await full(cold, "cold-full", true)
        expect(baseline.diagnostics.historyCutoff).toBe("2022-03-01T12:00:00.000Z")
        const candidate = {
          id: sha("cold"),
          kind: "repo" as const,
          turnID: "first",
          chatID: "c",
          sha256: baseline.sha256,
          depth: 0,
        }
        await rememberHistoryProjection(cold, cacheDirectory, candidate.id, job("first", baseline.sha256))
        const encode = (source: string, output: string, maxBytes = limits.maxArchiveBytes, policy = policyDigest) =>
          makePinnedRepoDelta({
            source,
            job: job("next"),
            output,
            cacheDirectory,
            policyDigest: policy,
            candidates: [candidate],
            limits,
            maxBytes,
          })
        // Capture commit-only and later update the public tip and a private contestant branch.
        const identical = await freeze("identical", winner)
        git(root, "checkout", "-qb", "agent-duel/loser")
        await writeFile(path.join(root, "loser"), "DO NOT RESTORE")
        const loser = commit("loser")
        git(root, "checkout", "-q", "--detach", older)
        await writeFile(path.join(root, "replacement"), "replacement")
        await writeFile(path.join(root, ".env.example"), "EXCLUDED-NEW")
        const changed = commit("replacement")
        git(root, "branch", "-f", "main", "HEAD")
        git(root, "tag", "-a", "public", "-m", "public")
        const current = await freeze("current")
        const olderSource = await freeze("older-capture", older)
        await rename(root, root + "-removed")
        for (const [source, mode] of [
          [identical, "identity"],
          [olderSource, "refs"],
          [current, "pack"],
        ] as const) {
          const output = path.join(work, mode + ".delta")
          const delta = await encode(source, output)
          expect(delta?.dependencies).toEqual([candidate.id])
          const tar = Buffer.from(Bun.zstdDecompressSync(await readFile(output)))
          const header = JSON.parse(tar.subarray(512, 512 + parseInt(tar.subarray(124, 135).toString(), 8)).toString())
          expect(header.mode).toBe(mode)
          const retained = await full(source, "fallback-" + mode, false)
          expect(delta!.metadata.historyCutoff).toBe(retained.diagnostics.historyCutoff)
          expect(delta!.bytes).toBeLessThan(retained.bytes)
          expect(header.refsDigest).toBe(retained.diagnostics.refsDigest)
          const target = await restoreWithCloudReader(output, candidate, baseline.path)
          if (target) {
            expect(git(work, "bundle", "list-heads", target)).toBe(git(work, "bundle", "list-heads", retained.path))
            const inspected = path.join(work, mode + ".git")
            git(work, "init", "--bare", "--quiet", "--object-format=" + format, inspected)
            git(inspected, "fetch", "-q", target, "HEAD:refs/heads/start")
            expect(git(inspected, "rev-list", "--objects", "--all")).not.toContain(".env")
            expect(git(inspected, "rev-list", "--objects", "--all")).not.toContain("loser")
            expect(git(inspected, "rev-list", "--all")).not.toContain(loser)
            expect(header.head.oid).not.toBe(changed)
          }
        }
        expect(await encode(current, path.join(work, "reject-size"), 1)).toBeUndefined()
        expect(await encode(current, path.join(work, "reject-policy"), 2_000_000, sha("wrong"))).toBeUndefined()
        const checkpoint = path.join(cacheDirectory, "history-projections-v1", candidate.id)
        const mapFile = path.join(checkpoint, "map.json")
        const original = await readFile(mapFile)
        await writeFile(mapFile, Buffer.concat([original, Buffer.from(" ")]))
        expect(await encode(current, path.join(work, "corrupt-map"))).toBeUndefined()
        await writeFile(mapFile, original)
        await rename(path.join(checkpoint, "repo.git", "objects"), path.join(checkpoint, "evicted"))
        expect(await encode(current, path.join(work, "evicted-objects"))).toBeUndefined()
        // A frozen checkout altered on disk no longer represents the capture.
        git(path.join(current, "pinned.git"), "update-ref", "-d", "refs/tags/public")
        await expect(encode(current, path.join(work, "tampered-refs"))).rejects.toThrow("pinned refs")
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    },
    30000,
  )
}

test("an earlier cutoff restores the missing merge parent in pinned deltas", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "pinned-merge-cutoff-"))
  try {
    const root = path.join(work, "checkout")
    await mkdir(root)
    const git = (cwd: string, ...args: string[]) => gitAt("2026-12-01T12:00:00Z", cwd, ...args)
    git(root, "init", "-q", "-b", "main")
    await writeFile(path.join(root, "asset"), randomBytes(120_000))
    git(root, "add", "asset")
    const tree = git(root, "write-tree")
    const commit = (date: string, message: string, ...parents: string[]) =>
      gitAt(date + "T12:00:00Z", root, "commit-tree", tree, "-m", message, ...parents.flatMap(oid => ["-p", oid]))
    const older = commit("2025-09-01", "older root")
    const newer = commit("2025-12-20", "newer root")
    const merge = commit("2026-06-02", "merge", newer, older)
    const tip = commit("2026-12-01", "latest", merge)
    git(root, "update-ref", "refs/heads/main", merge)
    git(root, "update-ref", "refs/heads/latest", tip)

    const cacheDirectory = path.join(work, "cache")
    async function freeze(name: string, date: string) {
      const source = path.join(work, name)
      const record = await freezeRepository({
        repository: { root },
        destination: source,
        now: date + "T12:00:00Z",
        pinObjects: true,
      })
      expect(record.pinned).toBe(true)
      return source
    }
    const donor = await freeze("donor", "2028-01-01")
    const baseline = await verifyRepoBundle({ source: donor, limits, scratch: donor, rememberProjection: true })
    expect(baseline.diagnostics.shallowCount).toBe(0)
    expect(baseline.diagnostics.head.oid).not.toBe(merge)
    const candidate: IncrementalCandidate = {
      id: sha("donor"),
      kind: "repo",
      turnID: "first",
      chatID: "c",
      sha256: baseline.sha256,
      depth: 0,
    }
    await rememberHistoryProjection(donor, cacheDirectory, candidate.id, job("first", baseline.sha256))

    // A historical capture can have identical refs. Deleting the newest branch widens the window too.
    const identicalRefs = await freeze("identical-refs", "2026-06-02")
    git(root, "update-ref", "-d", "refs/heads/latest")
    const changedRefs = await freeze("changed-refs", "2028-01-01")
    for (const source of [identicalRefs, changedRefs]) {
      const scratch = path.join(source, "full")
      await mkdir(scratch)
      const full = await verifyRepoBundle({ source, limits, scratch })
      expect(full.diagnostics.historyCutoff).toBe("2025-06-02T12:00:00.000Z")
      expect(full.diagnostics.head.oid).toBe(merge)
      const output = path.join(source, "delta")
      const delta = await makePinnedRepoDelta({
        source,
        job: job("next"),
        output,
        cacheDirectory,
        policyDigest,
        candidates: [candidate],
        limits,
        maxBytes: limits.maxArchiveBytes,
      })
      expect(delta?.dependencies).toEqual([candidate.id])
      expect(delta?.metadata.refsDigest).toBe(full.diagnostics.refsDigest)

      // The encoder verifies its pack with only the donor as an alternate. In cloud QA also
      // restore the shipped container, then compare both graphs with the standalone bundle.
      const parents = (dir: string) => git(dir, "rev-list", "--all", "--parents").split("\n").sort()
      const expected = parents(path.join(scratch, "verified.git"))
      expect(expected).toContain(`${merge} ${newer} ${older}`)
      expect(parents(path.join(source, "verified-history", "repo.git"))).toEqual(expected)
      const bundle = await restoreWithCloudReader(output, candidate, baseline.path)
      if (bundle) {
        expect(git(work, "bundle", "list-heads", bundle)).toBe(git(work, "bundle", "list-heads", full.path))
        const restored = path.join(source, "restored.git")
        git(work, "init", "--bare", "--quiet", restored)
        git(restored, "fetch", "-q", bundle, "+refs/heads/*:refs/heads/*")
        expect(parents(restored)).toEqual(expected)
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
