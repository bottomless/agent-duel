import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { finalize, prepareContestantState, snapshotBase } from "../../src/arena/git"
import { Git } from "../../src/git"
import { tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Git.node])))

// What cargo writes into `target/CACHEDIR.TAG`.
const CARGO_TAG =
  "Signature: 8a477f597d28d172789f06886806bc55\n" +
  "# This file is a cache directory tag created by cargo.\n" +
  "# For information about cache directory tags see https://bford.info/cachedir/\n"

const scopedTmpdir = (options?: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

const write = (root: string, file: string, content: string | Uint8Array) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), content)
  })

const exists = (root: string, file: string) =>
  Effect.promise(() =>
    fs.access(path.join(root, file)).then(
      () => true,
      () => false,
    ),
  )

/**
 * A contestant worktree of a checkout `setup` prepares. The machine's global excludes file could
 * ignore `target/` itself, so the checkout reads an empty one: these projects do not ignore it.
 */
const battle = (setup?: (canonical: string) => Promise<void>) =>
  Effect.gen(function* () {
    const canonical = yield* scopedTmpdir({ git: true })
    const candidate = yield* scopedTmpdir()
    const excludes = path.join(canonical.path, ".git", "test-excludes")
    yield* Effect.promise(async () => {
      await fs.writeFile(excludes, "")
      await $`git config core.excludesFile ${excludes}`.cwd(canonical.path).quiet()
      await setup?.(canonical.path)
    })
    const base = yield* snapshotBase({ canonical: canonical.path })
    yield* Effect.promise(() =>
      $`git worktree add --detach ${candidate.path} ${base.frozenHead}`.cwd(canonical.path).quiet(),
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => $`git worktree remove --force ${candidate.path}`.cwd(canonical.path).quiet().nothrow()).pipe(
        Effect.ignore,
      ),
    )
    yield* prepareContestantState({
      worktree: candidate.path,
      frozenHead: base.frozenHead,
      indexTree: base.indexTree,
      workingTree: base.baseTree,
    })
    return { canonical: canonical.path, candidate: candidate.path, base }
  })

type Battle = Effect.Success<ReturnType<typeof battle>>

/** Save the side the way the engine saves it: the early vote's loser, or a side a vote may apply. */
const save = (side: Battle, leaveOutCaches: boolean, ref = "refs/battles/caches/b") =>
  finalize({
    worktree: side.candidate,
    baseSHA: side.base.baseCommit,
    frozenHead: side.base.frozenHead,
    permanentRef: ref,
    ...(leaveOutCaches ? { leaveOutCaches } : {}),
  })

/** What the result changed against the base, as `A\tpath` lines. */
const changes = (side: Battle, commit: string) =>
  Effect.promise(async () =>
    (await $`git diff --no-renames --name-status ${side.base.baseCommit} ${commit}`.cwd(side.canonical).quiet().text())
      .trim()
      .split("\n")
      .filter(Boolean),
  )

/** A Rust crate with its source and the build cargo leaves in `target/`. */
const rustBuild = (root: string, at = "") =>
  Effect.gen(function* () {
    yield* write(root, `${at}Cargo.toml`, '[package]\nname = "game"\nversion = "0.1.0"\n')
    yield* write(root, `${at}src/main.rs`, "fn main() {}\n")
    yield* write(root, `${at}target/CACHEDIR.TAG`, CARGO_TAG)
    yield* write(root, `${at}target/.rustc_info.json`, "{}\n")
    yield* write(root, `${at}target/debug/game.exe`, new Uint8Array([0x4d, 0x5a, 0, 1, 2, 3]))
    yield* write(root, `${at}target/debug/incremental/game-1/s-1/query-cache.bin`, new Uint8Array([1, 2, 3]))
  })

describe("ArenaGit leaves an early vote loser's tagged caches out", () => {
  it.live("leaves out a Rust cache nobody asked for and keeps the source beside it", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* rustBuild(side.candidate)

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toEqual(["target"])
      expect(yield* changes(side, result.finalCommit)).toEqual(["A\tCargo.toml", "A\tsrc/main.rs"])
      // Only the saved result changes: the side's files stay where they are.
      expect(yield* exists(side.candidate, "target/debug/game.exe")).toBe(true)
    }),
  )

  it.live("keeps the whole build in a result a vote may apply", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* rustBuild(side.candidate)

      const result = yield* save(side, false)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toEqual([
        "A\tCargo.toml",
        "A\tsrc/main.rs",
        "A\ttarget/.rustc_info.json",
        "A\ttarget/CACHEDIR.TAG",
        "A\ttarget/debug/game.exe",
        "A\ttarget/debug/incremental/game-1/s-1/query-cache.bin",
      ])
    }),
  )

  it.live("leaves out tagged frames and keeps untagged test output", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* write(side.candidate, "qa/check.spec.ts", "test('page', () => {})\n")
      yield* write(side.candidate, "qa/frames/CACHEDIR.TAG", CARGO_TAG)
      yield* write(side.candidate, "qa/frames/0001.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
      yield* write(side.candidate, "test-results/trace.zip", new Uint8Array([0x50, 0x4b, 3, 4]))

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toEqual(["qa/frames"])
      expect(yield* changes(side, result.finalCommit)).toEqual(["A\tqa/check.spec.ts", "A\ttest-results/trace.zip"])
    }),
  )

  it.live("keeps generated files the project tracks, even under a tag", () =>
    Effect.gen(function* () {
      const side = yield* battle(async (canonical) => {
        await fs.mkdir(path.join(canonical, "dist"))
        await fs.writeFile(path.join(canonical, "dist/bundle.js"), "export const v = 1\n")
        await $`git add dist/bundle.js && git commit -q -m dist`.cwd(canonical).quiet()
      })
      yield* write(side.candidate, "dist/bundle.js", "export const v = 2\n")
      yield* write(side.candidate, "dist/CACHEDIR.TAG", CARGO_TAG)
      yield* write(side.candidate, "dist/chunk.js", "export {}\n")

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toEqual([
        "A\tdist/CACHEDIR.TAG",
        "M\tdist/bundle.js",
        "A\tdist/chunk.js",
      ])
    }),
  )

  it.live("keeps a tagged cache the checkout already had and records no deletion of it", () =>
    Effect.gen(function* () {
      // The developer built in a checkout that does not ignore `target/`, so the base holds it.
      const side = yield* battle(async (canonical) => {
        await fs.mkdir(path.join(canonical, "target/debug"), { recursive: true })
        await fs.writeFile(path.join(canonical, "target/CACHEDIR.TAG"), CARGO_TAG)
        await fs.writeFile(path.join(canonical, "target/debug/old.bin"), "old\n")
      })
      expect(side.base.clean).toBe(false)
      yield* write(side.candidate, "src/lib.rs", "pub fn f() {}\n")
      yield* write(side.candidate, "target/debug/new.bin", "new\n")

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toEqual(["A\tsrc/lib.rs", "A\ttarget/debug/new.bin"])
    }),
  )

  it.live("keeps a tagged directory once the side staged a file in it", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* rustBuild(side.candidate)
      yield* write(side.candidate, "target/release/game.exe", "release\n")
      yield* Effect.promise(() => $`git add target/release/game.exe`.cwd(side.candidate).quiet())

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toContain("A\ttarget/release/game.exe")
      expect(yield* changes(side, result.finalCommit)).toContain("A\ttarget/debug/game.exe")
    }),
  )

  it.live("keeps a directory whose tag lacks the signature", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* write(side.candidate, "notes/CACHEDIR.TAG", "Not a cache: these notes are mine.\n")
      yield* write(side.candidate, "notes/plan.md", "# Plan\n")
      yield* write(side.candidate, "short/CACHEDIR.TAG", "Signature: 8a477f59")

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toEqual([
        "A\tnotes/CACHEDIR.TAG",
        "A\tnotes/plan.md",
        "A\tshort/CACHEDIR.TAG",
      ])
    }),
  )

  it.live("names only the outermost tagged directory and never the checkout itself", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* write(side.candidate, "CACHEDIR.TAG", CARGO_TAG)
      yield* write(side.candidate, "app.txt", "app\n")
      yield* rustBuild(side.candidate, "crates/game/")
      yield* write(side.candidate, "crates/game/target/debug/CACHEDIR.TAG", CARGO_TAG)

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toEqual(["crates/game/target"])
      expect(yield* changes(side, result.finalCommit)).toEqual([
        "A\tCACHEDIR.TAG",
        "A\tapp.txt",
        "A\tcrates/game/Cargo.toml",
        "A\tcrates/game/src/main.rs",
      ])
    }),
  )

  it.live("compares a tagged directory with the base without case", () =>
    Effect.gen(function* () {
      const side = yield* battle(async (canonical) => {
        await fs.mkdir(path.join(canonical, "Target"))
        await fs.writeFile(path.join(canonical, "Target/README.md"), "kept\n")
        await $`git add Target/README.md && git commit -q -m target`.cwd(canonical).quiet()
      })
      yield* write(side.candidate, "target/CACHEDIR.TAG", CARGO_TAG)
      yield* write(side.candidate, "target/cache.bin", "cache\n")

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect((yield* changes(side, result.finalCommit)).some((line) => line.endsWith("/cache.bin"))).toBe(true)
    }),
  )

  // Windows needs a privilege to make a symlink.
  ;(process.platform === "win32" ? it.live.skip : it.live)("keeps a directory whose tag is a link", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* write(side.candidate, "real.tag", CARGO_TAG)
      yield* write(side.candidate, "linked/data.bin", "data\n")
      yield* Effect.promise(() => fs.symlink("../real.tag", path.join(side.candidate, "linked/CACHEDIR.TAG")))

      const result = yield* save(side, true)

      expect(result.leftOutCaches).toBeUndefined()
      expect(yield* changes(side, result.finalCommit)).toContain("A\tlinked/data.bin")
    }),
  )
})

describe("ArenaGit saves an early vote loser again after a restart", () => {
  it.live("a save repeated after a restart lands on the same result", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* rustBuild(side.candidate)
      const first = yield* save(side, true)

      const again = yield* finalize({
        worktree: side.candidate,
        baseSHA: side.base.baseCommit,
        frozenHead: side.base.frozenHead,
        permanentRef: "refs/battles/caches/b",
        expectedPermanentCommit: first.finalCommit,
        expectedFinalIndexTree: first.finalIndexTree,
        leaveOutCaches: true,
      })

      expect(again.finalCommit).toBe(first.finalCommit)
      expect(again.leftOutCaches).toEqual(["target"])
    }),
  )

  it.live("a save an older build left with the cache moves to the result without it", () =>
    Effect.gen(function* () {
      const side = yield* battle()
      yield* rustBuild(side.candidate)
      // The older build saved everything before the engine stopped.
      const older = yield* save(side, false)

      const resumed = yield* finalize({
        worktree: side.candidate,
        baseSHA: side.base.baseCommit,
        frozenHead: side.base.frozenHead,
        permanentRef: "refs/battles/caches/b",
        expectedPermanentCommit: older.finalCommit,
        expectedFinalIndexTree: older.finalIndexTree,
        leaveOutCaches: true,
      })

      expect(resumed.finalCommit).not.toBe(older.finalCommit)
      expect(yield* changes(side, resumed.finalCommit)).toEqual(["A\tCargo.toml", "A\tsrc/main.rs"])
      const ref = yield* Effect.promise(() => $`git rev-parse refs/battles/caches/b`.cwd(side.canonical).quiet().text())
      expect(ref.trim()).toBe(resumed.finalCommit)
    }),
  )
})
