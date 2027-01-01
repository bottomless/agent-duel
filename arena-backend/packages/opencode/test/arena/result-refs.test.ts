import { $ } from "bun"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { basename, dirname, join } from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import {
  allocateBattleBaseRef,
  finalize,
  importResultRef,
  importResultRefs,
  importWinnerRef,
  nextUnclaimedTurnIndex,
  refRoot,
  selectResult,
  snapshotBase,
} from "@/arena/git"
import { Git } from "@/git"

const git = LayerNode.compile(Git.node)
function run<A, E>(effect: Effect.Effect<A, E, Git.Service>) {
  return Effect.runPromise(effect.pipe(Effect.provide(git)))
}
async function revision(repo: string, ref: string) {
  return (await $`git rev-parse --verify ${ref}`.cwd(repo).quiet().text()).trim()
}

let parent: string
let canonical: string
let source: string
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "arena-result-refs-"))
  canonical = join(parent, "canonical")
  source = join(parent, "source")
  for (const repo of [canonical, source]) {
    await $`git init -q ${repo}`.quiet()
    await $`git config user.name Test`.cwd(repo).quiet()
    await $`git config user.email test@localhost`.cwd(repo).quiet()
    await $`git config commit.gpgSign false`.cwd(repo).quiet()
    await $`git commit -qm initial --allow-empty`.cwd(repo).quiet()
  }
})
afterEach(() => rm(parent, { recursive: true, force: true }))

test("a reused turn index preserves both incarnations' results and the legacy refs", async () => {
  const ordinal = { chatID: "chat", turnIndex: 4 }
  const legacy = "refs/battles/31e06f7d89feb99a/turn-4"
  expect(refRoot(ordinal)).toBe(legacy) // No stored base snapshot on the earliest turns.
  const attempts = [`${legacy}/base`, allocateBattleBaseRef("chat", 4), allocateBattleBaseRef("chat", 4)]
  const results = []
  for (const permanentRef of attempts) {
    await writeFile(join(canonical, "starting-point"), permanentRef)
    const base = await run(snapshotBase({ canonical, permanentRef }))
    const root = refRoot({
      ...ordinal,
      baseSnapshot: {
        canonicalHead: base.canonicalHead,
        tree: base.baseTree,
        indexTree: base.indexTree,
        permanentRef,
      },
    })
    expect(`${root}/base`).toBe(permanentRef)
    await $`git commit -qm ${permanentRef} --allow-empty`.cwd(source).quiet()
    const oid = await revision(source, "HEAD")
    const input = {
      canonical,
      sourceRepository: source,
      sourceRef: "HEAD",
      destinationRef: `${root}/a`,
      expectedCommit: oid,
    }
    expect(await run(importResultRef(input))).toBe(oid)
    expect(await run(importResultRef(input))).toBe(oid)
    await run(selectResult({ canonical, selectedRef: `${root}/selected`, resultCommit: oid }))
    results.push({ root, base: base.baseCommit, oid })
  }
  for (const result of results) {
    expect(await revision(canonical, `${result.root}/base`)).toBe(result.base)
    expect(await revision(canonical, `${result.root}/a`)).toBe(result.oid)
    expect(await revision(canonical, `${result.root}/selected`)).toBe(result.oid)
  }
})

test("result and winner imports never replace an unrelated object, even of a different type", async () => {
  const ref = "refs/battles/imported/a"
  const tree = await revision(canonical, "HEAD^{tree}")
  await $`git update-ref ${ref} ${tree}`.cwd(canonical).quiet()
  const oid = await revision(source, "HEAD")
  const input = { canonical, sourceRepository: source, sourceRef: "HEAD", destinationRef: ref }
  await expect(run(importResultRef({ ...input, expectedCommit: oid }))).rejects.toThrow("already points to")
  await expect(run(importWinnerRef({ ...input, expected: oid }))).rejects.toThrow("already points to")
  expect(await revision(canonical, ref)).toBe(tree)
})

test("a repeated winner-ref import keeps the annotated tag object without its host", async () => {
  await $`git tag -a v1 -m release`.cwd(source).quiet()
  const sourceRef = "refs/tags/v1"
  const expected = await revision(source, sourceRef)
  const destinationRef = "refs/battles/tags/a-refs/tags/v1"
  const input = { canonical, sourceRepository: source, sourceRef, destinationRef, expected }
  await run(importWinnerRef(input))
  await run(importWinnerRef({ ...input, sourceRepository: join(parent, "released-host") }))
  expect(await revision(canonical, destinationRef)).toBe(expected)
  expect((await $`git cat-file -t ${destinationRef}`.cwd(canonical).quiet().text()).trim()).toBe("tag")
})

test("racing first imports cannot both publish different commits", async () => {
  const first = await revision(source, "HEAD")
  await $`git commit --allow-empty -qm next`.cwd(source).quiet()
  const second = await revision(source, "HEAD")
  const destinationRef = "refs/battles/race/a"
  const imports = await Promise.allSettled(
    [first, second].map((oid) =>
      run(
        importResultRef({
          canonical,
          sourceRepository: source,
          sourceRef: oid,
          destinationRef,
          expectedCommit: oid,
        }),
      ),
    ),
  )
  const pinned = await revision(canonical, destinationRef)
  expect(imports.filter((result) => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: pinned }])
  expect(imports.filter((result) => result.status === "rejected")).toHaveLength(1)
})

test("only a continuing run's previous index tree can advance to a new one", async () => {
  const ref = "refs/battles/imported/a-index"
  const input = {
    canonical,
    sourceRepository: source,
    sourceRef: ref,
    destinationRef: ref,
    objectType: "tree" as const,
  }
  const previous = await revision(source, "HEAD^{tree}")
  await $`git update-ref ${ref} ${previous}`.cwd(source).quiet()
  await run(importResultRef({ ...input, expectedCommit: previous }))
  await writeFile(join(source, "staged.txt"), "continued\n")
  await $`git add staged.txt`.cwd(source).quiet()
  const next = (await $`git write-tree`.cwd(source).quiet().text()).trim()
  await $`git update-ref ${ref} ${next} ${previous}`.cwd(source).quiet()
  await expect(run(importResultRef({ ...input, expectedCommit: next }))).rejects.toThrow("already points to")
  const admitted = { ...input, expectedCommit: next, expectedDestinationCommit: previous }
  expect(await run(importResultRef(admitted))).toBe(next)
  expect(await run(importResultRef(admitted))).toBe(next)
  expect(await revision(canonical, ref)).toBe(next)
})

test("a batch imports every ref from each of its sources, all of them or none", async () => {
  const other = join(parent, "other")
  await $`git init -q ${other}`.quiet()
  await $`git -c user.name=Test -c user.email=test@localhost commit -qm other --allow-empty`.cwd(other).quiet()
  await $`git -c user.name=Test -c user.email=test@localhost tag -a v1 -m release`.cwd(source).quiet()
  const head = await revision(source, "HEAD")
  const tree = await revision(source, "HEAD^{tree}")
  const tag = await revision(source, "refs/tags/v1")
  const otherHead = await revision(other, "HEAD")
  await $`git update-ref refs/battles/batch/a-index ${tree}`.cwd(source).quiet()
  const refs = [
    {
      kind: "result",
      sourceRepository: source,
      sourceRef: "HEAD",
      destinationRef: "refs/battles/batch/a",
      expectedCommit: head,
    },
    {
      kind: "result",
      sourceRepository: source,
      sourceRef: "refs/battles/batch/a-index",
      destinationRef: "refs/battles/batch/a-index",
      expectedCommit: tree,
      objectType: "tree",
    },
    {
      kind: "winner",
      sourceRepository: source,
      sourceRef: "refs/tags/v1",
      destinationRef: "refs/battles/batch/a-refs/tags/v1",
      expected: tag,
    },
    {
      kind: "winner",
      sourceRepository: other,
      sourceRef: "HEAD",
      destinationRef: "refs/battles/batch/a-head",
      expected: otherHead,
    },
  ] as const
  expect(await run(importResultRefs({ canonical, refs }))).toEqual([head, tree, tag, otherHead])
  expect(await run(importResultRefs({ canonical, refs }))).toEqual([head, tree, tag, otherHead])
  for (const [ref, oid] of [
    ["refs/battles/batch/a", head],
    ["refs/battles/batch/a-index", tree],
    ["refs/battles/batch/a-refs/tags/v1", tag],
    ["refs/battles/batch/a-head", otherHead],
  ] as const) {
    expect(await revision(canonical, ref)).toBe(oid)
  }
  expect((await $`git cat-file -t refs/battles/batch/a-refs/tags/v1`.cwd(canonical).quiet().text()).trim()).toBe("tag")

  const format = "--format=%(refname)"
  const listed = async () =>
    (await $`git for-each-ref ${format} refs/battles/batch/`.cwd(canonical).quiet().text()).trim()
  const before = await listed()
  const taken = "refs/battles/batch/b-taken"
  await $`git update-ref ${taken} ${await revision(canonical, "HEAD")}`.cwd(canonical).quiet()
  const winner = (destinationRef: string, sourceRepository = source, expected = head) =>
    ({ kind: "winner", sourceRepository, sourceRef: "HEAD", destinationRef, expected }) as const
  await expect(
    run(importResultRefs({ canonical, refs: [winner("refs/battles/batch/b"), winner(taken, other, otherHead)] })),
  ).rejects.toThrow("already points to")
  await expect(
    run(
      importResultRefs({ canonical, refs: [winner("refs/battles/batch/c"), winner("refs/battles/batch/bad..name")] }),
    ),
  ).rejects.toThrow("invalid ref format")
  // Only git sees this one, while it writes: `d/x` cannot exist beside `d`. The ref before it in
  // the same transaction is not written either.
  const blocking = "refs/battles/batch/d"
  await $`git update-ref ${blocking} ${await revision(canonical, "HEAD")}`.cwd(canonical).quiet()
  await expect(
    run(importResultRefs({ canonical, refs: [winner("refs/battles/batch/a-written"), winner(`${blocking}/x`)] })),
  ).rejects.toThrow(blocking)
  expect(await listed()).toBe(`${before}\n${taken}\n${blocking}`.split("\n").sort().join("\n"))
})

test("importing a result brings the contents Git LFS stored in the contestant's host", async () => {
  const host = join(source, ".git")
  const lfs = join(canonical, ".git/lfs")
  const destinationRef = "refs/battles/lfs/a"
  const expected = await revision(source, "HEAD")
  const refs = [{ kind: "winner", sourceRepository: host, sourceRef: "HEAD", destinationRef, expected }] as const
  const save = () => run(importResultRefs({ canonical, host, refs }))
  /** Where Git LFS keeps a file with these contents, under their hash. */
  const object = (content: string) => {
    const oid = createHash("sha256").update(content).digest("hex")
    return join("objects", oid.slice(0, 2), oid.slice(2, 4), oid)
  }
  const store = async (repo: string, content: string, held = content) => {
    const file = join(repo, "lfs", object(content))
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, held)
  }
  const objects = async () => {
    const entries = await readdir(join(lfs, "objects"), { recursive: true, withFileTypes: true })
    return entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name)
  }

  // A project that doesn't use it gets no folder.
  await save()
  expect(await readdir(lfs).catch(() => undefined)).toBeUndefined()
  await $`git update-ref -d ${destinationRef}`.cwd(canonical).quiet()

  // Large enough for Bun to clone it, which keeps the time.
  const winner = "winner".repeat(50_000)
  await store(host, winner)
  await utimes(join(host, "lfs", object(winner)), 1, 1)
  await store(host, "in both")
  await store(join(canonical, ".git"), "in both")
  // Not what its name says, so the project would later get it in place of the right file.
  await store(host, "right", "wrong")
  if (process.platform !== "win32") {
    await symlink("nowhere", join(host, "lfs", object(winner), "..", "f".repeat(64)))
    await symlink("..", join(host, "lfs/objects/00"))
    // The developer keeps this one in a shared folder.
    await rename(join(lfs, object("in both")), join(lfs, "shared"))
    await symlink(join(lfs, "shared"), join(lfs, object("in both")))
  }
  await writeFile(join(lfs, "tmp"), "in the way")
  await expect(save()).rejects.toThrow("EEXIST")
  // The side can be saved again: nothing says its result is here.
  await expect(revision(canonical, destinationRef)).rejects.toThrow()
  expect(await objects()).toEqual([basename(object("in both"))])

  await rm(join(lfs, "tmp"))
  await save()
  expect(await revision(canonical, destinationRef)).toBe(expected)
  expect(await readFile(join(lfs, object(winner)), "utf8")).toBe(winner)
  // Git LFS removes a partial that looks over an hour old, also while it is being hashed.
  expect((await lstat(join(lfs, object(winner)))).mtimeMs).toBeGreaterThan(Date.now() - 60_000)
  expect((await objects()).sort()).toEqual([object(winner), object("in both")].map((file) => basename(file)).sort())
  expect(await readdir(join(lfs, "tmp"))).toEqual([])
  if (process.platform !== "win32") expect((await lstat(join(lfs, object("in both")))).isSymbolicLink()).toBe(true)

  // Large enough that something can take its name while the copy is checked.
  const large = "large".repeat(10_000_000)
  await store(host, large)
  const taken = join(lfs, object(large))
  await mkdir(dirname(taken), { recursive: true })
  const saving = save()
  while (!(await readdir(join(lfs, "tmp"))).some((name) => name.startsWith(basename(taken)))) await Bun.sleep(1)
  await writeFile(taken, "came first")
  await saving
  expect(await readFile(taken, "utf8")).toBe("came first")
  expect(await readdir(join(lfs, "tmp"))).toEqual([])
})

// A project with files never committed: only the snapshot holds them, and the result's own history does
// not reach it, so Git sent every file back on each save. One the side's copy had lost then failed the
// save although the side had not touched it.
for (const commits of [false, true]) {
  const project = `an uncommitted project${commits ? " the side committed" : ""}`
  test(`a save sends back only what a side changed in ${project}`, async () => {
    for (let i = 0; i < 40; i++) await writeFile(join(canonical, `file-${i}.txt`), `file ${i}\n`)
    const baseRef = "refs/battles/save/base"
    const base = await run(snapshotBase({ canonical, permanentRef: baseRef }))
    const side = join(parent, "side")
    await $`cp -R ${canonical} ${side}`.quiet()
    await writeFile(join(side, "file-1.txt"), "changed\n")
    if (commits) await $`git add -A && git commit -qm side`.cwd(side).quiet()
    const permanentRef = "refs/battles/save/a"
    const result = await run(
      finalize({
        worktree: side,
        canonical,
        baseSHA: base.baseCommit,
        frozenHead: base.frozenHead,
        baseRef,
        permanentRef,
      }),
    )
    const lost = await revision(side, `${base.baseTree}:file-30.txt`)
    await rm(join(side, ".git/objects", lost.slice(0, 2), lost.slice(2)), { force: true })
    const format = "--batch-check=%(objectname) %(objecttype)"
    const objects = async () =>
      new Set((await $`git cat-file --batch-all-objects ${format}`.cwd(canonical).quiet().text()).split("\n"))
    const save = () =>
      run(
        importResultRefs({
          canonical,
          base: base.baseCommit,
          refs: [
            {
              kind: "result",
              sourceRepository: side,
              sourceRef: permanentRef,
              destinationRef: permanentRef,
              expectedCommit: result.finalCommit,
            },
            {
              kind: "result",
              sourceRepository: side,
              sourceRef: result.finalIndexRef,
              destinationRef: result.finalIndexRef,
              expectedCommit: result.finalIndexTree,
              objectType: "tree",
            },
            {
              kind: "winner",
              sourceRepository: side,
              sourceRef: "HEAD",
              destinationRef: `${permanentRef}-head`,
              expected: result.rawHead,
            },
          ],
        }),
      )
    // Commits the side never had, as other chats' battles leave, must not crowd the snapshot out of
    // what Git is told the project has. Git gives up after a few hundred the side does not know.
    const later = Array.from(
      { length: 600 },
      (_, i) => `commit refs/later/${i}\ncommitter a <a> ${1_000_000_000 + i} +0000\ndata 0\nfrom ${base.canonicalHead}\n`,
    )
    await $`git fast-import --quiet < ${Buffer.from(later.join("\n"))}`.cwd(canonical).quiet()
    const before = await objects()
    expect(await save()).toEqual([result.finalCommit, result.finalIndexTree, result.rawHead])
    const added = [...(await objects())].filter((object) => !before.has(object))
    expect(added.filter((object) => object.endsWith(" blob"))).toEqual([
      `${await revision(side, `${result.finalCommit}:file-1.txt`)} blob`,
    ])
    await $`git fsck --connectivity-only --no-dangling`.cwd(canonical).quiet()
    expect(await $`git show ${result.finalCommit}:file-30.txt`.cwd(canonical).quiet().text()).toBe("file 30\n")
  })
}

test("the next unclaimed turn index is one past every turn namespace of the chat", async () => {
  expect(await run(nextUnclaimedTurnIndex({ canonical, chatID: "chat" }))).toBe(0)
  const head = await revision(canonical, "HEAD")
  const root = "refs/battles/31e06f7d89feb99a"
  for (const ref of [
    `${root}/turn-0/selected`,
    `${root}/turn-3-0b6e8f8e-2f5c-4a8e-9a43-6f2d4f0c9e11/a-head-${head}`,
    `${root}/single-agent/${"f".repeat(64)}`,
    `${root}/turn-9x/base`,
    "refs/battles/0000000000000000/turn-12/base",
  ]) {
    await $`git update-ref ${ref} ${head}`.cwd(canonical).quiet()
  }
  expect(await run(nextUnclaimedTurnIndex({ canonical, chatID: "chat" }))).toBe(4)
})
