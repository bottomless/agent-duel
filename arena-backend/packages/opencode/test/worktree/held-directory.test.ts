import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readdirSync, renameSync, symlinkSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { buildLocationServiceMap } from "@opencode/core/location-services"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"

/** A process working in `directory`, the way a terminal opened there or a leftover server holds it. */
async function hold(directory: string) {
  const holder = spawn("ping", ["-n", "60", "127.0.0.1"], { cwd: directory, stdio: "ignore" })
  await new Promise((resolve, reject) => holder.once("spawn", resolve).once("error", reject))
  // The new process opens its working directory as it starts, a moment after `spawn`.
  await new Promise((resolve) => setTimeout(resolve, 500))
  return holder
}

async function release(holder: ChildProcess) {
  const exited = new Promise((resolve) => holder.once("exit", resolve))
  holder.kill()
  await exited
}

async function gitCheckout() {
  const checkout = await mkdtemp(path.join(tmpdir(), "held-worktree-")).then(realpath)
  await $`git init -q`.cwd(checkout).quiet()
  await $`git config user.email arena@example.test`.cwd(checkout).quiet()
  await $`git config user.name Arena`.cwd(checkout).quiet()
  await writeFile(path.join(checkout, "README.md"), "arena\n")
  await $`git add README.md`.cwd(checkout).quiet()
  await $`git commit -qm initial`.cwd(checkout).quiet()
  return checkout
}

/** Until the background deletion of everything moved to `trash` is done. */
async function trashEmptied(trash: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (!existsSync(trash) || readdirSync(trash).length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`trash not emptied: ${readdirSync(trash).join(", ")}`)
}

describe.skipIf(process.platform !== "win32")("a worktree directory a process works in", () => {
  // Production on Windows: the previous tree's directory was held, so the next side never started.
  test("is reclaimed by emptying it, and the new tree is added in the same place", async () => {
    const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
      replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
    })
    await Effect.gen(function* () {
      const checkout = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "held-worktree-")).then(realpath)),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      )
      yield* Effect.promise(() => $`git init -q`.cwd(checkout).quiet())
      yield* Effect.promise(() => $`git config user.email arena@example.test`.cwd(checkout).quiet())
      yield* Effect.promise(() => $`git config user.name Arena`.cwd(checkout).quiet())
      yield* Effect.promise(() => writeFile(path.join(checkout, "README.md"), "arena\n"))
      yield* Effect.promise(() => $`git add README.md`.cwd(checkout).quiet())
      yield* Effect.promise(() => $`git commit -qm initial`.cwd(checkout).quiet())
      const store = yield* InstanceStore.Service
      const worktrees = yield* Worktree.Service
      const inCheckout = <A, E, R>(effect: Effect.Effect<A, E, R>) => store.provide({ directory: checkout }, effect)
      const reclaim = () =>
        inCheckout(worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true, freshHost: true }))

      const first = yield* reclaim()
      yield* inCheckout(worktrees.attachAt(first, "HEAD", { reset: true }))
      expect(existsSync(path.join(first.directory, ".git"))).toBe(true)
      const holder = yield* Effect.promise(() => hold(first.directory))
      yield* Effect.addFinalizer(() => Effect.promise(() => release(holder)))
      expect(() => renameSync(first.directory, `${first.directory}-moved`)).toThrow()

      const second = yield* reclaim()

      expect(second.directory).toBe(first.directory)
      expect(readdirSync(second.directory)).toEqual([])
      yield* inCheckout(worktrees.attachAt(second, "HEAD", { reset: true }))
      expect(existsSync(path.join(second.directory, ".git"))).toBe(true)

      // Retiring it leaves the held directory standing, emptied, for the next claim.
      yield* inCheckout(worktrees.retire(second.directory))
      expect(readdirSync(second.directory)).toEqual([])
      expect(existsSync(second.host!)).toBe(false)
      const third = yield* reclaim()
      yield* inCheckout(worktrees.attachAt(third, "HEAD", { reset: true }))
      expect(existsSync(path.join(third.directory, ".git"))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 60_000)

  // Emptying lists and moves what is inside a slot. A link must be moved or removed as a link,
  // never followed into the user's files.
  test("is emptied without reaching through a junction, inside the slot or in its place", async () => {
    const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
      replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
    })
    await Effect.gen(function* () {
      const checkout = yield* Effect.acquireRelease(
        Effect.promise(() => gitCheckout()),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      )
      const outside = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "users-project-")).then(realpath)),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      )
      yield* Effect.promise(() => mkdir(path.join(outside, "src")))
      yield* Effect.promise(() => writeFile(path.join(outside, "src", "keep.txt"), "mine\n"))
      yield* Effect.promise(() => writeFile(path.join(outside, "keep.txt"), "mine\n"))
      const store = yield* InstanceStore.Service
      const worktrees = yield* Worktree.Service
      const inCheckout = <A, E, R>(effect: Effect.Effect<A, E, R>) => store.provide({ directory: checkout }, effect)
      const reclaim = (name: string) =>
        inCheckout(worktrees.reclaimWorktreeInfo({ name, isolated: true, freshHost: true }))
      const untouched = async () => {
        expect(await readFile(path.join(outside, "keep.txt"), "utf8")).toBe("mine\n")
        expect(await readFile(path.join(outside, "src", "keep.txt"), "utf8")).toBe("mine\n")
      }

      // A held slot with a junction to the user's project inside it.
      const first = yield* reclaim("generation-1-a")
      yield* inCheckout(worktrees.attachAt(first, "HEAD", { reset: true }))
      symlinkSync(outside, path.join(first.directory, "linked"), "junction")
      const holder = yield* Effect.promise(() => hold(first.directory))
      yield* Effect.addFinalizer(() => Effect.promise(() => release(holder)))
      const second = yield* reclaim("generation-1-a")
      expect(readdirSync(second.directory)).toEqual([])
      yield* Effect.promise(() => trashEmptied(path.join(path.dirname(second.directory), ".trash")))
      yield* Effect.promise(untouched)

      // A junction to the user's project standing where the next slot goes.
      const slot = path.join(path.dirname(first.directory), "generation-2-a")
      symlinkSync(outside, slot, "junction")
      const third = yield* reclaim("generation-2-a")
      expect(third.directory).toBe(slot)
      yield* inCheckout(worktrees.attachAt(third, "HEAD", { reset: true }))
      expect(existsSync(path.join(slot, ".git"))).toBe(true)
      expect(existsSync(path.join(slot, "keep.txt"))).toBe(false)
      yield* Effect.promise(() => trashEmptied(path.join(path.dirname(slot), ".trash")))
      yield* Effect.promise(untouched)
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 90_000)
})
