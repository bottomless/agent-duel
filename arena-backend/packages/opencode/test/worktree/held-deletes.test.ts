import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Git } from "../../src/git"
import { InstanceStore } from "../../src/project/instance-store"
import { Worktree } from "../../src/worktree"

/** The service alone: trash handling needs no instance, git, or database. */
const worktreeService = Worktree.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodePath.layer,
      Layer.mock(FSUtil.Service, {}),
      Layer.mock(AppProcess.Service, {}),
      Layer.mock(Git.Service, {}),
      Layer.mock(InstanceStore.Service, {}),
      Layer.mock(Database.Service, {}),
    ),
  ),
)

// A `.agent-duel` OneDrive syncs: deleted at full speed, its worktrees bring up the mass-delete prompt.
describe("Worktree.holdingDeletes", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /** A chat directory under a checkout's `.agent-duel`, with one tree in its trash. */
  function chatWithTrash() {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "held-deletes-")))
    roots.push(root)
    const chat = path.join(root, ".agent-duel", "worktrees", "chat")
    mkdirSync(path.join(chat, ".trash", "generation-1-a-dead", "deep"), { recursive: true })
    writeFileSync(path.join(chat, ".trash", "generation-1-a-dead", "deep", "file"), "x")
    return { state: path.join(root, ".agent-duel"), chat }
  }

  const run = <A, E>(effect: Effect.Effect<A, E, Worktree.Service>) =>
    Effect.runPromise(effect.pipe(Effect.provide(worktreeService), Effect.scoped))

  test("leaves a trash under the held directory alone until the hold ends", async () => {
    const { state, chat } = chatWithTrash()
    // Windows paths compare without case.
    const held = process.platform === "win32" ? state.toUpperCase() : state

    const during = await run(
      Effect.gen(function* () {
        const svc = yield* Worktree.Service
        yield* svc.holdingDeletes(held)(svc.drainTrash(chat))
        const during = readdirSync(path.join(chat, ".trash"))
        yield* svc.drainTrash(chat)
        return during
      }),
    )

    expect(during).toEqual(["generation-1-a-dead"])
    expect(readdirSync(path.join(chat, ".trash"))).toEqual([])
  })

  test("holds nothing outside the directory it names", async () => {
    const { state, chat } = chatWithTrash()

    await run(
      Effect.gen(function* () {
        const svc = yield* Worktree.Service
        yield* svc.holdingDeletes(`${state}-old`)(svc.drainTrash(chat))
      }),
    )

    expect(readdirSync(path.join(chat, ".trash"))).toEqual([])
  })

  test("keeps a trash under a directory held for the process, from a sweep or a drain", async () => {
    const { state, chat } = chatWithTrash()

    await run(
      Effect.gen(function* () {
        const svc = yield* Worktree.Service
        yield* svc.keepDeletesHeld(state)
        yield* svc.keepDeletesHeld(state)
        yield* svc.sweepTrash(chat)
        yield* svc.drainTrash(chat)
      }),
    )

    expect(readdirSync(path.join(chat, ".trash"))).toEqual(["generation-1-a-dead"])
  })

  test("sweeps again once the checkout is no longer synced and the hold is released", async () => {
    const { state, chat } = chatWithTrash()

    const during = await run(
      Effect.gen(function* () {
        const svc = yield* Worktree.Service
        yield* svc.keepDeletesHeld(state)
        yield* svc.drainTrash(chat)
        const during = readdirSync(path.join(chat, ".trash"))
        yield* svc.releaseDeletesHeld(process.platform === "win32" ? state.toUpperCase() : state)
        yield* svc.drainTrash(chat)
        return during
      }),
    )

    expect(during).toEqual(["generation-1-a-dead"])
    expect(readdirSync(path.join(chat, ".trash"))).toEqual([])
  })
})
