import { expect, test } from "bun:test"
import { $ } from "bun"
import { access, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { buildLocationServiceMap } from "@opencode/core/location-services"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"
import { countLooseObjects, LOOSE_OBJECT_LIMIT } from "@/worktree/git-state"

// Every turn adds results to the checkout as loose objects, and every host copy copied each one.
test("the checkout's loose objects are packed after both sides' host copies, which hold every object", async () => {
  const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
    replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
  })
  await Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(path.join(tmpdir(), "worktree-pack-")).then(realpath)),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    )
    const many = path.join(directory, "many")
    yield* Effect.promise(async () => {
      await $`git init -q`.cwd(directory).quiet()
      await $`git config user.email arena@example.test`.cwd(directory).quiet()
      await $`git config user.name Arena`.cwd(directory).quiet()
      // Git's own auto maintenance, which a commit starts, could pack them first.
      await $`git config maintenance.auto false`.cwd(directory).quiet()
      await $`git config gc.auto 0`.cwd(directory).quiet()
      await mkdir(many)
      for (let index = 0; index < LOOSE_OBJECT_LIMIT; index++) {
        await writeFile(path.join(many, `${index}.txt`), `file ${index}\n`)
      }
      await $`git add .`.cwd(directory).quiet()
      await $`git commit -qm many`.cwd(directory).quiet()
    })
    const store = path.join(directory, ".git")
    // What a repack killed with the engine leaves, and one that may still be written.
    const packDirectory = path.join(store, "objects", "pack")
    const stale = path.join(packDirectory, "tmp_pack_stale")
    const fresh = path.join(packDirectory, "tmp_pack_fresh")
    yield* Effect.promise(async () => {
      await mkdir(packDirectory, { recursive: true })
      await writeFile(stale, "partial")
      await writeFile(fresh, "partial")
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
      await utimes(stale, twoDaysAgo, twoDaysAgo)
    })
    const exists = (file: string) =>
      Effect.promise(() =>
        access(file).then(
          () => true,
          () => false,
        ),
      )
    const objects = (repository: string) =>
      Effect.promise(() =>
        $`git cat-file --batch-all-objects --batch-check=${"%(objectname)"}`.cwd(repository).quiet().text(),
      )
    const before = yield* objects(directory)
    expect(yield* Effect.promise(() => countLooseObjects(store))).toBeGreaterThan(LOOSE_OBJECT_LIMIT)

    const instances = yield* InstanceStore.Service
    const worktrees = yield* Worktree.Service
    const [a, b] = yield* Effect.all(
      ["generation-1-a", "generation-1-b"].map((name) =>
        instances.provide({ directory }, worktrees.reclaimWorktreeInfo({ name, isolated: true })),
      ),
      { concurrency: 2 },
    )

    // The pack runs after the copies, in the background.
    for (const _ of Array.from({ length: 100 })) {
      if ((yield* Effect.promise(() => countLooseObjects(store))) === 0) break
      yield* Effect.sleep("100 millis")
    }
    expect(yield* Effect.promise(() => countLooseObjects(store))).toBe(0)
    expect(yield* objects(directory)).toBe(before)
    expect(yield* objects(a!.host!)).toBe(before)
    expect(yield* objects(b!.host!)).toBe(before)
    expect(yield* exists(stale)).toBe(false)
    expect(yield* exists(fresh)).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
}, 60_000)
