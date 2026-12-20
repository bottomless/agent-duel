import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { buildLocationServiceMap } from "@opencode/core/location-services"
import { listIgnoredRoots } from "@/arena/copy-snapshot"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"

const layer = LayerNode.compile(LayerNode.group([Worktree.node, InstanceStore.node]), {
  replacements: [InstanceStore.locationServiceMapNode.replace(buildLocationServiceMap())],
})

async function write(root: string, file: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await writeFile(path.join(root, file), "content\n")
}

/**
 * A contestant of a checkout whose `.gitignore` is `gitignore`, built as a battle builds it: an
 * isolated worktree checked against the frozen base, holding the checkout's ignored files.
 */
function contestantOf(
  gitignore: string,
  ignoredFiles: readonly string[],
  /** Shapes the checkout, and the contestant as the sync would. */
  prepare?: (root: string) => Promise<unknown>,
) {
  return Effect.gen(function* () {
    const checkout = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(path.join(tmpdir(), "dependency-excludes-")).then(realpath)),
      (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
    )
    const head = yield* Effect.promise(async () => {
      await $`git init -q`.cwd(checkout).quiet()
      await $`git config user.email arena@example.test`.cwd(checkout).quiet()
      await $`git config user.name Arena`.cwd(checkout).quiet()
      await writeFile(path.join(checkout, ".gitignore"), gitignore)
      await write(checkout, "tests/test_app.py")
      await $`git add .`.cwd(checkout).quiet()
      await $`git commit -qm initial`.cwd(checkout).quiet()
      for (const file of ignoredFiles) await write(checkout, file)
      await prepare?.(checkout)
      return (await $`git rev-parse HEAD`.cwd(checkout).quiet().text()).trim()
    })
    // Every file the checkout holds that its rules do not ignore is committed, so the frozen base is HEAD's tree.
    const baseTree = (yield* Effect.promise(() => $`git rev-parse HEAD^{tree}`.cwd(checkout).quiet().text())).trim()
    const instances = yield* InstanceStore.Service
    const worktrees = yield* Worktree.Service
    const info = yield* instances.provide(
      { directory: checkout },
      Effect.gen(function* () {
        const info = yield* worktrees.reclaimWorktreeInfo({ name: "generation-1-a", isolated: true, baseTree })
        yield* worktrees.attachAt(info, head, { reset: true })
        return info
      }),
    )
    // The sync then checks out the base and copies the checkout's ignored content.
    yield* Effect.promise(async () => {
      await $`git reset -q --hard ${head}`.cwd(info.directory).quiet()
      for (const file of ignoredFiles) await write(info.directory, file)
      await prepare?.(info.directory)
    })
    return { checkout, contestant: info.directory, host: info.host! }
  })
}

/** The dependency folder names the contestant's own excludes hold. */
const dependencyExcludes = (host: string) =>
  Effect.promise(async () => {
    const excludes = await readFile(path.join(host, "info", "exclude"), "utf8")
    return excludes.slice(excludes.indexOf("# Agent Duel: dependency folders")).split("\n").slice(1).filter(Boolean)
  })

const status = (directory: string) =>
  Effect.promise(() => $`git status --porcelain --untracked-files=all`.cwd(directory).quiet().text())

describe("the dependency folders kept out of a contestant's changes", () => {
  // A project that ignores `*.pyc` and not `__pycache__/` has each cache file as an ignored root
  // and the folder as none. A `__pycache__/` exclude made the folder one root in the contestant, so
  // the copy check found it extra and its files missing, and failed every battle (December 19).
  test("leave a cache folder whose files the checkout ignores listed as the checkout lists it", async () => {
    await Effect.gen(function* () {
      const { checkout, contestant, host } = yield* contestantOf("*.pyc\n", [
        "tests/__pycache__/test_app.cpython-314.pyc",
        "tools/__pycache__/tool.cpython-314-pytest-9.0.3.pyc",
      ])
      const roots = yield* Effect.promise(() => listIgnoredRoots(checkout))
      expect(roots).toEqual([
        "tests/__pycache__/test_app.cpython-314.pyc",
        "tools/__pycache__/tool.cpython-314-pytest-9.0.3.pyc",
      ])
      expect(yield* Effect.promise(() => listIgnoredRoots(contestant))).toEqual(roots)
      expect(yield* dependencyExcludes(host)).toEqual(["node_modules/", ".venv/"])
      // The project's rule still hides the caches the contestant writes, and the exclude still
      // hides a package installed below the root.
      yield* Effect.promise(async () => {
        await write(contestant, "src/__pycache__/app.cpython-314.pyc")
        await write(contestant, "qa/node_modules/tool/index.js")
      })
      expect(yield* status(contestant)).toBe("")
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 60_000)

  // Git refuses every path of a `check-ignore` call when one lies beyond a symbolic link.
  test("leave the cache folder listed as the checkout lists it when the checkout's .venv is a link", async () => {
    await Effect.gen(function* () {
      const { checkout, contestant, host } = yield* contestantOf(
        "*.pyc\n.venv\n",
        ["tests/__pycache__/test_app.cpython-314.pyc"],
        async (root) => {
          await mkdir(path.join(root, "shared-venv"))
          await writeFile(path.join(root, "shared-venv", "pyvenv.cfg"), "home = /usr/bin\n")
          await symlink("shared-venv", path.join(root, ".venv"))
        },
      )
      expect(yield* dependencyExcludes(host)).toEqual(["node_modules/", ".venv/"])
      expect(yield* Effect.promise(() => listIgnoredRoots(contestant))).toEqual(
        yield* Effect.promise(() => listIgnoredRoots(checkout)),
      )
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 60_000)

  test("hide the dependency folders a contestant makes in a checkout that ignores none of them", async () => {
    await Effect.gen(function* () {
      // Ignored only at the root, as in the project whose battle counted qa/node_modules.
      const { contestant, host } = yield* contestantOf("/node_modules\n", [])
      expect(yield* dependencyExcludes(host)).toEqual(["node_modules/", ".venv/", "__pycache__/"])
      yield* Effect.promise(async () => {
        await write(contestant, "qa/node_modules/tool/index.js")
        await write(contestant, "tools/.venv/pyvenv.cfg")
        await write(contestant, "src/__pycache__/app.cpython-314.pyc")
      })
      expect(yield* status(contestant)).toBe("")
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 60_000)

  // Rules that ignore the folders themselves list them as the exclude does, so it stays as it was.
  test("stay excluded where the checkout's rules ignore the folders themselves", async () => {
    await Effect.gen(function* () {
      for (const gitignore of ["node_modules/\n__pycache__/\n.venv\n", "*.pyc\n__pycache__/\n"]) {
        const { checkout, contestant, host } = yield* contestantOf(gitignore, [
          "tests/__pycache__/test_app.cpython-314.pyc",
        ])
        expect(yield* dependencyExcludes(host)).toEqual(["node_modules/", ".venv/", "__pycache__/"])
        expect(yield* Effect.promise(() => listIgnoredRoots(contestant))).toEqual(
          yield* Effect.promise(() => listIgnoredRoots(checkout)),
        )
      }
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  }, 60_000)
})
