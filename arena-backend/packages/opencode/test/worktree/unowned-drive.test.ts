import { afterEach, expect, test } from "bun:test"
import { $ } from "bun"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { buildLocationServiceMap } from "@opencode/core/location-services"
import { Git } from "@/git"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"

// A drive that records no owner (FAT32, exFAT) makes git refuse every repository on it as
// "dubious ownership". Git's own test switch makes every repository look that way here.
const UNOWNED = "GIT_TEST_ASSUME_DIFFERENT_OWNER"

afterEach(() => {
  delete process.env[UNOWNED]
})

// The new worktree's instance still boots in the background when the test ends, and Windows
// refuses to remove a folder a process has open.
async function removeRetrying(directory: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(directory, { recursive: true, force: true })
    } catch (error) {
      if (attempt >= 50 || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error
      await Bun.sleep(100)
    }
  }
}

async function project() {
  const directory = await mkdtemp(path.join(tmpdir(), "unowned-drive-")).then(realpath)
  await $`git init -q`.cwd(directory).quiet()
  await $`git config user.email arena@example.test`.cwd(directory).quiet()
  await $`git config user.name Arena`.cwd(directory).quiet()
  await $`git commit -q --allow-empty -m first`.cwd(directory).quiet()
  return directory
}

test("a contestant worktree is built in a project on a drive that records no owner", async () => {
  const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
    replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
  })
  await Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(Effect.promise(project), (dir) =>
      Effect.promise(() => removeRetrying(dir)),
    )
    const head = yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).quiet().text())
    process.env[UNOWNED] = "1"

    const instances = yield* InstanceStore.Service
    const worktrees = yield* Worktree.Service
    const info = yield* instances.provide(
      { directory },
      Effect.gen(function* () {
        const info = yield* worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true })
        yield* worktrees.createFromInfoAt(info, head.trim(), undefined, { seed: [] })
        return info
      }),
    )

    delete process.env[UNOWNED]
    const checkedOut = yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(info.directory).quiet().text())
    expect(checkedOut.trim()).toBe(head.trim())
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
}, 60_000)

const gitLayer = LayerNode.compile(LayerNode.group([Git.node]))

test("git trusts only the repository rooted where it runs, not one it finds above", async () => {
  const directory = await project()
  try {
    const inside = path.join(directory, "inside")
    await mkdir(inside)
    process.env[UNOWNED] = "1"
    const [atRoot, below] = await Effect.gen(function* () {
      const git = yield* Git.Service
      return [
        yield* git.run(["rev-parse", "HEAD"], { cwd: directory }),
        yield* git.run(["rev-parse", "HEAD"], { cwd: inside }),
      ] as const
    }).pipe(Effect.provide(gitLayer), Effect.runPromise)
    expect(atRoot.exitCode).toBe(0)
    expect(below.exitCode).not.toBe(0)
    expect(below.stderr.toString("utf8")).toContain("dubious ownership")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
