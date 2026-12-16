import { expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { rememberHistoryProjection } from "../../src/arena/research-snapshot/history-checkpoint"
import { makePinnedRepoDelta } from "../../src/arena/research-snapshot/incremental-git"
import type { SnapshotJob } from "../../src/arena/research-snapshot/jobs"
import { freezeRepository, verifyRepoBundle } from "../../src/arena/research-snapshot/repo-bundle"

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const limits = { maxArchiveBytes: 2_000_000, maxFiles: 100, maxPatchBytes: 2_000_000, deniedPaths: [".env", ".env.*"] }
const policyDigest = sha("frozen-policy")

for (const format of ["sha1", "sha256"] as const) {
  test(
    "pack-first historical and live Git " + format,
    async () => {
      const work = await mkdtemp(path.join(os.tmpdir(), "pack-first-spec-"))
      const root = path.join(work, "checkout")
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, {
          cwd,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@fixture",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@fixture",
          },
        })
          .toString()
          .trim()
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
          now: new Date().toISOString(),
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
      const job = (turnID: string, stagedSha256 = "") =>
        ({
          turnID,
          projectID: "p",
          chatID: "c",
          kind: "repo",
          stagedSha256,
          stagedMeta: JSON.stringify({ policyDigest }),
        }) as SnapshotJob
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
        const winner = commit("winner")
        const cold = await freeze("cold", winner)
        expect(
          await stat(path.join(cold, "pinned.git", "objects", unrelated.slice(0, 2), unrelated.slice(2))).catch(
            () => undefined,
          ),
        ).toBeUndefined()
        const baseline = await full(cold, "cold-full", true)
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
          expect(delta!.bytes).toBeLessThan(retained.bytes)
          expect(header.refsDigest).toBe(retained.diagnostics.refsDigest)
          const cloud = process.env.AGENT_DUEL_GIT_READER_CHECKOUT
          if (cloud) {
            const { restoreGitDelta } = await import(
              path.join(cloud, "packages/control-plane/src/research-snapshots/incremental-git-reader.ts")
            )
            const target = path.join(work, mode + ".restored")
            await restoreGitDelta({
              kind: "repo",
              deltaPath: output,
              output: target,
              dependencies: [{ ...candidate, path: baseline.path }],
              temporaryDirectory: work,
            })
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
