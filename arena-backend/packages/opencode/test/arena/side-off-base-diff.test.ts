import { $ } from "bun"
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import {
  changedBetweenBases,
  compare,
  comparisonFiles,
  finalize,
  readComparisonFile,
  snapshotBase,
} from "../../src/arena/git"
import { Git } from "../../src/git"

// Each test runs dozens of Git commands: about a second here, past the default 5 s on Windows, where
// starting a process is slow. The other Git tests in this folder allow the same 90 s.
setDefaultTimeout(90_000)

const layer = LayerNode.compile(LayerNode.group([Git.node]))

const write = async (root: string, file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await fs.writeFile(path.join(root, file), text)
}
const revParse = async (cwd: string, rev: string) => (await $`git rev-parse ${rev}`.cwd(cwd).quiet().text()).trim()

/**
 * A repository whose open PR forked from an older main: main then changed `other/` after the fork.
 * The battle's base is main's tip; the prompt asks to build on the PR.
 */
async function stackedPR(run: (repo: { tmp: string; root: string; base: string; forkPoint: string }) => Promise<void>) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arena-off-base-")))
  const root = path.join(tmp, "canonical")
  try {
    await fs.mkdir(root)
    await $`git init -q -b main`.cwd(root).quiet()
    await $`git config user.name test && git config user.email test@localhost && git config commit.gpgsign false`
      .cwd(root)
      .quiet()
    await write(root, "task/module.ts", "export const task = 1\n")
    await write(root, "other/lib.ts", "export const lib = 'v1'\n")
    await $`git add -A && git commit -q -m old-main`.cwd(root).quiet()
    const forkPoint = await revParse(root, "HEAD")
    await $`git checkout -q -b pr`.cwd(root).quiet()
    await write(root, "feature/pr.ts", "export const pr = true\n")
    await $`git add -A && git commit -q -m pr`.cwd(root).quiet()
    await $`git checkout -q main`.cwd(root).quiet()
    await write(root, "other/lib.ts", "export const lib = 'v2'\nexport const more = 2\n")
    await write(root, "other/added-on-main.ts", "export const added = 'main'\n")
    await $`git add -A && git commit -q -m main-moves-on`.cwd(root).quiet()
    await run({ tmp, root, base: await revParse(root, "HEAD"), forkPoint })
  } finally {
    const worktrees = await $`git worktree list --porcelain`.cwd(root).quiet().nothrow().text()
    for (const line of worktrees.split("\n")) {
      const dir = line.startsWith("worktree ") ? line.slice("worktree ".length) : undefined
      if (dir && dir !== root) await $`git worktree remove --force ${dir}`.cwd(root).quiet().nothrow()
    }
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

const changed = (files: readonly { file: string; additionsB: number; deletionsB: number }[]) =>
  files.filter((file) => file.additionsB > 0 || file.deletionsB > 0).map((file) => file.file)

test("measures a side that branched from an older PR from where its history meets the base", () =>
  stackedPR(async ({ tmp, root, base, forkPoint }) => {
    const sideA = path.join(tmp, "a")
    const sideB = path.join(tmp, "b")
    for (const dir of [sideA, sideB]) await $`git worktree add -q --detach ${dir} ${base}`.cwd(root).quiet()
    // A merges the PR into the base, then does the task.
    await $`git merge -q --no-edit pr`.cwd(sideA).quiet()
    await write(sideA, "task/module.ts", "export const task = 'A'\n")
    await $`git add -A && git commit -q -m task-a`.cwd(sideA).quiet()
    // B starts its own branch from the PR's tip and does the same task. It never touches other/.
    await $`git checkout -q -b b-work pr`.cwd(sideB).quiet()
    await write(sideB, "task/module.ts", "export const task = 'B'\n")
    await $`git add -A && git commit -q -m task-b`.cwd(sideB).quiet()

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const a = yield* finalize({ worktree: sideA, baseSHA: base, permanentRef: "refs/battles/off-base/a" })
        const b = yield* finalize({ worktree: sideB, baseSHA: base, permanentRef: "refs/battles/off-base/b" })
        const input = {
          canonical: root,
          baseCommit: base,
          aCommit: a.finalCommit,
          bCommit: b.finalCommit,
          aFrom: a.changesFrom,
          bFrom: b.changesFrom,
        }
        return {
          a,
          b,
          evidence: yield* compare(input),
          listed: yield* comparisonFiles(input),
          task: yield* readComparisonFile({ ...input, file: "task/module.ts" }),
          lib: yield* readComparisonFile({ ...input, file: "other/lib.ts" }).pipe(Effect.flip),
          gained: yield* changedBetweenBases({ canonical: root, from: b.changesFrom, to: base }),
        }
      }).pipe(Effect.provide(layer), Effect.scoped),
    )

    expect(out.a.baseIsAncestor).toBe(true)
    expect(out.a.changesFrom).toBe(base)
    expect(out.b.baseIsAncestor).toBe(false)
    expect(out.b.changesFrom).toBe(forkPoint)

    // Difference summary: B's patch and file facts hold the PR and its task, nothing from main.
    const credited = (side: "changedA" | "changedB") =>
      out.evidence.fileFacts.filter((fact) => fact[side]).map((fact) => fact.file)
    expect(credited("changedB")).toEqual(["feature/pr.ts", "task/module.ts"])
    expect(credited("changedA")).toEqual(["feature/pr.ts", "task/module.ts"])
    expect(out.evidence.baseToB).toContain("diff --git a/task/module.ts ")
    expect(out.evidence.baseToB).not.toContain("other/")
    expect(out.evidence.fileFacts.find((fact) => fact.file === "feature/pr.ts")?.sameResult).toBe(true)
    // The direct A/B difference still shows that B's result lacks main's later work.
    expect(out.evidence.patch).toContain("diff --git a/other/lib.ts ")
    expect(out.gained).toEqual(["other/added-on-main.ts", "other/lib.ts"])

    // Files changed tab, its file reads, and the pane totals and metrics.
    expect(out.listed.files.map((file) => file.file)).toEqual(["feature/pr.ts", "task/module.ts"])
    expect(changed(out.listed.files)).toEqual(["feature/pr.ts", "task/module.ts"])
    expect(out.task.divergence.status).toBe("diverging")
    expect(out.lib.message).toContain("Neither contestant changed other/lib.ts")
    expect(out.b.diff.map((stat) => stat.file)).toEqual(["feature/pr.ts", "task/module.ts"])
  }))

test("measures a side that stays on the battle's branch or head from the base, rewrites included", () =>
  stackedPR(async ({ tmp, root, base }) => {
    // Free main so a side can hold it, as an isolated contestant checkout holds the battle's branch.
    await $`git checkout -q --detach`.cwd(root).quiet()
    const onBranch = path.join(tmp, "on-branch")
    const detached = path.join(tmp, "detached")
    await $`git worktree add -q ${onBranch} main`.cwd(root).quiet()
    await $`git worktree add -q --detach ${detached} ${base}`.cwd(root).quiet()
    // Winning moves the battle's branch (or the detached head) to these, so main's later work does go.
    await $`git reset -q --hard pr`.cwd(onBranch).quiet()
    await write(onBranch, "task/module.ts", "export const task = 'C'\n")
    await $`git add -A && git commit -q -m task-c`.cwd(onBranch).quiet()
    await $`git checkout -q --detach pr`.cwd(detached).quiet()
    await write(detached, "task/module.ts", "export const task = 'D'\n")
    await $`git add -A && git commit -q -m task-d`.cwd(detached).quiet()

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const c = yield* finalize({
          worktree: onBranch,
          baseSHA: base,
          permanentRef: "refs/battles/on-base/a",
          battleBranch: "main",
        })
        const d = yield* finalize({ worktree: detached, baseSHA: base, permanentRef: "refs/battles/on-base/b" })
        const input = { canonical: root, baseCommit: base, aCommit: c.finalCommit, bCommit: d.finalCommit }
        return { c, d, listed: yield* comparisonFiles({ ...input, aFrom: c.changesFrom, bFrom: d.changesFrom }) }
      }).pipe(Effect.provide(layer), Effect.scoped),
    )

    const everything = ["feature/pr.ts", "other/added-on-main.ts", "other/lib.ts", "task/module.ts"]
    for (const side of [out.c, out.d]) {
      expect(side.baseIsAncestor).toBe(false)
      expect(side.changesFrom).toBe(base)
      expect(side.diff.map((stat) => stat.file)).toEqual(everything)
    }
    expect(changed(out.listed.files)).toEqual(everything)
  }))

test("measures a side that left the base's line from the fork point plus the developer's uncommitted work", async () => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arena-off-base-dirty-")))
  const root = path.join(tmp, "canonical")
  try {
    await fs.mkdir(root)
    await $`git init -q -b main`.cwd(root).quiet()
    await $`git config user.name test && git config user.email test@localhost && git config commit.gpgsign false`
      .cwd(root)
      .quiet()
    await write(root, "README.md", "# project\n")
    await $`git add -A && git commit -q -m one`.cwd(root).quiet()
    const forkPoint = await revParse(root, "HEAD")
    await write(root, "second.txt", "second\n")
    await $`git add -A && git commit -q -m two`.cwd(root).quiet()
    const frozenHead = await revParse(root, "HEAD")
    // The developer's uncommitted work: an edit, a staged new file and an untracked one.
    const dirty = {
      "README.md": "# project with changed words\n",
      "alpha.txt": "alpha\n",
      "branchcheck.txt": "check\n",
    }
    for (const [file, text] of Object.entries(dirty)) await write(root, file, text)
    await $`git add alpha.txt`.cwd(root).quiet()

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = yield* snapshotBase({ canonical: root, permanentRef: "refs/battles/dirty/base" })
        const sides = { a: path.join(tmp, "a"), b: path.join(tmp, "b") }
        for (const [side, dir] of Object.entries(sides)) {
          // The side's checkout starts at the frozen head with the developer's work in it.
          yield* Effect.promise(async () => {
            await $`git worktree add -q --detach ${dir} ${frozenHead}`.cwd(root).quiet()
            for (const [file, text] of Object.entries(dirty)) await write(dir, file, text)
            // Both sides branch off the older commit, as the QA prompt asked; the work comes along.
            await $`git checkout -q -b side-old-${side} HEAD~1`.cwd(dir).quiet()
            await write(dir, "side.txt", "x\n")
            await $`git add side.txt && git commit -q -m side`.cwd(dir).quiet()
          })
        }
        const finalized = (side: "a" | "b") =>
          finalize({
            worktree: sides[side],
            baseSHA: snapshot.baseCommit,
            frozenHead: snapshot.canonicalHead,
            canonical: root,
            permanentRef: `refs/battles/dirty/${side}`,
            battleBranch: "main",
          })
        const a = yield* finalized("a")
        const b = yield* finalized("b")
        const input = {
          canonical: root,
          baseCommit: snapshot.baseCommit,
          aCommit: a.finalCommit,
          bCommit: b.finalCommit,
          aFrom: a.changesFrom,
          bFrom: b.changesFrom,
        }
        return {
          snapshot,
          a,
          b,
          evidence: yield* compare(input),
          listed: yield* comparisonFiles(input),
          gained: yield* changedBetweenBases({ canonical: root, from: a.changesFrom, to: snapshot.baseCommit }),
        }
      }).pipe(Effect.provide(layer), Effect.scoped),
    )

    expect(out.snapshot.clean).toBe(false)
    for (const side of [out.a, out.b]) {
      expect(side.baseIsAncestor).toBe(false)
      // The start is the fork point carrying the developer's work, kept under a private ref.
      expect(side.changesFrom).not.toBe(forkPoint)
      expect(await revParse(root, `${side.changesFrom}^`)).toBe(forkPoint)
      expect(side.changesFromRef).toBe(`${side.permanentRef}-from-${side.changesFrom}`)
      expect(await revParse(root, side.changesFromRef!)).toBe(side.changesFrom)
      expect(side.diff.map((stat) => stat.file)).toEqual(["side.txt"])
    }
    // Files changed and the difference summary credit the sides with side.txt only.
    expect(out.listed.files.map((file) => file.file)).toEqual(["side.txt"])
    expect(out.evidence.fileFacts.filter((fact) => fact.changedA || fact.changedB).map((fact) => fact.file)).toEqual([
      "side.txt",
    ])
    // What the base gained since that start is its own commit, not the developer's work.
    expect(out.gained).toEqual(["second.txt"])
  } finally {
    const worktrees = await $`git worktree list --porcelain`.cwd(root).quiet().nothrow().text()
    for (const line of worktrees.split("\n")) {
      const dir = line.startsWith("worktree ") ? line.slice("worktree ".length) : undefined
      if (dir && dir !== root) await $`git worktree remove --force ${dir}`.cwd(root).quiet().nothrow()
    }
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
