import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Exit } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { buildLocationServiceMap } from "@opencode/core/location-services"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"

const it = test

describe("Arena V2 instance context", () => {
  it("keeps a linked checkout as the active worktree while retaining the primary project", async () => {
    const layer = LayerNode.compile(InstanceStore.node, {
      replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
    })
    await Effect.gen(function* () {
      const primary = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "arena-v2-instance-")).then(realpath)),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      )
      yield* Effect.promise(() => $`git init -q`.cwd(primary).quiet())
      yield* Effect.promise(() => $`git config user.email arena@example.test`.cwd(primary).quiet())
      yield* Effect.promise(() => $`git config user.name Arena`.cwd(primary).quiet())
      yield* Effect.promise(() => writeFile(path.join(primary, "README.md"), "arena"))
      yield* Effect.promise(() => $`git add README.md`.cwd(primary).quiet())
      yield* Effect.promise(() => $`git commit -qm initial`.cwd(primary).quiet())
      const linked = path.join(path.dirname(primary), `${path.basename(primary)}-linked`)
      yield* Effect.promise(() => $`git worktree add ${linked} -b arena-linked-${Date.now()}`.cwd(primary).quiet())
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => $`git worktree remove --force ${linked}`.cwd(primary).quiet().nothrow()).pipe(
          Effect.asVoid,
        ),
      )

      const store = yield* InstanceStore.Service
      const primaryContext = yield* store.load({ directory: primary })
      const linkedContext = yield* store.load({ directory: linked })

      expect(linkedContext.directory).toBe(linked)
      expect(linkedContext.worktree).toBe(linked)
      expect(linkedContext.project.id).toBe(primaryContext.project.id)
      expect(linkedContext.project.worktree).toBe(primary)
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  })

  it("refreshes a cached non-git folder when git appears later before worktree operations", async () => {
    const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
      replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
    })
    await Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "arena-v2-late-git-")).then(realpath)),
        (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
      )
      yield* Effect.promise(() => writeFile(path.join(directory, "README.md"), "before git\n"))

      const store = yield* InstanceStore.Service
      const worktrees = yield* Worktree.Service

      // Open the folder before git exists: LocationServiceMap caches it with vcs: undefined.
      const before = yield* store.load({ directory })
      expect(before.project.vcs).toBeUndefined()

      // Before git exists, worktree operations still fail with WorktreeNotGitError.
      expect(yield* store.provide({ directory }, worktrees.list())).toEqual([])
      const notGit = yield* Effect.exit(
        store.provide({ directory }, worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true })),
      )
      expect(Exit.isFailure(notGit)).toBe(true)
      expect(String(notGit)).toContain("WorktreeNotGitError")

      // A broken empty .git directory must still report WorktreeNotGitError.
      yield* Effect.promise(() => mkdir(path.join(directory, ".git")))
      const brokenGit = yield* Effect.exit(
        store.provide({ directory }, worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true })),
      )
      expect(Exit.isFailure(brokenGit)).toBe(true)
      expect(String(brokenGit)).toContain("WorktreeNotGitError")
      yield* Effect.promise(() => rm(path.join(directory, ".git"), { recursive: true, force: true }))

      // Git appears later without an explicit /api/location/reload.
      yield* Effect.promise(() => $`git init -q`.cwd(directory).quiet())
      yield* Effect.promise(() => $`git config user.email arena@example.test`.cwd(directory).quiet())
      yield* Effect.promise(() => $`git config user.name Arena`.cwd(directory).quiet())
      yield* Effect.promise(() => $`git add README.md`.cwd(directory).quiet())
      yield* Effect.promise(() => $`git commit -qm initial`.cwd(directory).quiet())

      const exclude = path.join(directory, ".git", "info", "exclude")
      yield* Effect.promise(() => writeFile(exclude, "local-cache/"))
      // Concurrent worktree calls (like battle sides A and B) must both succeed and refresh the cached Location.
      const [infoA, infoB] = yield* Effect.all(
        [
          store.provide({ directory }, worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true })),
          store.provide({ directory }, worktrees.reclaimWorktreeInfo({ name: "generation-1-b", isolated: true })),
        ],
        { concurrency: 2 },
      )
      expect(infoA.name).toBe("generation-1-a")
      expect(infoB.name).toBe("generation-1-b")
      expect(yield* Effect.promise(() => readFile(exclude, "utf8"))).toBe("local-cache/\n/.agent-duel/\n")
      for (const slot of [infoA, infoB]) {
        if (!slot.host) throw new Error("Expected an isolated contestant host")
        const host = slot.host
        expect(yield* Effect.promise(() => readFile(path.join(host, "info", "exclude"), "utf8"))).toContain(
          "local-cache/\n/.agent-duel/\n",
        )
      }

      const after = yield* store.load({ directory })
      expect(after.project.vcs).toBe("git")

      // Follow-up attach and remove work cleanly on the refreshed git Location.
      yield* store.provide({ directory }, worktrees.attachAt(infoA, "HEAD", { reset: true }))
      const removed = yield* store.provide(
        { directory },
        worktrees.remove({ directory: infoA.directory, keepBranch: false }),
      )
      expect(removed).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  })
})
