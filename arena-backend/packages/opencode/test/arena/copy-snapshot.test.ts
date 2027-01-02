import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "fs/promises"
import { tmpdir } from "os"
import { basename, join } from "path"
import {
  applyIgnoredResync,
  clearIgnoredSeed,
  copyIgnoredSeed,
  createIgnoredContentSnapshot,
  differentlyLeftOut,
  fingerprintCopiedContent,
  ignoredRootsMismatch,
  listIgnoredRoots,
  matchCopiedContent,
  matchesIgnoredContentSnapshot,
  parseIgnoredRoots,
  PATCH_PATH_LIMIT,
  planIgnoredResync,
  recordIgnoredSeed,
  seedWorktreeIgnoredContent,
  type CopyManifest,
  type RootObservation,
  type SlotRootRecord,
} from "@/arena/copy-snapshot"
import {
  abandonLinkedBackTrees,
  dependencyStorePath,
  evictDependencyStore,
  holdBackgroundTrees,
  holdLinkedBackTrees,
  resolveDependencyLane,
  settleLinkedBackTrees,
} from "@/arena/dependency-store"
import { canCloneDirectory, copyDirectory } from "@/util/copy-tree"

const canClone = await canCloneDirectory(tmpdir())
/** File modes deny nothing to root, and Windows has none. */
const cannotDenyReads = process.platform === "win32" || process.getuid?.() === 0

async function repository(ignore = "ignored/\n*.secret\noutside-link\n") {
  const root = await mkdtemp(join(tmpdir(), "arena-copy-test-"))
  await $`git init -q ${root}`
  await $`git -C ${root} config user.email arena@example.test`
  await $`git -C ${root} config user.name Arena`
  await writeFile(join(root, "tracked.txt"), "tracked\n")
  await writeFile(join(root, ".gitignore"), ignore)
  await $`git -C ${root} add tracked.txt .gitignore`
  await $`git -C ${root} commit -qm initial`
  return root
}

async function contestant(name: string) {
  const directory = await mkdtemp(join(tmpdir(), `arena-${name}-test-`))
  await writeFile(join(directory, "tracked.txt"), "contestant tracked state\n")
  return directory
}

async function exists(path: string) {
  return (await lstat(path).catch(() => undefined)) !== undefined
}

describe("Arena ignored-content snapshot", () => {
  test("clones each ignored root whole into two identical contestants", async () => {
    const root = await repository()
    await mkdir(join(root, "ignored", "nested"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    await writeFile(join(root, "ignored", "nested", "two.txt"), "two\n")
    await symlink("one.txt", join(root, "ignored", "link"))
    await writeFile(join(root, "config.secret"), "secret\n")
    await mkdir(join(root, ".agent-duel", "worktrees", "private.git"), { recursive: true })
    await writeFile(join(root, ".agent-duel", "worktrees", "private.git", "HEAD"), "private\n")
    await writeFile(join(root, ".git", "info", "exclude"), "/.agent-duel/\n")
    const outside = await mkdtemp(join(tmpdir(), "arena-outside-test-"))
    await writeFile(join(outside, "outside.txt"), "outside\n")
    await symlink(join(outside, "outside.txt"), join(root, "outside-link"))

    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => [entry.relativePath, entry.type, entry.state])).toEqual([
      ["config.secret", "file", "copied"],
      ["ignored", "directory", "copied"],
      ["outside-link", "symlink", "omitted"],
    ])
    expect(manifest.entries.find((entry) => entry.relativePath === "outside-link")?.omissionReason).toBe("outside_root")

    const a = await contestant("a")
    const b = await contestant("b")
    const seededA = await copyIgnoredSeed({ targetRoot: a, manifest })
    const seededB = await copyIgnoredSeed({ targetRoot: b, manifest })
    expect(seededA.entries).toBe(2)
    if (canClone) expect(seededA.cloned).toBe(2)
    expect(seededB).toEqual(seededA)

    for (const directory of [a, b]) {
      expect(await readFile(join(directory, "tracked.txt"), "utf8")).toBe("contestant tracked state\n")
      expect(await readFile(join(directory, "ignored", "one.txt"), "utf8")).toBe("one\n")
      expect(await readFile(join(directory, "ignored", "nested", "two.txt"), "utf8")).toBe("two\n")
      expect((await lstat(join(directory, "ignored", "link"))).isSymbolicLink()).toBe(true)
      expect(await readFile(join(directory, "config.secret"), "utf8")).toBe("secret\n")
      expect(await exists(join(directory, "outside-link"))).toBe(false)
      expect(await exists(join(directory, ".agent-duel"))).toBe(false)
    }

    const fingerprint = await fingerprintCopiedContent({ targetRoot: a, manifest })
    expect(await fingerprintCopiedContent({ targetRoot: b, manifest })).toBe(fingerprint)
    await writeFile(join(a, "config.secret"), "changed\n")
    expect(await fingerprintCopiedContent({ targetRoot: a, manifest })).not.toBe(fingerprint)
  })

  test("bounds concurrent ignored-root clones", async () => {
    const root = await repository("*.secret\n")
    for (const name of ["one", "two", "three", "four"]) {
      await writeFile(join(root, `${name}.secret`), `${name}\n`)
    }
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const target = await contestant("parallel")
    let active = 0
    let maximum = 0

    const result = await copyIgnoredSeed({
      targetRoot: target,
      manifest,
      concurrency: 2,
      clone: async () => {
        active++
        maximum = Math.max(maximum, active)
        await new Promise((resolve) => setTimeout(resolve, 20))
        active--
        return "clonefile"
      },
    })

    expect(result).toEqual({ entries: 4, cloned: 4, copied: 0 })
    expect(maximum).toBe(2)
  })

  test("leaves a tracked file inside an ignored directory to the base tree", async () => {
    const root = await repository("build/\n")
    await mkdir(join(root, "build", "sub"), { recursive: true })
    await writeFile(join(root, "build", "keep.txt"), "canonical keep\n")
    await writeFile(join(root, "build", "sub", "out.js"), "out\n")
    await $`git -C ${root} add -f build/keep.txt`
    await $`git -C ${root} commit -qm keep`

    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath)).toEqual(["build/sub"])

    const a = await contestant("a")
    await mkdir(join(a, "build"), { recursive: true })
    await writeFile(join(a, "build", "keep.txt"), "contestant keep\n")
    await copyIgnoredSeed({ targetRoot: a, manifest })
    expect(await readFile(join(a, "build", "keep.txt"), "utf8")).toBe("contestant keep\n")
    expect(await readFile(join(a, "build", "sub", "out.js"), "utf8")).toBe("out\n")
  })

  test("lists a folder of ignored files and empty folders as the root a seeded worktree lists", async () => {
    const root = await repository(".DS_Store\n")
    await mkdir(join(root, "docs", "notes", "plans"), { recursive: true })
    await mkdir(join(root, "docs", "notes", "specs"), { recursive: true })
    await writeFile(join(root, "docs", "notes", ".DS_Store"), "finder\n")
    await writeFile(join(root, "docs", "notes", "specs", ".DS_Store"), "finder\n")

    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath)).toEqual(["docs"])

    // Git keeps no empty folder, so a worktree at the same commit holds only what the seed brings.
    const worktree = join(await mkdtemp(join(tmpdir(), "arena-empty-folder-test-")), "contestant")
    await $`git -C ${root} worktree add -q --detach ${worktree}`
    await copyIgnoredSeed({ targetRoot: worktree, manifest })
    expect(await listIgnoredRoots(worktree)).toEqual(["docs"])
    expect(await exists(join(worktree, "docs", "notes", "plans"))).toBe(true)
  })

  test("copies an ignored folder that holds no file", async () => {
    const root = await repository(".DS_Store\nlogs/\ncache/\n")
    await mkdir(join(root, "logs"), { recursive: true })
    await mkdir(join(root, "cache", "a", "b"), { recursive: true })
    await mkdir(join(root, "docs", "notes", "plans"), { recursive: true })
    await writeFile(join(root, "docs", "notes", ".DS_Store"), "finder\n")

    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath).sort()).toEqual(["cache", "docs", "logs"])

    const worktree = join(await mkdtemp(join(tmpdir(), "arena-empty-folder-test-")), "contestant")
    await $`git -C ${root} worktree add -q --detach ${worktree}`
    await copyIgnoredSeed({ targetRoot: worktree, manifest })
    expect((await listIgnoredRoots(worktree)).sort()).toEqual(["cache", "docs", "logs"])
    expect(await exists(join(worktree, "logs"))).toBe(true)
    expect(await exists(join(worktree, "cache", "a", "b"))).toBe(true)
  })

  test("omits ignored roots that contain registered Git worktrees", async () => {
    const root = await repository(".worktrees/\ncache/\n")
    const nested = join(root, ".worktrees", "secondary")
    await $`git -C ${root} worktree add -q -b secondary ${nested}`
    await mkdir(join(root, "cache"), { recursive: true })
    await writeFile(join(root, "cache", "value.txt"), "cache\n")

    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.find((entry) => entry.relativePath === ".worktrees")).toMatchObject({
      state: "omitted",
      omissionReason: "nested_worktree",
    })
    expect(manifest.entries.find((entry) => entry.relativePath === "cache")?.state).toBe("copied")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(true)

    const target = await contestant("nested-worktree")
    await copyIgnoredSeed({ targetRoot: target, manifest })
    expect(await exists(join(target, ".worktrees"))).toBe(false)
    expect(await readFile(join(target, "cache", "value.txt"), "utf8")).toBe("cache\n")

    await $`git -C ${root} worktree remove --force ${nested}`
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, "ordinary.txt"), "ordinary\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(false)
  })

  test("replaces a leftover tree at a seed path instead of nesting the seed inside it", async () => {
    const root = await repository()
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })

    const a = await contestant("a")
    await mkdir(join(a, "ignored"), { recursive: true })
    await writeFile(join(a, "ignored", "stale.txt"), "stale\n")
    const trash = join(await mkdtemp(join(tmpdir(), "arena-trash-test-")), "trash")
    await copyIgnoredSeed({ targetRoot: a, manifest, trash })
    expect(await readFile(join(a, "ignored", "one.txt"), "utf8")).toBe("one\n")
    expect(await exists(join(a, "ignored", "stale.txt"))).toBe(false)
    expect(await exists(join(a, "ignored", "ignored"))).toBe(false)
  })

  test("applies the byte limits only where the filesystem cannot clone", async () => {
    const root = await repository()
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "big.bin"), "x".repeat(64))
    await writeFile(join(root, "config.secret"), "secret\n")
    const policy = { ignoredFileMaxBytes: 32, ignoredTotalMaxBytes: 32 }

    const plain = await createIgnoredContentSnapshot({ canonical: root, policy, clone: async () => undefined })
    expect(plain.entries.find((entry) => entry.relativePath === "ignored")).toMatchObject({
      state: "omitted",
      omissionReason: "ignored_total_limit",
    })
    expect(plain.entries.find((entry) => entry.relativePath === "config.secret")).toMatchObject({
      state: "copied",
      method: "copy",
      logicalBytes: 7,
    })
    const a = await contestant("a")
    const seeded = await copyIgnoredSeed({ targetRoot: a, manifest: plain, clone: async () => undefined })
    expect(seeded).toEqual({ entries: 1, cloned: 0, copied: 1 })
    expect(await readFile(join(a, "config.secret"), "utf8")).toBe("secret\n")
    expect(await exists(join(a, "ignored"))).toBe(false)

    if (!canClone) return
    const cloned = await createIgnoredContentSnapshot({ canonical: root, policy })
    expect(cloned.entries.every((entry) => entry.state === "copied")).toBe(true)
    expect(cloned.entries.find((entry) => entry.relativePath === "ignored")?.logicalBytes).toBe(0)
  })

  test("hardlinks dependency roots beyond the plain-copy cap without calling clone on non-CoW volumes", async () => {
    const root = await repository("node_modules/\n.venv/\ndist/\n*.secret\n")
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true })
    await mkdir(join(root, "node_modules", ".cache", "vite"), { recursive: true })
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "x".repeat(128))
    await writeFile(join(root, "node_modules", ".package-lock.json"), '{"lockfileVersion":3}\n')
    await writeFile(join(root, "node_modules", ".cache", "vite", "chunk.js"), "cached\n")
    await mkdir(join(root, ".venv", "lib"), { recursive: true })
    await writeFile(join(root, ".venv", "lib", "mod.py"), "y".repeat(128))
    await writeFile(join(root, ".venv", "pyvenv.cfg"), "home = /usr/bin\n")
    await mkdir(join(root, "dist"), { recursive: true })
    await writeFile(join(root, "dist", "bundle.js"), "z".repeat(64))
    await writeFile(join(root, "config.secret"), "secret\n")

    let cloneCalls = 0
    const noCowClone = async () => {
      cloneCalls++
      return undefined
    }
    const policy = { ignoredFileMaxBytes: 32, ignoredTotalMaxBytes: 32 }
    const manifest = await createIgnoredContentSnapshot({
      canonical: root,
      policy,
      clone: noCowClone,
      scan: true,
    })
    // Only the initial probe tried `clone`; non-CoW entries honour that answer.
    expect(cloneCalls).toBe(1)

    expect(manifest.entries.find((entry) => entry.relativePath === "node_modules")).toMatchObject({
      state: "copied",
      method: "hardlink",
      logicalBytes: 0,
    })
    expect(manifest.entries.find((entry) => entry.relativePath === ".venv")).toMatchObject({
      state: "copied",
      method: "hardlink",
      logicalBytes: 0,
    })
    // Non-dependency build folders still obey the plain-copy byte cap.
    expect(manifest.entries.find((entry) => entry.relativePath === "dist")).toMatchObject({
      state: "omitted",
      omissionReason: "ignored_total_limit",
    })
    expect(manifest.entries.find((entry) => entry.relativePath === "config.secret")).toMatchObject({
      state: "copied",
      method: "copy",
      logicalBytes: 7,
    })

    const a = join(await mkdtemp(join(tmpdir(), "arena-hardlink-a-")), "slot-a")
    const b = join(await mkdtemp(join(tmpdir(), "arena-hardlink-b-")), "slot-b")
    const a2 = join(await mkdtemp(join(tmpdir(), "arena-hardlink-a2-")), "generation-2-a")
    await $`git clone -q ${root} ${a}`
    await $`git clone -q ${root} ${b}`
    await $`git clone -q ${root} ${a2}`

    const seededA = await copyIgnoredSeed({ targetRoot: a, manifest, clone: noCowClone })
    const recordsA = await recordIgnoredSeed({ targetRoot: a, manifest })
    const seededB = await copyIgnoredSeed({ targetRoot: b, manifest, clone: noCowClone })
    const seededA2 = await copyIgnoredSeed({ targetRoot: a2, manifest, clone: noCowClone })
    // Neither seed retried `clone` after the snapshot recorded `hardlink` and `copy`.
    expect(cloneCalls).toBe(1)
    expect(seededA).toEqual({ entries: 3, cloned: 2, copied: 1 })
    expect(seededB).toEqual({ entries: 3, cloned: 2, copied: 1 })
    expect(seededA2).toEqual({ entries: 3, cloned: 2, copied: 1 })

    // Contestants never share an inode with the user's checkout or with their opponent side,
    // while same-lane slots share the Arena store lane's inode.
    const canonicalPkgIno = (await lstat(join(root, "node_modules", "pkg", "index.js"))).ino
    const sideAPkgIno = (await lstat(join(a, "node_modules", "pkg", "index.js"))).ino
    const sideBPkgIno = (await lstat(join(b, "node_modules", "pkg", "index.js"))).ino
    const sideA2PkgIno = (await lstat(join(a2, "node_modules", "pkg", "index.js"))).ino
    expect(sideAPkgIno).not.toBe(canonicalPkgIno)
    expect(sideBPkgIno).not.toBe(canonicalPkgIno)
    expect(sideAPkgIno).not.toBe(sideBPkgIno)
    expect(sideAPkgIno).toBe(sideA2PkgIno)
    expect((await lstat(join(a, "node_modules", ".package-lock.json"))).ino).not.toBe(
      (await lstat(join(a2, "node_modules", ".package-lock.json"))).ino,
    )
    expect(await exists(join(a, "node_modules", ".cache"))).toBe(false)

    // Removing other slots decrements st_nlink (updating ctime on shared lane inodes), yet side A's
    // scanned resync keeps both hardlinked dependency trees without re-linking them.
    await rm(b, { recursive: true, force: true })
    await rm(a2, { recursive: true, force: true })
    const unwatched: RootObservation = { complete: false, changed: new Set(), reason: "no watcher" }
    const resyncPlan = await planIgnoredResync({
      targetRoot: a,
      manifest,
      slotRoots: await listIgnoredRoots(a),
      records: recordsA,
      canonical: unwatched,
      slot: unwatched,
    })
    expect(resyncPlan.keep.sort()).toEqual([".venv", "config.secret", "node_modules"])
    expect(resyncPlan.reclone).toEqual([])

    // Patching a changed package file under a hardlinked root syncs it through the isolated lane,
    // never linking directly to the user's checkout.
    await writeFile(join(root, "node_modules", "pkg", "added.js"), "added\n")
    const updatedManifest = await createIgnoredContentSnapshot({ canonical: root, policy, clone: noCowClone })
    cloneCalls = 0
    const patchPlan = await planIgnoredResync({
      targetRoot: a,
      manifest: updatedManifest,
      slotRoots: await listIgnoredRoots(a),
      records: recordsA,
      canonical: {
        complete: true,
        changed: new Set(["node_modules"]),
        paths: new Map([["node_modules", new Set(["pkg/added.js"])]]),
      },
      slot: quiet,
    })
    expect([...patchPlan.patch.keys()]).toEqual(["node_modules"])
    const patched = await applyIgnoredResync({
      targetRoot: a,
      manifest: updatedManifest,
      plan: patchPlan,
      clone: noCowClone,
    })
    expect(cloneCalls).toBe(0)
    expect(patched.patched).toBe(1)
    expect(await readFile(join(a, "node_modules", "pkg", "added.js"), "utf8")).toBe("added\n")
    expect((await lstat(join(a, "node_modules", "pkg", "added.js"))).ino).not.toBe(
      (await lstat(join(root, "node_modules", "pkg", "added.js"))).ino,
    )
  })

  test("isolates in-place mutations from the checkout and opponent, and self-heals lanes and kept spares", async () => {
    const root = await repository("node_modules/\n.agent-duel/\n")
    await mkdir(join(root, "node_modules", "lodash"), { recursive: true })
    await mkdir(join(root, "node_modules", "better-sqlite3", "build", "Release"), { recursive: true })
    await writeFile(join(root, "node_modules", "lodash", "lodash.js"), "export const v = 'clean'\n")
    await writeFile(
      join(root, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"),
      "abi-128\n",
    )

    const noCowClone = async () => undefined
    const manifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone })

    // Build two anonymous spares concurrently in `_spares/`: they must take separate lanes.
    const sparesDir = join(root, ".agent-duel", "worktrees", "_spares")
    const spare0 = join(sparesDir, "spare-aaaa1111")
    const spare1 = join(sparesDir, "spare-bbbb2222")
    await mkdir(sparesDir, { recursive: true })
    await Promise.all([$`git clone -q ${root} ${spare0}`, $`git clone -q ${root} ${spare1}`])
    await Promise.all([
      copyIgnoredSeed({ targetRoot: spare0, manifest, clone: noCowClone }),
      copyIgnoredSeed({ targetRoot: spare1, manifest, clone: noCowClone }),
    ])
    expect((await lstat(join(spare0, "node_modules", "lodash", "lodash.js"))).ino).not.toBe(
      (await lstat(join(spare1, "node_modules", "lodash", "lodash.js"))).ino,
    )
    const spare0Records = await recordIgnoredSeed({ targetRoot: spare0, manifest })

    // Seed an active battle pair (`chat-1/a` and `chat-1/b`).
    const chat1 = join(root, ".agent-duel", "worktrees", "chat-1")
    const sideA = join(chat1, "a")
    const sideB = join(chat1, "b")
    await mkdir(chat1, { recursive: true })
    await Promise.all([$`git clone -q ${root} ${sideA}`, $`git clone -q ${root} ${sideB}`])
    await copyIgnoredSeed({ targetRoot: sideA, manifest, clone: noCowClone })
    await copyIgnoredSeed({ targetRoot: sideB, manifest, clone: noCowClone })

    // Simulate in-place postinstall / shell overwrite inside Side A (O_TRUNC without unlink).
    await writeFile(join(sideA, "node_modules", "lodash", "lodash.js"), "export const v = 'mutated-in-place'\n")
    await writeFile(
      join(sideA, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"),
      "abi-130\n",
    )

    // Neither the user's checkout nor Opponent Side B sees either write.
    expect(await readFile(join(root, "node_modules", "lodash", "lodash.js"), "utf8")).toBe("export const v = 'clean'\n")
    expect(
      await readFile(join(root, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"), "utf8"),
    ).toBe("abi-128\n")
    expect(await readFile(join(sideB, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'clean'\n",
    )
    expect(
      await readFile(join(sideB, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"), "utf8"),
    ).toBe("abi-128\n")

    // Pre-warmed `spare0` (even when its own slot watcher saw no write!) self-heals on resync keep,
    // without overwriting retained Side A's mutated file.
    const quietObs: RootObservation = { complete: true, changed: new Set() }
    const keepPlan = await planIgnoredResync({
      targetRoot: spare0,
      manifest,
      slotRoots: await listIgnoredRoots(spare0),
      records: spare0Records,
      canonical: quietObs,
      slot: quietObs,
    })
    await applyIgnoredResync({ targetRoot: spare0, manifest, plan: keepPlan, clone: noCowClone })
    expect(await readFile(join(spare0, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'clean'\n",
    )
    expect(await readFile(join(sideA, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'mutated-in-place'\n",
    )

    // A brand-new battle pair also receives pristine files, and reverse-direction in-place rebuilds
    // in the user's checkout do not mutate existing sides until a new snapshot refreshes the store.
    const nextSideA = join(chat1, "generation-2-a")
    await $`git clone -q ${root} ${nextSideA}`
    await copyIgnoredSeed({ targetRoot: nextSideA, manifest, clone: noCowClone })
    expect(await readFile(join(nextSideA, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'clean'\n",
    )

    await writeFile(join(root, "node_modules", "lodash", "lodash.js"), "export const v = 'user-rebuilt'\n")
    expect(await readFile(join(nextSideA, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'clean'\n",
    )
    const refreshed = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone })
    const sideAfterUserRebuild = join(chat1, "generation-3-a")
    await $`git clone -q ${root} ${sideAfterUserRebuild}`
    await copyIgnoredSeed({ targetRoot: sideAfterUserRebuild, manifest: refreshed, clone: noCowClone })
    expect(await readFile(join(sideAfterUserRebuild, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'user-rebuilt'\n",
    )

    // Multi-turn rename (`loser` -> generation-4-a, same-lane `spare` -> generation-4-b) moves `-b`
    // onto lane 1 so opponents never share files in later turns.
    const turn3A = join(chat1, "generation-3-side-a")
    const turn3B = join(chat1, "generation-3-side-b")
    const chatSpare = join(chat1, "spare-cccc3333")
    await Promise.all([
      $`git clone -q ${root} ${turn3A}`,
      $`git clone -q ${root} ${turn3B}`,
      $`git clone -q ${root} ${chatSpare}`,
    ])
    const scannedManifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone, scan: true })
    await copyIgnoredSeed({ targetRoot: turn3A, manifest: scannedManifest, clone: noCowClone })
    const rec3A = await recordIgnoredSeed({ targetRoot: turn3A, manifest: scannedManifest })
    await copyIgnoredSeed({ targetRoot: turn3B, manifest: scannedManifest, clone: noCowClone })
    await copyIgnoredSeed({ targetRoot: chatSpare, manifest: scannedManifest, clone: noCowClone })
    const recSpare = await recordIgnoredSeed({ targetRoot: chatSpare, manifest: scannedManifest })

    const turn4A = join(chat1, "generation-4-a")
    const turn4B = join(chat1, "generation-4-b")
    await settleLinkedBackTrees(root)
    await rename(turn3A, turn4A)
    await rename(chatSpare, turn4B)
    const unseen: RootObservation = { complete: false, changed: new Set(), reason: "scan only" }
    const plan4A = await planIgnoredResync({
      targetRoot: turn4A,
      manifest: scannedManifest,
      slotRoots: await listIgnoredRoots(turn4A),
      records: rec3A,
      canonical: unseen,
      slot: unseen,
    })
    const plan4B = await planIgnoredResync({
      targetRoot: turn4B,
      manifest: scannedManifest,
      slotRoots: await listIgnoredRoots(turn4B),
      records: recSpare,
      canonical: unseen,
      slot: unseen,
    })
    await applyIgnoredResync({ targetRoot: turn4A, manifest: scannedManifest, plan: plan4A, clone: noCowClone })
    await applyIgnoredResync({ targetRoot: turn4B, manifest: scannedManifest, plan: plan4B, clone: noCowClone })
    expect((await lstat(join(turn4A, "node_modules", "lodash", "lodash.js"))).ino).not.toBe(
      (await lstat(join(turn4B, "node_modules", "lodash", "lodash.js"))).ino,
    )
    await writeFile(join(turn4A, "node_modules", "lodash", "lodash.js"), "export const v = 'turn4-a-only'\n")
    expect(await readFile(join(turn4B, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'user-rebuilt'\n",
    )

    // User-owned Paseo worktrees (`seedWorktreeIgnoredContent`) receive plain copies on non-CoW volumes,
    // copy dependency roots larger than the battle plain-copy cap, and never share inodes with battle lanes.
    if (!canClone) {
      await writeFile(
        join(root, "paseo.json"),
        JSON.stringify({ worktree: { arenaCopy: { ignoredFileMaxBytes: 8, ignoredTotalMaxBytes: 8 } } }),
      )
      const userWt = join(await mkdtemp(join(tmpdir(), "arena-user-wt-")), "my-feature")
      await $`git clone -q ${root} ${userWt}`
      await seedWorktreeIgnoredContent({ source: root, target: userWt })
      await rm(join(root, "paseo.json"), { force: true })
      const battleA = join(chat1, "generation-5-a")
      const battleB = join(chat1, "generation-5-b")
      await Promise.all([$`git clone -q ${root} ${battleA}`, $`git clone -q ${root} ${battleB}`])
      await copyIgnoredSeed({ targetRoot: battleA, manifest: scannedManifest, clone: noCowClone })
      await copyIgnoredSeed({ targetRoot: battleB, manifest: scannedManifest, clone: noCowClone })
      await writeFile(join(battleA, "node_modules", "lodash", "lodash.js"), "export const v = 'battle-5-a'\n")
      await writeFile(join(battleB, "node_modules", "lodash", "lodash.js"), "export const v = 'battle-5-b'\n")
      expect(await readFile(join(userWt, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
        "export const v = 'user-rebuilt'\n",
      )
    }

    // Switching a spare onto the opposite lane after a nested package edit refreshes that target lane
    // from the checkout instead of serving stale files (`stale.ts` / `stale2.ts`).
    await writeFile(join(root, "node_modules", "lodash", "lodash.js"), "export const v = 'before-edit'\n")
    let staleManifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone, scan: true })
    const oldSpare = join(sparesDir, "spare-old-1")
    await $`git clone -q ${root} ${oldSpare}`
    await copyIgnoredSeed({ targetRoot: oldSpare, manifest: staleManifest, clone: noCowClone })
    const oldSpareRec = await recordIgnoredSeed({ targetRoot: oldSpare, manifest: staleManifest })

    await writeFile(join(root, "node_modules", "lodash", "lodash.js"), "export const v = 'after-nested-user-edit'\n")
    staleManifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone, scan: true })
    const newSpare = join(sparesDir, "spare-new-2")
    await $`git clone -q ${root} ${newSpare}`
    await copyIgnoredSeed({ targetRoot: newSpare, manifest: staleManifest, clone: noCowClone })
    const newSpareRec = await recordIgnoredSeed({ targetRoot: newSpare, manifest: staleManifest })

    const adoptedA = join(chat1, "generation-6-a")
    const adoptedB = join(chat1, "generation-6-b")
    await settleLinkedBackTrees(root)
    await rename(newSpare, adoptedA)
    await rename(oldSpare, adoptedB)
    const plan6A = await planIgnoredResync({
      targetRoot: adoptedA,
      manifest: staleManifest,
      slotRoots: await listIgnoredRoots(adoptedA),
      records: newSpareRec,
      canonical: unseen,
      slot: unseen,
    })
    const plan6B = await planIgnoredResync({
      targetRoot: adoptedB,
      manifest: staleManifest,
      slotRoots: await listIgnoredRoots(adoptedB),
      records: oldSpareRec,
      canonical: unseen,
      slot: unseen,
    })
    const res6A = await applyIgnoredResync({
      targetRoot: adoptedA,
      manifest: staleManifest,
      plan: plan6A,
      clone: noCowClone,
    })
    const res6B = await applyIgnoredResync({
      targetRoot: adoptedB,
      manifest: staleManifest,
      plan: plan6B,
      clone: noCowClone,
    })
    await matchCopiedContent({
      manifest: staleManifest,
      sides: [
        { targetRoot: adoptedA, records: res6A.records, leftOut: [] },
        { targetRoot: adoptedB, records: res6B.records, leftOut: [] },
      ],
      clone: noCowClone,
    })
    expect(await readFile(join(adoptedA, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'after-nested-user-edit'\n",
    )
    expect(await readFile(join(adoptedB, "node_modules", "lodash", "lodash.js"), "utf8")).toBe(
      "export const v = 'after-nested-user-edit'\n",
    )

    // Evicting the checkout cleans up `.agent-duel/dependency-store`.
    expect(await exists(dependencyStorePath(root))).toBe(true)
    await evictDependencyStore(root)
    expect(await exists(dependencyStorePath(root))).toBe(false)
  })

  test("keeps the store lane each adopted side holds, and never gives both sides of a pair one lane", async () => {
    const root = await repository("node_modules/\n.agent-duel/\n")
    await mkdir(join(root, "node_modules", "lodash"), { recursive: true })
    await writeFile(join(root, "node_modules", "lodash", "lodash.js"), "export const v = 1\n")
    const noCowClone = async () => undefined
    const manifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone })
    const entry = manifest.entries.find((item) => item.relativePath === "node_modules")
    expect(entry?.state === "copied" && entry.method).toBe("hardlink")

    const unseen: RootObservation = { complete: false, changed: new Set(), reason: "scan" }
    const worktrees = join(root, ".agent-duel", "worktrees")
    const inode = async (directory: string) =>
      (await lstat(join(directory, "node_modules", "lodash", "lodash.js"), { bigint: true })).ino
    const seed = async (directory: string) => {
      await $`git clone -q ${root} ${directory}`
      await copyIgnoredSeed({ targetRoot: directory, manifest, clone: noCowClone })
      return await recordIgnoredSeed({ targetRoot: directory, manifest })
    }
    const adopt = async (directory: string, records: Awaited<ReturnType<typeof seed>>) => {
      const plan = await planIgnoredResync({
        targetRoot: directory,
        manifest,
        slotRoots: await listIgnoredRoots(directory),
        records,
        canonical: unseen,
        slot: unseen,
      })
      await applyIgnoredResync({ targetRoot: directory, manifest, plan, clone: noCowClone })
    }

    // The names `x-0` and `x-1` pick the lane, so each round hands the pair the spares it means to.
    const spares = join(worktrees, "_spares")
    await mkdir(spares, { recursive: true })
    const laneInode: bigint[] = []
    for (const [round, lanes] of [
      [0, 1],
      [1, 0],
      [0, 0],
      [1, 1],
    ].entries()) {
      const chat = join(worktrees, `chat-${round}x`)
      await mkdir(chat, { recursive: true })
      const sides = [join(chat, "generation-1-a"), join(chat, "generation-1-b")]
      const held: bigint[] = []
      const recordsBySide = new Map<string, Awaited<ReturnType<typeof seed>>>()
      for (const [index, lane] of lanes.entries()) {
        const spare = join(spares, `round${round}s${index}-${lane}`)
        const records = await seed(spare)
        await settleLinkedBackTrees(root)
        held.push((laneInode[lane!] ??= await inode(spare)))
        expect(await inode(spare)).toBe(laneInode[lane!]!)
        await rename(spare, sides[index]!)
        recordsBySide.set(sides[index]!, records)
      }
      await Promise.all(sides.map((side) => adopt(side, recordsBySide.get(side)!)))
      const after = await Promise.all(sides.map(inode))
      expect(after[0]).not.toBe(after[1]!)
      // Spares from different lanes stay as they came, crossed or not; of two from one lane, one moves.
      const moved = after.filter((ino, index) => ino !== held[index]).length
      expect(moved).toBe(lanes[0] === lanes[1] ? 1 : 0)
    }

    // One side adopts a spare while the other is copied from nothing.
    for (const lane of [0, 1]) {
      const chat = join(worktrees, `chat-mixed-${lane}x`)
      await mkdir(chat, { recursive: true })
      const spare = join(spares, `mixed${lane}-${lane}`)
      const records = await seed(spare)
      const adopted = join(chat, "generation-1-a")
      const created = join(chat, "generation-1-b")
      await rename(spare, adopted)
      await Promise.all([adopt(adopted, records), seed(created)])
      expect(await inode(adopted)).not.toBe(await inode(created))
    }
  })

  test("gives a side one store lane for all its dependency roots", async () => {
    const root = await repository("node_modules/\n.agent-duel/\n")
    const roots = ["node_modules", "packages/app/node_modules"]
    await mkdir(join(root, "packages", "app"), { recursive: true })
    await writeFile(join(root, "packages", "app", "package.json"), "{}\n")
    await $`git add packages && git commit -q -m app`.cwd(root)
    for (const relativePath of roots) {
      await mkdir(join(root, relativePath, "lodash"), { recursive: true })
      await writeFile(join(root, relativePath, "lodash", "lodash.js"), "export const v = 1\n")
    }
    const noCowClone = async () => undefined
    const manifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone })
    const chat = join(root, ".agent-duel", "worktrees", "chat-rootsx")
    await mkdir(chat, { recursive: true })

    // The adopted side holds `lane-1` in one root and lost the other, whose lane its name suggests.
    const spare = join(chat, "spare-1")
    await $`git clone -q ${root} ${spare}`
    await copyIgnoredSeed({ targetRoot: spare, manifest, clone: noCowClone })
    await settleLinkedBackTrees(root)
    await rm(join(spare, "node_modules"), { recursive: true })
    const [left, right] = [join(chat, "generation-1-a"), join(chat, "generation-1-b")]
    await rename(spare, left)
    const lanes = async (side: string) => {
      const taken: number[] = []
      for (const relativePath of roots) taken.push(await resolveDependencyLane(root, relativePath, side))
      return taken
    }
    const held = await lanes(left)
    expect(held[0]).toBe(held[1]!)
    expect(await lanes(right)).toEqual(held.map((lane) => 1 - lane))
  })

  describe("a lane linked back from the worktree that got its first copy", () => {
    const noCowClone = async () => undefined
    const holds: Array<() => void> = []
    const holdBackground = () => {
      const release = holdBackgroundTrees()
      holds.push(release)
      return release
    }
    afterEach(() => {
      for (const release of holds.splice(0)) release()
    })
    const names = ["edited", "replaced", "deleted", "kept"]
    const checkout = async () => {
      const root = await repository("node_modules/\n.agent-duel/\n")
      const modules = join(root, "node_modules")
      await mkdir(join(modules, "pkg"), { recursive: true })
      for (const name of names) await writeFile(join(modules, "pkg", `${name}.js`), `checkout ${name}\n`)
      await writeFile(join(modules, ".package-lock.json"), "{}\n")
      await mkdir(join(root, "packages"))
      await writeFile(join(root, "packages", "index.js"), "export {}\n")
      await $`git add packages && git commit -q -m packages`.cwd(root)
      await symlink(join(root, "packages"), join(modules, "workspace"), "junction")
      const manifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone })
      const entry = manifest.entries.find((item) => item.relativePath === "node_modules")
      expect(entry?.state === "copied" && entry.method).toBe("hardlink")
      const worktrees = join(root, ".agent-duel", "worktrees", "chatx")
      await mkdir(worktrees, { recursive: true })
      const clone = async (name: string) => {
        await $`git clone -q ${root} ${join(worktrees, name)}`
        return join(worktrees, name)
      }
      const seed = async (name: string) => {
        const directory = await clone(name)
        await copyIgnoredSeed({ targetRoot: directory, manifest, clone: noCowClone })
        return directory
      }
      const lane = async (side: string) => {
        const [key] = (await readdir(dependencyStorePath(root))).filter((name) => !name.startsWith("."))
        return join(dependencyStorePath(root), key ?? "no-lane-yet", `lane-${side === "a" ? 0 : 1}`, "tree")
      }
      return { root, manifest, clone, seed, lane }
    }
    const inode = async (tree: string, name = "kept") =>
      (await lstat(join(tree, "pkg", `${name}.js`), { bigint: true })).ino
    const contents = (tree: string) =>
      Promise.all(names.map((name) => readFile(join(tree, "pkg", `${name}.js`), "utf8").catch(() => undefined)))
    const fromCheckout = names.map((name) => `checkout ${name}\n`)
    const storeStaging = (root: string) =>
      readdir(join(dependencyStorePath(root), ".staging")).catch(() => [] as string[])

    test("leaves the worktree, its lane and the next worktree sharing one copy, apart from the checkout", async () => {
      const { root, seed, lane } = await checkout()
      const first = await seed("generation-1-a")
      expect(await contents(join(first, "node_modules"))).toEqual(fromCheckout)
      expect(await realpath(join(first, "node_modules", "workspace"))).not.toBe(await realpath(join(root, "packages")))
      await settleLinkedBackTrees(root)
      const copy = await inode(join(first, "node_modules"))
      expect(copy).not.toBe(await inode(join(root, "node_modules")))
      expect(await inode(await lane("a"))).toBe(copy)
      expect(await inode(join(await seed("generation-2-a"), "node_modules"))).toBe(copy)
      expect(await inode(join(await seed("generation-1-b"), "node_modules"))).not.toBe(copy)
      // npm rewrites its own lockfile in place, so nobody shares that one.
      const lockfile = async (tree: string) => (await lstat(join(tree, ".package-lock.json"), { bigint: true })).ino
      expect(await lockfile(await lane("a"))).not.toBe(await lockfile(join(first, "node_modules")))
      await settleLinkedBackTrees(root)
      expect(await storeStaging(root)).toEqual([])
    })

    test("gives the next worktree the checkout's files, whatever the contestant did before the lane was back", async () => {
      const { root, seed, lane } = await checkout()
      const release = holdBackground()
      const first = await seed("generation-1-a")
      const pkg = join(first, "node_modules", "pkg")
      await writeFile(join(pkg, "edited.js"), "contestant\n")
      await rm(join(pkg, "replaced.js"))
      await writeFile(join(pkg, "replaced.js"), "contestant\n")
      await rm(join(pkg, "deleted.js"))
      await writeFile(join(pkg, "added.js"), "contestant\n")
      expect(await exists(await lane("a"))).toBe(false)
      release()
      await settleLinkedBackTrees(root)

      const next = join(await seed("generation-2-a"), "node_modules")
      expect(await contents(next)).toEqual(fromCheckout)
      expect(await exists(join(next, "pkg", "added.js"))).toBe(false)
      expect(await inode(next)).toBe(await inode(join(first, "node_modules")))
      for (const name of ["edited", "replaced"]) {
        expect(await inode(next, name)).not.toBe(await inode(join(first, "node_modules"), name))
      }
      expect(await contents(join(first, "node_modules"))).toEqual([
        "contestant\n",
        "contestant\n",
        undefined,
        "checkout kept\n",
      ])
      expect(await contents(join(root, "node_modules"))).toEqual(fromCheckout)
    })

    test("goes on from where the worktree was renamed to, and adopting it waits for nothing", async () => {
      const { root, manifest, seed, lane } = await checkout()
      const release = holdBackground()
      const spare = await seed("spare-0")
      const records = await recordIgnoredSeed({ targetRoot: spare, manifest })
      const adopted = join(spare, "..", "generation-1-a")
      const moved = await holdLinkedBackTrees(spare)
      await rename(spare, adopted)
      moved(adopted)
      const plan = await planIgnoredResync({
        targetRoot: adopted,
        manifest,
        slotRoots: await listIgnoredRoots(adopted),
        records,
        canonical: quiet,
        slot: quiet,
      })
      const applied = await applyIgnoredResync({ targetRoot: adopted, manifest, plan, clone: noCowClone })
      expect(applied.kept).toBe(1)
      expect(await exists(await lane("a"))).toBe(false)
      release()
      await settleLinkedBackTrees(root)
      expect(await inode(await lane("a"))).toBe(await inode(join(adopted, "node_modules")))
    })

    test("gives way to a send, except one that waits for this lane", async () => {
      const { root, manifest, clone, seed, lane } = await checkout()
      const release = holdBackground()
      await seed("generation-1-a")
      const spare = await clone("spare-1")
      let built = false
      const background = applyIgnoredResync({
        targetRoot: spare,
        manifest,
        plan: {
          discard: [],
          keep: [],
          patch: new Map(),
          reclone: ["node_modules"],
          records: new Map(),
          reasons: {},
        },
        clone: noCowClone,
        background: true,
      }).then(() => (built = true))
      await Bun.sleep(300)
      expect(built).toBe(false)
      expect(await exists(await lane("a"))).toBe(false)
      // Both lanes are held by work that stands aside, and a send needs one of each.
      const sides = await Promise.all([seed("generation-2-a"), seed("generation-2-b")])
      expect(await exists(await lane("a"))).toBe(true)
      for (const side of sides) expect(await contents(join(side, "node_modules"))).toEqual(fromCheckout)
      release()
      await background
      await settleLinkedBackTrees(root)
      expect(await inode(join(spare, "node_modules"))).toBe(await inode(join(sides[1]!, "node_modules")))
    })

    test("leaves no lane and nothing in staging when the worktree goes first", async () => {
      const { root, seed, lane } = await checkout()
      for (const removal of ["abandoned", "deleted", "evicted"]) {
        const release = holdBackground()
        const side = await seed(`${removal}-0`)
        if (removal === "abandoned") await abandonLinkedBackTrees(side)
        if (removal === "deleted") await rm(side, { recursive: true })
        if (removal === "evicted") await evictDependencyStore(root)
        release()
        await settleLinkedBackTrees(root)
        expect(await storeStaging(root)).toEqual([])
        if (removal === "evicted") expect(await exists(dependencyStorePath(root))).toBe(false)
        else expect(await exists(await lane("a"))).toBe(false)
      }
      const side = await seed("generation-1-a")
      await settleLinkedBackTrees(root)
      expect(await inode(await lane("a"))).toBe(await inode(join(side, "node_modules")))
    })

    test("clears the staging of an engine that is gone, and no other", async () => {
      const { root, seed } = await checkout()
      const gone = Bun.spawnSync(["git", "--version"]).pid
      const staging = join(dependencyStorePath(root), ".staging")
      await mkdir(join(staging, `${gone}-left`, "pkg"), { recursive: true })
      await mkdir(join(staging, `${process.ppid}-busy`), { recursive: true })
      await seed("generation-1-a")
      await settleLinkedBackTrees(root)
      for (let look = 0; look < 40 && (await exists(join(staging, `${gone}-left`))); look++) await Bun.sleep(25)
      expect(await storeStaging(root)).toEqual([`${process.ppid}-busy`])
    })
  })

  test("retargets workspace junctions inside a kept hardlinked node_modules when a spare or slot is renamed", async () => {
    const root = await repository("node_modules/\n.agent-duel/\n")
    await mkdir(join(root, "packages", "shared"), { recursive: true })
    await writeFile(join(root, "packages", "shared", "index.js"), "export const where = 'canonical'\n")
    await $`git -C ${root} add packages/shared/index.js`
    await $`git -C ${root} commit -qm shared`
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true })
    await mkdir(join(root, "node_modules", "@scope"), { recursive: true })
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "export const ok = 1\n")
    if (process.platform === "win32") {
      await symlink(join(root, "packages", "shared"), join(root, "node_modules", "@scope", "shared"), "junction")
    } else {
      await symlink(join(root, "packages", "shared"), join(root, "node_modules", "@scope", "shared"))
    }

    const noCowClone = async () => undefined
    const manifest = await createIgnoredContentSnapshot({ canonical: root, clone: noCowClone, scan: true })
    const spareDir = join(root, ".agent-duel", "worktrees", "_spares")
    const spare = join(spareDir, "spare-1")
    await mkdir(spareDir, { recursive: true })
    await $`git clone -q ${root} ${spare}`
    await writeFile(join(spare, "packages", "shared", "index.js"), "export const where = 'spare-1'\n")
    await copyIgnoredSeed({ targetRoot: spare, manifest, clone: noCowClone })
    const spareRecords = await recordIgnoredSeed({ targetRoot: spare, manifest })
    expect(await readFile(join(spare, "node_modules", "@scope", "shared", "index.js"), "utf8")).toContain("spare-1")

    // Worktree.adopt moves the spare slot to the chat's generation-1-a path by rename.
    const chatPool = join(root, ".agent-duel", "worktrees", "chat-1")
    const slotGen1 = join(chatPool, "generation-1-a")
    await mkdir(chatPool, { recursive: true })
    await settleLinkedBackTrees(root)
    await rename(spare, slotGen1)
    await writeFile(join(slotGen1, "packages", "shared", "index.js"), "export const where = 'generation-1-a'\n")

    const unwatched: RootObservation = { complete: false, changed: new Set(), reason: "no watcher" }
    const adoptPlan = await planIgnoredResync({
      targetRoot: slotGen1,
      manifest,
      slotRoots: await listIgnoredRoots(slotGen1),
      records: spareRecords,
      canonical: unwatched,
      slot: unwatched,
    })
    expect(adoptPlan.keep).toEqual(["node_modules"])
    expect(adoptPlan.reclone).toEqual([])

    const adopted = await applyIgnoredResync({
      targetRoot: slotGen1,
      manifest,
      plan: adoptPlan,
      clone: noCowClone,
    })
    expect(adopted.kept).toBe(1)
    expect(adopted.recloned).toBe(0)
    expect(await readFile(join(slotGen1, "node_modules", "@scope", "shared", "index.js"), "utf8")).toContain(
      "generation-1-a",
    )

    // And a subsequent scanned check at the adopted path still trusts the warm pair without recloning.
    const reusePlan = await planIgnoredResync({
      targetRoot: slotGen1,
      manifest,
      slotRoots: await listIgnoredRoots(slotGen1),
      records: adopted.records,
      canonical: unwatched,
      slot: unwatched,
    })
    expect(reusePlan.keep).toEqual(["node_modules"])
    expect(reusePlan.reclone).toEqual([])

    // Pair comparison (`matchCopiedContent`, #593) recognizes each side's self-worktree workspace junction as equal.
    const slotGen1B = join(chatPool, "generation-1-b")
    await $`git clone -q ${root} ${slotGen1B}`
    await copyIgnoredSeed({ targetRoot: slotGen1B, manifest, clone: noCowClone })
    const recordsB = await recordIgnoredSeed({ targetRoot: slotGen1B, manifest })
    const matched = await matchCopiedContent({
      manifest,
      sides: [
        { targetRoot: slotGen1, records: adopted.records, leftOut: [] },
        { targetRoot: slotGen1B, records: recordsB, leftOut: [] },
      ],
      clone: noCowClone,
    })
    expect(matched.paths).toEqual([])
    expect(matched.recopied.size).toBe(0)
  })

  test.skipIf(cannotDenyReads)("leaves out of both contestants alike what this process cannot read", async () => {
    // A root-owned file from a `sudo` run, or a folder a container wrote as another user.
    const root = await repository("secret/\nlocked/\n*.secret\n")
    await mkdir(join(root, "secret", "nested"), { recursive: true })
    await mkdir(join(root, "secret", "sealed"))
    await mkdir(join(root, "locked"))
    await writeFile(join(root, "secret", "ok.txt"), "ok\n")
    await writeFile(join(root, "secret", "nested", "deep.txt"), "deep\n")
    await writeFile(join(root, "secret", "key"), "key\n")
    await writeFile(join(root, "secret", "sealed", "inner.txt"), "inner\n")
    await writeFile(join(root, "locked", "data"), "data\n")
    await writeFile(join(root, "config.secret"), "secret\n")
    for (const path of ["secret/key", "secret/sealed", "locked", "config.secret"]) await chmod(join(root, path), 0)

    for (const clone of canClone ? [undefined, async () => undefined] : [async () => undefined]) {
      const manifest = await createIgnoredContentSnapshot({ canonical: root, clone })
      expect(manifest.entries.filter((entry) => entry.state === "copied").map((entry) => entry.relativePath)).toEqual([
        "secret",
      ])
      for (const path of ["config.secret", "locked"]) {
        expect(manifest.entries.find((entry) => entry.relativePath === path)).toMatchObject({
          state: "omitted",
          omissionReason: "copy_failed",
        })
      }

      for (const name of ["a", "b"]) {
        const side = await contestant(name)
        expect(await copyIgnoredSeed({ targetRoot: side, manifest, clone })).toMatchObject({ entries: 1 })
        expect(await readFile(join(side, "secret", "ok.txt"), "utf8")).toBe("ok\n")
        expect(await readFile(join(side, "secret", "nested", "deep.txt"), "utf8")).toBe("deep\n")
        for (const path of ["secret/key", "secret/sealed", "locked", "config.secret"]) {
          expect(await exists(join(side, path))).toBe(false)
        }
      }
    }

    // A root left out as unreadable stays left out while its own lstat holds.
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(true)
    await chmod(join(root, "config.secret"), 0o644)
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(false)
  })

  test("recognizes an unchanged source and rejects a changed one", async () => {
    const root = await repository()
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    const policy = { ignoredFileMaxBytes: 1024, ignoredTotalMaxBytes: 1024 }
    const manifest = await createIgnoredContentSnapshot({ canonical: root, policy })

    expect(await matchesIgnoredContentSnapshot({ canonical: root, policy, manifest })).toBe(true)
    expect(
      await matchesIgnoredContentSnapshot({
        canonical: root,
        policy: { ignoredFileMaxBytes: 512, ignoredTotalMaxBytes: 1024 },
        manifest,
      }),
    ).toBe(false)

    // A new entry directly under the tree changes the tree's own inode.
    await new Promise((resolve) => setTimeout(resolve, 20))
    await writeFile(join(root, "ignored", "two.txt"), "two\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, policy, manifest })).toBe(false)

    const again = await createIgnoredContentSnapshot({ canonical: root, policy })
    await writeFile(join(root, "config.secret"), "secret\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, policy, manifest: again })).toBe(false)
  })

  test("clears a seed by moving its trees to the trash", async () => {
    const root = await repository()
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    await writeFile(join(root, "config.secret"), "secret\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const a = await contestant("a")
    await copyIgnoredSeed({ targetRoot: a, manifest })

    const trash = join(await mkdtemp(join(tmpdir(), "arena-trash-test-")), "trash")
    await clearIgnoredSeed({ targetRoot: a, manifest, trash })
    expect(await exists(join(a, "ignored"))).toBe(false)
    expect(await exists(join(a, "config.secret"))).toBe(false)
    expect(await readFile(join(a, "tracked.txt"), "utf8")).toBe("contestant tracked state\n")
    expect(await readdir(trash).catch(() => undefined)).toBeDefined()
  })

  test("fails on a checkout that is not a repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "arena-non-git-test-"))
    await expect(createIgnoredContentSnapshot({ canonical: root })).rejects.toThrow()
  })
})

const quiet: RootObservation = { complete: true, changed: new Set() }

/** A kept worktree: a clone of the checkout, seeded and recorded the way a slot is. */
async function slot(root: string, manifest: CopyManifest) {
  const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
  await $`git clone -q ${root} ${directory}`
  await copyIgnoredSeed({ targetRoot: directory, manifest })
  return { directory, records: await recordIgnoredSeed({ targetRoot: directory, manifest }) }
}

/** The worktree's ignored roots, listed the way the sync lists them. */
async function listed(directory: string) {
  return await listIgnoredRoots(directory)
}

async function plan(
  directory: string,
  manifest: CopyManifest,
  records: ReadonlyMap<string, SlotRootRecord>,
  observations: { canonical?: RootObservation; slot?: RootObservation } = {},
) {
  return await planIgnoredResync({
    targetRoot: directory,
    manifest,
    slotRoots: await listed(directory),
    records,
    canonical: observations.canonical ?? quiet,
    slot: observations.slot ?? quiet,
  })
}

async function inode(path: string) {
  return (await lstat(path)).ino
}

describe("Arena ignored-content resync", () => {
  test("keeps the roots nothing touched and recreates symlinks", async () => {
    const root = await repository("ignored/\n*.secret\nlink-root\n")
    await mkdir(join(root, "ignored", "nested"), { recursive: true })
    await writeFile(join(root, "ignored", "nested", "one.txt"), "one\n")
    await writeFile(join(root, "config.secret"), "secret\n")
    await symlink("tracked.txt", join(root, "link-root"))
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    expect(Array.from(records.keys())).toEqual(["config.secret", "ignored", "link-root"])

    const decided = await plan(directory, manifest, records)
    expect(decided.keep).toEqual(["config.secret", "ignored"])
    expect(decided.reclone).toEqual(["link-root"])
    expect(decided.discard).toEqual([])
    expect(decided.reasons["link-root"]).toBe("a symlink root is always recreated")
    expect(decided.records.get("ignored")).toEqual(records.get("ignored"))
  })

  test("clones again every root it cannot prove unchanged, and says why", async () => {
    const root = await repository("ignored/\ncache/\n*.secret\n")
    for (const name of ["ignored", "cache"]) {
      await mkdir(join(root, name, "nested"), { recursive: true })
      await writeFile(join(root, name, "nested", "one.txt"), "one\n")
    }
    await writeFile(join(root, "config.secret"), "secret\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const reason = async (
      path: string,
      options: {
        records?: ReadonlyMap<string, SlotRootRecord>
        manifest?: CopyManifest
        canonical?: RootObservation
        slot?: RootObservation
      } = {},
    ) => {
      const decided = await plan(directory, options.manifest ?? manifest, options.records ?? records, options)
      return decided.keep.includes(path) ? "kept" : decided.reasons[path]
    }

    expect(await reason("ignored")).toBe("kept")
    const withoutRecord = new Map(records)
    withoutRecord.delete("ignored")
    expect(await reason("ignored", { records: withoutRecord })).toBe("no record of an earlier clone")
    const wrongType = new Map(records)
    wrongType.set("config.secret", { ...records.get("config.secret")!, type: "directory" })
    expect(await reason("config.secret", { records: wrongType })).toBe("was cloned as a directory")

    // Deep writes are the watches' to report; a root-level identity cannot see them.
    const incomplete = { complete: false, changed: new Set<string>() }
    const written = { complete: true, changed: new Set(["ignored", "config.secret"]) }
    expect(await reason("ignored", { canonical: incomplete })).toBe("the checkout was not watched for the whole window")
    expect(await reason("ignored", { canonical: written })).toBe("written to in the checkout since it was cloned")
    expect(await reason("ignored", { slot: incomplete })).toBe("the worktree was not watched for the whole window")
    expect(await reason("ignored", { slot: written })).toBe("written to in the worktree since it was cloned")
    // A file root's own identity changes with any edit, so the watches have nothing to add.
    expect(await reason("config.secret", { canonical: incomplete, slot: written })).toBe("kept")

    await Bun.sleep(20)
    await writeFile(join(directory, "ignored", "stray.txt"), "stray\n")
    expect(await reason("ignored")).toBe("changed in the worktree since it was cloned")
    await rm(join(directory, "config.secret"))
    await mkdir(join(directory, "config.secret"))
    await writeFile(join(directory, "config.secret", "inside"), "inside\n")
    expect(await reason("config.secret")).toBe("no longer a file in the worktree")
    await rm(join(directory, "cache"), { recursive: true })
    expect(await reason("cache")).toBe("not listed as ignored in the worktree")

    await writeFile(join(root, "config.secret"), "rotated\n")
    const rotated = await createIgnoredContentSnapshot({ canonical: root })
    await rm(join(directory, "config.secret"), { recursive: true })
    await writeFile(join(directory, "config.secret"), "secret\n")
    const again = await recordIgnoredSeed({ targetRoot: directory, manifest })
    expect(await reason("config.secret", { manifest: rotated, records: again })).toBe(
      "changed in the checkout since it was cloned",
    )
  })

  test("discards what the checkout does not copy, and Agent Duel's own state", async () => {
    const root = await repository("ignored/\ndist/\n*.log\noutside-link\n")
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    await writeFile(join(root, "debug.log"), "debug\n")
    const outside = await mkdtemp(join(tmpdir(), "arena-outside-test-"))
    await writeFile(join(outside, "outside.txt"), "outside\n")
    await symlink(join(outside, "outside.txt"), join(root, "outside-link"))
    const manifest = await createIgnoredContentSnapshot({ canonical: root, policy: { exclude: ["debug.log"] } })
    const { directory, records } = await slot(root, manifest)

    await mkdir(join(directory, "dist"), { recursive: true })
    await writeFile(join(directory, "dist", "bundle.js"), "bundle\n")
    await writeFile(join(directory, "debug.log"), "contestant debug\n")
    await symlink(join(outside, "outside.txt"), join(directory, "outside-link"))
    await mkdir(join(directory, ".agent-duel", "worktrees"), { recursive: true })

    const decided = await plan(directory, manifest, records)
    expect(decided.keep).toEqual(["ignored"])
    expect(decided.reclone).toEqual([])
    expect(decided.discard.toSorted()).toEqual([".agent-duel", "debug.log", "dist", "outside-link"])
    expect(decided.reasons["dist"]).toBe("not a root the checkout copies")
    expect(decided.reasons["debug.log"]).toBe("omitted from the checkout's copy (excluded)")
    expect(decided.reasons["outside-link"]).toBe("omitted from the checkout's copy (outside_root)")
    expect(decided.reasons[".agent-duel"]).toBe("Agent Duel state never belongs to a contestant")
  })

  test("clones a copied root whole when the worktree disagrees on where it starts", async () => {
    const root = await repository("ignored/\nbuild/\n")
    await mkdir(join(root, "ignored", "sub"), { recursive: true })
    await writeFile(join(root, "ignored", "sub", "one.txt"), "one\n")
    await mkdir(join(root, "build", "sub"), { recursive: true })
    await writeFile(join(root, "build", "keep.txt"), "keep\n")
    await writeFile(join(root, "build", "sub", "out.js"), "out\n")
    await $`git -C ${root} add -f build/keep.txt`
    await $`git -C ${root} commit -qm keep`
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath)).toEqual(["build/sub", "ignored"])
    const { directory, records } = await slot(root, manifest)

    const decided = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      // A descendant of one copied root, an ancestor of another.
      slotRoots: ["build", "ignored/sub"],
      records,
      canonical: quiet,
      slot: quiet,
    })
    expect(decided.discard).toEqual(["build", "ignored/sub"])
    expect(decided.reclone).toEqual(["build/sub", "ignored"])
    expect(decided.keep).toEqual([])
    expect(decided.reasons["ignored"]).toBe("overlaps ignored/sub, which the checkout does not copy")
    expect(decided.reasons["build/sub"]).toBe("overlaps build, which the checkout does not copy")

    // On a filesystem that ignores case, `Ignored` is the copied root under another name.
    const cased = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: ["build/sub", "Ignored"],
      records,
      canonical: quiet,
      slot: quiet,
    })
    expect(cased.discard).toEqual(["Ignored"])
    expect(cased.reclone).toEqual(["ignored"])
    expect(cased.keep).toEqual(["build/sub"])
  })

  test("applies a plan: discards to the trash, clones again, and records every copied root", async () => {
    const root = await repository("ignored/\ncache/\ndist/\n*.secret\nlink-root\n")
    for (const name of ["ignored", "cache"]) {
      await mkdir(join(root, name, "nested"), { recursive: true })
      await writeFile(join(root, name, "nested", "one.txt"), `${name}\n`)
    }
    await writeFile(join(root, "config.secret"), "secret\n")
    await symlink("tracked.txt", join(root, "link-root"))
    const first = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, first)
    const cacheInode = await inode(join(directory, "cache"))

    // The contestant wrote into one tree and built another; the developer rotated a secret.
    await writeFile(join(directory, "ignored", "nested", "one.txt"), "contestant\n")
    await mkdir(join(directory, "dist"), { recursive: true })
    await writeFile(join(directory, "dist", "bundle.js"), "bundle\n")
    await mkdir(join(directory, ".agent-duel"), { recursive: true })
    await writeFile(join(root, "config.secret"), "rotated\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const decided = await plan(directory, manifest, records, {
      slot: { complete: true, changed: new Set(["ignored"]) },
    })
    expect(decided.keep).toEqual(["cache"])
    expect(decided.reclone).toEqual(["config.secret", "ignored", "link-root"])
    expect(decided.discard.toSorted()).toEqual([".agent-duel", "dist"])

    const trash = join(await mkdtemp(join(tmpdir(), "arena-trash-test-")), "trash")
    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided, trash })
    expect(applied).toMatchObject({ discarded: 2, recloned: 3, kept: 1 })
    expect(Array.from(applied.records.keys())).toEqual(["cache", "config.secret", "ignored", "link-root"])
    expect(applied.records.get("cache")).toEqual(records.get("cache"))
    expect(await inode(join(directory, "cache"))).toBe(cacheInode)
    expect(await readFile(join(directory, "ignored", "nested", "one.txt"), "utf8")).toBe("ignored\n")
    expect(await readFile(join(directory, "config.secret"), "utf8")).toBe("rotated\n")
    expect((await lstat(join(directory, "link-root"))).isSymbolicLink()).toBe(true)
    expect(await exists(join(directory, "dist"))).toBe(false)
    expect(await exists(join(directory, ".agent-duel"))).toBe(false)
    // Discarded trees go by rename into the trash, where a background unlink finishes them.
    expect(await exists(trash)).toBe(true)
    for (const [path, record] of applied.records) {
      const stats = await lstat(join(directory, path))
      expect(record.targetIdentity.inode).toBe(stats.ino)
      expect(record.targetIdentity.ctimeMs).toBe(stats.ctimeMs)
    }

    // With nothing touched since, the next resync keeps everything but the symlink.
    const next = await plan(directory, manifest, applied.records)
    expect(next.keep).toEqual(["cache", "config.secret", "ignored"])
    expect(next.reclone).toEqual(["link-root"])
    expect(next.discard).toEqual([])
    const reapplied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: next, trash })
    expect(reapplied).toMatchObject({ discarded: 0, recloned: 1, kept: 3 })
  })

  test("clones a kept root again when it moved between the plan and the apply", async () => {
    const root = await repository("cache/\n")
    await mkdir(join(root, "cache"), { recursive: true })
    await writeFile(join(root, "cache", "one.txt"), "one\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const decided = await plan(directory, manifest, records)
    expect(decided.keep).toEqual(["cache"])

    await Bun.sleep(20)
    await writeFile(join(directory, "cache", "late.txt"), "late\n")
    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
    expect(applied).toMatchObject({ recloned: 1, kept: 0 })
    expect(await exists(join(directory, "cache", "late.txt"))).toBe(false)
  })

  test("refuses a plan the manifest does not back, and a parent that leaves the worktree", async () => {
    const root = await repository("node_modules/\n")
    await mkdir(join(root, "packages", "app", "node_modules", "pkg"), { recursive: true })
    await writeFile(join(root, "packages", "app", "index.ts"), "export {}\n")
    await writeFile(join(root, "packages", "app", "node_modules", "pkg", "index.js"), "pkg\n")
    await $`git -C ${root} add packages/app/index.ts`
    await $`git -C ${root} commit -qm app`
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath)).toEqual(["packages/app/node_modules"])
    const { directory, records } = await slot(root, manifest)
    const decided = await plan(directory, manifest, records)
    expect(decided.keep).toEqual(["packages/app/node_modules"])

    await expect(
      applyIgnoredResync({ targetRoot: directory, manifest, plan: { ...decided, reclone: ["elsewhere"] } }),
    ).rejects.toThrow("which the manifest does not copy")

    const outside = await mkdtemp(join(tmpdir(), "arena-outside-test-"))
    await rm(join(directory, "packages", "app"), { recursive: true })
    await symlink(outside, join(directory, "packages", "app"))
    const escaped = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: ["packages/app/node_modules"],
      records,
      canonical: quiet,
      slot: quiet,
    })
    expect(escaped.keep).toEqual([])
    await expect(applyIgnoredResync({ targetRoot: directory, manifest, plan: escaped })).rejects.toThrow(
      "parent escaped the worktree",
    )
    expect(await readdir(outside)).toEqual([])
  })
  test("lists ignored names exactly, so a whitespace variant of a copied root is discarded", async () => {
    expect(parseIgnoredRoots(" notes.log\0.env \0.env\0dist/\0dist/x.js\0.git/x\0.agent-duel/y\0")).toEqual([
      " notes.log",
      ".env ",
      ".env",
      "dist",
    ])

    const root = await repository("*.log\n.env*\nnode_modules/\n")
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true })
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "pkg\n")
    await writeFile(join(root, ".env"), "SECRET=1\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)

    // Names git lists apart, and a trimmed listing would fold into `notes.log` and `.env`.
    await writeFile(join(directory, " notes.log"), "contestant\n")
    await writeFile(join(directory, ".env "), "CONTESTANT=1\n")
    expect((await listed(directory)).toSorted()).toEqual([" notes.log", ".env", ".env ", "node_modules"])

    const decided = await plan(directory, manifest, records)
    expect(decided.keep).toEqual([".env", "node_modules"])
    expect(decided.discard.toSorted()).toEqual([" notes.log", ".env "])
    await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
    expect((await readdir(directory)).toSorted()).toEqual([".env", ".git", ".gitignore", "node_modules", "tracked.txt"])
    expect(await readFile(join(directory, ".env"), "utf8")).toBe("SECRET=1\n")

    // A listing that disagrees with the disk on a name fails the resync instead of skipping it.
    await writeFile(join(directory, " notes.log"), "contestant\n")
    const trimmed = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: [".env", "node_modules", "notes.log"],
      records,
      canonical: quiet,
      slot: quiet,
    })
    expect(trimmed.discard).toEqual(["notes.log"])
    await expect(applyIgnoredResync({ targetRoot: directory, manifest, plan: trimmed })).rejects.toThrow(
      "which is not in the worktree",
    )
  })

  test("never keeps or discards through a parent that resolves outside the worktree", async () => {
    const root = await repository("node_modules/\n*.log\n")
    await mkdir(join(root, "packages", "app", "node_modules", "pkg"), { recursive: true })
    await writeFile(join(root, "packages", "app", "index.ts"), "export {}\n")
    await writeFile(join(root, "packages", "app", "node_modules", "pkg", "index.js"), "pkg\n")
    await $`git -C ${root} add packages/app/index.ts`
    await $`git -C ${root} commit -qm app`
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)

    // The package moved out and a symlink put in its place: the root is the very tree that was
    // recorded, with the same identity, but it is no longer the worktree's.
    const outside = await mkdtemp(join(tmpdir(), "arena-outside-test-"))
    await rename(join(directory, "packages", "app"), join(outside, "app"))
    await symlink(join(outside, "app"), join(directory, "packages", "app"))
    await writeFile(join(outside, "app", "debug.log"), "outside\n")
    const decided = await planIgnoredResync({
      targetRoot: directory,
      manifest,
      slotRoots: ["packages/app/node_modules", "packages/app/debug.log"],
      records,
      canonical: quiet,
      slot: quiet,
    })
    expect(decided.keep).toEqual([])
    expect(decided.reasons["packages/app/node_modules"]).toBe("resolves outside the worktree")
    expect(decided.discard).toEqual(["packages/app/debug.log"])
    await expect(applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })).rejects.toThrow(
      "resolves outside the worktree",
    )
    expect((await readdir(join(outside, "app"))).toSorted()).toEqual(["debug.log", "index.ts", "node_modules"])
  })

  test("names the watch's reason when a root was not watched rather than written", async () => {
    const root = await repository("cache/\n")
    await mkdir(join(root, "cache"), { recursive: true })
    await writeFile(join(root, "cache", "one.txt"), "one\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const decided = await plan(directory, manifest, records, {
      canonical: { complete: false, changed: new Set(["cache"]), reason: "no journal for this checkout" },
      slot: {
        complete: true,
        changed: new Set(["cache"]),
        unwatched: new Map([["cache", "its watch stopped: its directory was deleted, moved or made again"]]),
      },
    })
    expect(decided.reasons["cache"]).toBe(
      "the checkout was not watched for the whole window (no journal for this checkout)",
    )
    const slotOnly = await plan(directory, manifest, records, {
      slot: { complete: true, changed: new Set(["cache"]), unwatched: new Map([["cache", "not a directory"]]) },
    })
    expect(slotOnly.reasons["cache"]).toBe("not watched in the worktree for the whole window (not a directory)")
  })
  test("keeps a root no watch covered while both trees scan as they were copied", async () => {
    const root = await repository("deps/\n")
    await mkdir(join(root, "deps", "pkg"), { recursive: true })
    await writeFile(join(root, "deps", "pkg", "index.js"), "one\n")
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    // One manifest throughout, as a warm pair's is reused at the next send.
    const manifest = await createIgnoredContentSnapshot({ canonical: root, scan: true })
    expect(manifest.scan).toBe(true)
    // What every window reads as where no watcher runs.
    const unwatched: RootObservation = { complete: false, changed: new Set(), reason: "no filesystem watcher" }
    const resync = async (records?: ReadonlyMap<string, SlotRootRecord>) => {
      const decided = await planIgnoredResync({
        targetRoot: directory,
        manifest,
        slotRoots: await listed(directory),
        ...(records ? { records } : {}),
        canonical: unwatched,
        slot: unwatched,
      })
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      return { decided, records: applied.records }
    }

    const seeded = await resync()
    expect(seeded.decided.reclone).toEqual(["deps"])
    expect(seeded.records.get("deps")?.targetTree).toBeDefined()
    const untouched = await resync(seeded.records)
    expect(untouched.decided.keep).toEqual(["deps"])

    // A file deep inside leaves either root's own identity as it was; the scan sees the write.
    await writeFile(join(root, "deps", "pkg", "index.js"), "two\n")
    const checkoutWrote = await resync(untouched.records)
    expect(checkoutWrote.decided.reclone).toEqual(["deps"])
    expect(await readFile(join(directory, "deps", "pkg", "index.js"), "utf8")).toBe("two\n")

    await writeFile(join(directory, "deps", "pkg", "index.js"), "contestant\n")
    const contestantWrote = await resync(checkoutWrote.records)
    expect(contestantWrote.decided.reclone).toEqual(["deps"])
    expect(await readFile(join(directory, "deps", "pkg", "index.js"), "utf8")).toBe("two\n")
  })

  test("patches a root the checkout wrote to: brings over only the named paths, and keeps the rest", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored", "pkg"), { recursive: true })
    for (const name of ["edited.txt", "gone.txt", "untouched.txt"]) {
      await writeFile(join(root, "ignored", "pkg", name), `${name} v1\n`)
    }
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const untouched = await inode(join(directory, "ignored", "pkg", "untouched.txt"))

    // The developer edits, adds a package, and deletes.
    await writeFile(join(root, "ignored", "pkg", "edited.txt"), "edited v2\n")
    await mkdir(join(root, "ignored", "added", "lib"), { recursive: true })
    await writeFile(join(root, "ignored", "added", "lib", "deep.js"), "deep\n")
    await rm(join(root, "ignored", "pkg", "gone.txt"))
    const next = await createIgnoredContentSnapshot({ canonical: root })
    const decided = await plan(directory, next, records, {
      canonical: {
        complete: true,
        changed: new Set(["ignored"]),
        paths: new Map([["ignored", new Set(["pkg/edited.txt", "added", "added/lib/deep.js", "pkg/gone.txt"])]]),
      },
    })
    expect(decided.keep).toEqual([])
    expect(decided.reclone).toEqual([])
    // `added/lib/deep.js` goes with `added`.
    expect(decided.patch.get("ignored")).toEqual(["added", "pkg/edited.txt", "pkg/gone.txt"])
    expect(decided.reasons["ignored"]).toBe("patched: 3 paths written in the checkout")

    const applied = await applyIgnoredResync({ targetRoot: directory, manifest: next, plan: decided })
    expect(applied).toMatchObject({ patched: 1, patchedPaths: 3, recloned: 0, unpatched: {} })
    const pkg = join(directory, "ignored", "pkg")
    expect(await readFile(join(pkg, "edited.txt"), "utf8")).toBe("edited v2\n")
    expect(await exists(join(pkg, "gone.txt"))).toBe(false)
    expect(await readFile(join(directory, "ignored", "added", "lib", "deep.js"), "utf8")).toBe("deep\n")
    expect(await inode(join(pkg, "untouched.txt"))).toBe(untouched)
    // A patched file keeps the checkout's times, as a clone of the whole root would.
    expect((await lstat(join(pkg, "edited.txt"))).mtimeMs).toBe(
      (await lstat(join(root, "ignored", "pkg", "edited.txt"))).mtimeMs,
    )
    const record = applied.records.get("ignored")!
    expect(record.targetIdentity.inode).toBe(await inode(join(directory, "ignored")))

    // The record now stands for the patched root, so with nothing written since it is kept.
    const after = await plan(directory, next, applied.records)
    expect(after.keep).toEqual(["ignored"])
  })

  test("clones a root whole when a side's writes cannot all be named, or a root changed on its own", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored", "pkg"), { recursive: true })
    await writeFile(join(root, "ignored", "pkg", "one.txt"), "one\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const named = (paths: readonly string[]): RootObservation => ({
      complete: true,
      changed: new Set(["ignored"]),
      paths: new Map([["ignored", new Set(paths)]]),
    })
    const unnamed: RootObservation = { complete: true, changed: new Set(["ignored"]) }
    const reason = async (observations: { canonical?: RootObservation; slot?: RootObservation }, target = manifest) =>
      (await plan(directory, target, records, observations)).reasons["ignored"]

    // Both sides' paths are brought over together, a path both named once.
    expect(await reason({ canonical: named(["pkg/one.txt"]), slot: named(["pkg/one.txt"]) })).toBe(
      "patched: 1 path written in the checkout and the worktree",
    )
    // Either side writing where its watch could not name the path.
    expect(await reason({ canonical: named(["pkg/one.txt"]), slot: unnamed })).toBe(
      "written to in the worktree since it was cloned",
    )
    expect(await reason({ canonical: unnamed, slot: named(["pkg/one.txt"]) })).toBe(
      "written to in the checkout since it was cloned",
    )
    const many = Array.from({ length: PATCH_PATH_LIMIT + 1 }, (_, index) => `file-${index}.txt`)
    expect(await reason({ canonical: named(many) })).toBe(
      `${PATCH_PATH_LIMIT + 1} paths written under it, more than are brought over one by one`,
    )
    // The limit counts both sides together.
    const half = Math.ceil(many.length / 2)
    expect(await reason({ canonical: named(many.slice(0, half)), slot: named(many.slice(half)) })).toBe(
      `${PATCH_PATH_LIMIT + 1} paths written under it, more than are brought over one by one`,
    )

    // The checkout's root moved with nothing named under it: its own metadata changed.
    await Bun.sleep(20)
    await writeFile(join(root, "ignored", "added.txt"), "added\n")
    const grown = await createIgnoredContentSnapshot({ canonical: root })
    expect(await reason({}, grown)).toBe("changed in the checkout since it was cloned")
    // The same move, explained by the child the journal named, is patched.
    expect(await reason({ canonical: named(["added.txt"]) }, grown)).toBe("patched: 1 path written in the checkout")
    // A different mode on the root is never a patch.
    await $`chmod 700 ${join(root, "ignored")}`
    const chmodded = await createIgnoredContentSnapshot({ canonical: root })
    expect(await reason({ canonical: named(["added.txt"]) }, chmodded)).toBe(
      "changed in the checkout since it was cloned",
    )
    // A child added in the worktree moves its root too, which the child its watch named explains.
    await writeFile(join(directory, "ignored", "stray.txt"), "stray\n")
    expect(await reason({ canonical: named(["added.txt"]) }, grown)).toBe("changed in the worktree since it was cloned")
    expect(await reason({ canonical: named(["added.txt"]), slot: named(["stray.txt"]) }, grown)).toBe(
      "patched: 2 paths written in the checkout and the worktree",
    )
    // Renamed away and straight back, the worktree's root moves its ctime alone. Whatever was
    // written through its other name went unreported, so no named child explains it.
    await Bun.sleep(20)
    await rename(join(directory, "ignored"), join(directory, "away"))
    await rename(join(directory, "away"), join(directory, "ignored"))
    expect(await reason({ canonical: named(["added.txt"]), slot: named(["stray.txt"]) }, grown)).toBe(
      "changed in the worktree since it was cloned",
    )
  })

  test("patches a root the contestant wrote to: its edits undone, its additions gone, its deletions back", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored", "pkg"), { recursive: true })
    for (const name of ["edited.txt", "gone.txt", "mode.txt", "untouched.txt"]) {
      await writeFile(join(root, "ignored", "pkg", name), `${name} v1\n`)
    }
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    const ignored = join(directory, "ignored")
    const rootInode = await inode(ignored)
    const untouched = await inode(join(ignored, "pkg", "untouched.txt"))

    // What a contestant leaves behind: an edit, a new file, a deletion, a mode change, a new
    // tree and a link out of the worktree, the last two as new children of the root itself.
    await Bun.sleep(20)
    await writeFile(join(ignored, "pkg", "edited.txt"), "contestant edit\n")
    await writeFile(join(ignored, "pkg", "added.txt"), "contestant file\n")
    await rm(join(ignored, "pkg", "gone.txt"))
    await $`chmod 755 ${join(ignored, "pkg", "mode.txt")}`
    await mkdir(join(ignored, "built", "deep"), { recursive: true })
    await writeFile(join(ignored, "built", "deep", "out.js"), "built\n")
    const outside = join(await mkdtemp(join(tmpdir(), "arena-patch-outside-")), "victim.txt")
    await writeFile(outside, "outside\n")
    await symlink(outside, join(ignored, "escape"))

    const reported = [
      "pkg/edited.txt",
      "pkg/added.txt",
      "pkg/gone.txt",
      "pkg/mode.txt",
      "built",
      "built/deep",
      "built/deep/out.js",
      "escape",
    ]
    const decided = await plan(directory, manifest, records, {
      slot: { complete: true, changed: new Set(["ignored"]), paths: new Map([["ignored", new Set(reported)]]) },
    })
    expect(decided.reclone).toEqual([])
    expect(decided.patch.get("ignored")).toEqual([
      "built",
      "escape",
      "pkg/added.txt",
      "pkg/edited.txt",
      "pkg/gone.txt",
      "pkg/mode.txt",
    ])
    expect(decided.reasons["ignored"]).toBe("patched: 6 paths written in the worktree")

    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
    expect(applied).toMatchObject({ patched: 1, patchedPaths: 6, recloned: 0, unpatched: {} })
    expect(await inode(ignored)).toBe(rootInode)
    expect(await inode(join(ignored, "pkg", "untouched.txt"))).toBe(untouched)
    expect((await readdir(ignored)).toSorted()).toEqual(["pkg"])
    expect((await readdir(join(ignored, "pkg"))).toSorted()).toEqual([
      "edited.txt",
      "gone.txt",
      "mode.txt",
      "untouched.txt",
    ])
    expect(await readFile(join(ignored, "pkg", "edited.txt"), "utf8")).toBe("edited.txt v1\n")
    expect(await readFile(join(ignored, "pkg", "gone.txt"), "utf8")).toBe("gone.txt v1\n")
    expect((await lstat(join(ignored, "pkg", "mode.txt"))).mode).toBe(
      (await lstat(join(root, "ignored", "pkg", "mode.txt"))).mode,
    )
    expect(await readFile(outside, "utf8")).toBe("outside\n")

    // The record now stands for the patched root, so with nothing written since it is kept.
    const after = await plan(directory, manifest, applied.records)
    expect(after.keep).toEqual(["ignored"])
  })

  test.skipIf(process.platform !== "darwin")(
    "removes a lookalike name the contestant made without writing through it",
    async () => {
      const root = await repository("ignored/\n")
      await mkdir(join(root, "ignored", "pkg"), { recursive: true })
      await writeFile(join(root, "ignored", "pkg", "sass.js"), "sass\n")
      const manifest = await createIgnoredContentSnapshot({ canonical: root })
      const { directory, records } = await slot(root, manifest)
      // APFS matches U+017F to `s`; lowercasing does not. The contestant swaps the checkout's
      // file for a link out of the worktree under that spelling, and its watch names both.
      const outside = join(await mkdtemp(join(tmpdir(), "arena-patch-outside-")), "victim.txt")
      await writeFile(outside, "outside\n")
      await rm(join(directory, "ignored", "pkg", "sass.js"))
      await symlink(outside, join(directory, "ignored", "pkg", "ſass.js"))
      const decided = await plan(directory, manifest, records, {
        slot: {
          complete: true,
          changed: new Set(["ignored"]),
          paths: new Map([["ignored", new Set(["pkg/sass.js", "pkg/ſass.js"])]]),
        },
      })
      await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      // Patched, or cloned whole when the lookalike still answered; never written through.
      expect(await readFile(outside, "utf8")).toBe("outside\n")
      expect(await readdir(join(directory, "ignored", "pkg"))).toEqual(["sass.js"])
      expect((await lstat(join(directory, "ignored", "pkg", "sass.js"))).isFile()).toBe(true)
      expect(await readFile(join(directory, "ignored", "pkg", "sass.js"), "utf8")).toBe("sass\n")
    },
  )

  test("patches through a symlink or a removed directory by writing the nearest plain ancestor", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored", "sub", "inner"), { recursive: true })
    await writeFile(join(root, "ignored", "sub", "inner", "file.txt"), "old\n")
    await mkdir(join(root, "ignored", "gone", "inner"), { recursive: true })
    await writeFile(join(root, "ignored", "gone", "inner", "file.txt"), "old\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    // The developer links a directory in from elsewhere in the checkout, and removes another.
    await mkdir(join(root, "ignored", "real", "inner"), { recursive: true })
    await writeFile(join(root, "ignored", "real", "inner", "file.txt"), "linked\n")
    await rm(join(root, "ignored", "sub"), { recursive: true })
    await symlink("real", join(root, "ignored", "sub"))
    await rm(join(root, "ignored", "gone"), { recursive: true })

    const decided = await plan(directory, manifest, records, {
      canonical: {
        complete: true,
        changed: new Set(["ignored"]),
        // Only the deepest paths, as a watch that folded the directory events away would name them.
        paths: new Map([["ignored", new Set(["sub/inner/file.txt", "gone/inner/file.txt", "real/inner/file.txt"])]]),
      },
    })
    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
    expect(applied).toMatchObject({ patched: 1, patchedPaths: 3, recloned: 0 })
    expect((await lstat(join(directory, "ignored", "sub"))).isSymbolicLink()).toBe(true)
    expect(await readFile(join(directory, "ignored", "sub", "inner", "file.txt"), "utf8")).toBe("linked\n")
    expect(await exists(join(directory, "ignored", "gone"))).toBe(false)
  })

  test("lands a case-only rename under the checkout's spelling", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "Readme.md"), "readme\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    await rename(join(root, "ignored", "Readme.md"), join(root, "ignored", "tmp.md"))
    await rename(join(root, "ignored", "tmp.md"), join(root, "ignored", "README.md"))
    const next = await createIgnoredContentSnapshot({ canonical: root })
    const decided = await plan(directory, next, records, {
      canonical: {
        complete: true,
        changed: new Set(["ignored"]),
        paths: new Map([["ignored", new Set(["Readme.md", "tmp.md", "README.md"])]]),
      },
    })
    await applyIgnoredResync({ targetRoot: directory, manifest: next, plan: decided })
    expect(await readdir(join(directory, "ignored"))).toEqual(["README.md"])
  })

  test.skipIf(process.platform !== "darwin")(
    "never writes into a name the worktree still holds under a spelling the fold does not match",
    async () => {
      const root = await repository("ignored/\n")
      await mkdir(join(root, "ignored", "pkg"), { recursive: true })
      await writeFile(join(root, "ignored", "pkg", "keep.txt"), "keep\n")
      const manifest = await createIgnoredContentSnapshot({ canonical: root })
      const { directory, records } = await slot(root, manifest)
      // APFS matches U+017F to `s`; lowercasing does not. Left there unreported, it answers to
      // the name the checkout writes.
      const outside = join(await mkdtemp(join(tmpdir(), "arena-patch-outside-")), "victim.txt")
      await writeFile(outside, "outside\n")
      await symlink(outside, join(directory, "ignored", "pkg", "ſass.js"))
      await writeFile(join(root, "ignored", "pkg", "sass.js"), "sass\n")
      const decided = await plan(directory, manifest, records, {
        canonical: {
          complete: true,
          changed: new Set(["ignored"]),
          paths: new Map([["ignored", new Set(["pkg/sass.js"])]]),
        },
      })
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      expect(applied).toMatchObject({ patched: 0, recloned: 1 })
      expect(applied.unpatched["ignored"]).toBe(
        'patch failed: Patched path is still taken in the worktree: "pkg/sass.js"',
      )
      expect(await readFile(outside, "utf8")).toBe("outside\n")
      expect(await readFile(join(directory, "ignored", "pkg", "sass.js"), "utf8")).toBe("sass\n")
    },
  )

  test("stops between roots once stopped, and does not fall back to a plain copy", async () => {
    const root = await repository("one/\ntwo/\nthree/\n")
    for (const name of ["one", "two", "three"]) {
      await mkdir(join(root, name), { recursive: true })
      await writeFile(join(root, name, "file.txt"), `${name}\n`)
    }
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory } = await slot(root, manifest)
    const decided = await plan(directory, manifest, new Map())
    expect(decided.reclone).toHaveLength(3)
    const controller = new AbortController()
    const stopped = new Error("stopped")
    const cloned: string[] = []
    const clone = async (_source: string, target: string, options?: { signal?: AbortSignal }) => {
      cloned.push(target)
      controller.abort(stopped)
      options?.signal?.throwIfAborted()
      return undefined
    }

    await expect(
      applyIgnoredResync({
        targetRoot: directory,
        manifest,
        plan: decided,
        clone,
        concurrency: 1,
        signal: controller.signal,
      }),
    ).rejects.toBe(stopped)
    expect(cloned).toHaveLength(1)
  })

  test("clones a root whole when its patch fails partway", async () => {
    const root = await repository("ignored/\n")
    await mkdir(join(root, "ignored"), { recursive: true })
    await writeFile(join(root, "ignored", "one.txt"), "one\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const { directory, records } = await slot(root, manifest)
    await writeFile(join(root, "ignored", "one.txt"), "two\n")
    const decided = await plan(directory, manifest, records, {
      canonical: {
        complete: true,
        changed: new Set(["ignored"]),
        paths: new Map([["ignored", new Set(["one.txt", "../escape.txt"])]]),
      },
    })
    const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
    expect(applied).toMatchObject({ patched: 0, recloned: 1 })
    expect(applied.unpatched["ignored"]).toBe(
      'patch failed: Patched path is not a plain relative path: "../escape.txt"',
    )
    expect(await readFile(join(directory, "ignored", "one.txt"), "utf8")).toBe("two\n")
  })

  test("records only the roots that stand as the manifest describes them", async () => {
    const root = await repository("cache/\n*.secret\n")
    await mkdir(join(root, "cache"), { recursive: true })
    await writeFile(join(root, "cache", "one.txt"), "one\n")
    await writeFile(join(root, "config.secret"), "secret\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = await contestant("record")
    await copyIgnoredSeed({ targetRoot: directory, manifest })
    // Something replaced one root before the record was taken; it gets no record, so the next
    // resync clones it.
    await rm(join(directory, "cache"), { recursive: true })
    await writeFile(join(directory, "cache"), "not a tree\n")
    const records = await recordIgnoredSeed({ targetRoot: directory, manifest })
    expect(Array.from(records.keys())).toEqual(["config.secret"])
  })

  test.skipIf(cannotDenyReads)("reclones a partial root even when the watch names only one changed file", async () => {
    const root = await repository("secret/\n")
    await mkdir(join(root, "secret"), { recursive: true })
    await writeFile(join(root, "secret", "ok.txt"), "ok v1\n")
    await writeFile(join(root, "secret", "key"), "key\n")
    await chmod(join(root, "secret", "key"), 0)
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    const seeded = await applyIgnoredResync({
      targetRoot: directory,
      manifest,
      plan: await plan(directory, manifest, new Map()),
    })
    expect(seeded).toMatchObject({ recloned: 1 })
    expect(await readFile(join(directory, "secret", "ok.txt"), "utf8")).toBe("ok v1\n")
    expect(await exists(join(directory, "secret", "key"))).toBe(false)

    expect(seeded.leftOut).toEqual(["secret/key"])
    expect((await plan(directory, manifest, seeded.records)).reclone).toEqual(["secret"])

    // The watch missed the permission change. A fresh copy still recovers the missing file.
    await chmod(join(root, "secret", "key"), 0o644)
    await writeFile(join(root, "secret", "ok.txt"), "ok v2\n")
    const next = await createIgnoredContentSnapshot({ canonical: root })
    const decided = await plan(directory, next, seeded.records, {
      canonical: { complete: true, changed: new Set(["secret"]), paths: new Map([["secret", new Set(["ok.txt"])]]) },
    })
    expect(decided.reclone).toEqual(["secret"])
    const copied = await applyIgnoredResync({ targetRoot: directory, manifest: next, plan: decided })
    expect(copied).toMatchObject({ patched: 0, recloned: 1, leftOut: [] })
    expect(await readFile(join(directory, "secret", "ok.txt"), "utf8")).toBe("ok v2\n")
    expect(await readFile(join(directory, "secret", "key"), "utf8")).toBe("key\n")
  })

  test.skipIf(process.platform !== "win32")("scans a root holding a folder this process cannot list", async () => {
    // Windows has no file modes; an ACL that denies everyone listing the folder stands in for one.
    const root = await repository("secret/\n")
    await mkdir(join(root, "secret", "sealed"), { recursive: true })
    await writeFile(join(root, "secret", "ok.txt"), "ok\n")
    await writeFile(join(root, "secret", "sealed", "inner.txt"), "inner\n")
    const sealed = join(root, "secret", "sealed")
    const everyone = "*S-1-1-0"
    const deny = () => $`icacls ${sealed} /deny ${`${everyone}:(RD)`}`.quiet()
    const allow = () => $`icacls ${sealed} /remove:d ${everyone}`.quiet()
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    const unwatched: RootObservation = { complete: false, changed: new Set(), reason: "no filesystem watcher" }
    const resync = async (manifest: CopyManifest, records?: ReadonlyMap<string, SlotRootRecord>) => {
      const decided = await plan(directory, manifest, records ?? new Map(), { canonical: unwatched, slot: unwatched })
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      return { decided, records: applied.records }
    }

    await deny()
    try {
      // Unreadable from the start: the copy leaves the folder out, has no digest, and is made again.
      const manifest = await createIgnoredContentSnapshot({ canonical: root, scan: true })
      const seeded = await resync(manifest)
      expect(seeded.records.get("secret")?.sourceTree).toBeUndefined()
      expect(await readFile(join(directory, "secret", "ok.txt"), "utf8")).toBe("ok\n")
      expect(await exists(join(directory, "secret", "sealed", "inner.txt"))).toBe(false)
      expect((await resync(manifest, seeded.records)).decided.reclone).toEqual(["secret"])

      // Readable when recorded, unreadable at the next send: the scan reads it as changed.
      await allow()
      const readable = await createIgnoredContentSnapshot({ canonical: root, scan: true })
      const recorded = await resync(readable)
      expect(recorded.records.get("secret")?.sourceTree).toBeDefined()
      await deny()
      expect((await resync(readable, recorded.records)).decided.reclone).toEqual(["secret"])
      expect(await exists(join(directory, "secret", "sealed", "inner.txt"))).toBe(false)
    } finally {
      await allow()
    }
  })
})

/**
 * Hold `file` open with no sharing from another process, as Visual Studio holds `.vs/` or Unity
 * its `Library/` on Windows, for `ms` milliseconds. Resolves once the file is held.
 */
async function holdOpen(file: string, ms: number) {
  const script = `$f=[System.IO.File]::Open('${file}','Open','ReadWrite','None'); Write-Output held; Start-Sleep -Milliseconds ${ms}; $f.Close()`
  const child = Bun.spawn(["powershell", "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "ignore" })
  const { value } = await child.stdout.getReader().read()
  if (!new TextDecoder().decode(value).includes("held")) throw new Error("the file was not held")
  return child
}

describe("Arena ignored content another process is changing", () => {
  test.skipIf(process.platform !== "win32")("copies an ignored root a running program holds a file in", async () => {
    const root = await repository(".vs/\n")
    await mkdir(join(root, ".vs", "app", "v17"), { recursive: true })
    await writeFile(join(root, ".vs", "app", "v17", ".suo"), "held\n")
    await writeFile(join(root, ".vs", "app", "v17", "settings.json"), "{}\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const target = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${target}`
    const holder = await holdOpen(join(root, ".vs", "app", "v17", ".suo"), 10_000)
    try {
      const seeded = await copyIgnoredSeed({ targetRoot: target, manifest })
      expect(seeded.entries).toBe(1)
    } finally {
      holder.kill()
      await holder.exited
    }
    expect(await readFile(join(target, ".vs", "app", "v17", "settings.json"), "utf8")).toBe("{}\n")
    expect(await exists(join(target, ".vs", "app", "v17", ".suo"))).toBe(false)
    expect(ignoredRootsMismatch(await listIgnoredRoots(target), manifest)).toEqual({ extra: [], missing: [] })
  })

  test("goes without an ignored folder a build empties and fills again while it is copied", async () => {
    const root = await repository("dist/\n*.secret\n")
    await mkdir(join(root, "dist", "assets"), { recursive: true })
    await writeFile(join(root, "dist", "assets", "app.js"), "app\n")
    await writeFile(join(root, "config.secret"), "secret\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    expect(manifest.entries.map((entry) => entry.relativePath)).toEqual(["config.secret", "dist"])
    const slots = await Promise.all(
      ["a", "b"].map(async (side) => {
        const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), side)
        await $`git clone -q ${root} ${directory}`
        return directory
      }),
    )
    // The build empties its output folder just as the copy reaches it.
    const build = async (source: string) => {
      if (source.endsWith("dist")) await rm(source, { recursive: true, force: true })
      return undefined
    }

    for (const directory of slots) {
      await mkdir(join(root, "dist"), { recursive: true })
      const decided = await plan(directory, manifest, new Map())
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided, clone: build })
      expect(applied.leftOut).toEqual(["dist"])
      expect([...applied.records.keys()]).toEqual(["config.secret"])
    }
    // ... and fills it again before the copy is checked.
    await mkdir(join(root, "dist"), { recursive: true })
    await writeFile(join(root, "dist", "app.js"), "rebuilt\n")

    const [a, b] = slots as [string, string]
    expect(await exists(join(a, "dist"))).toBe(false)
    expect(await readFile(join(a, "config.secret"), "utf8")).toBe("secret\n")
    expect(ignoredRootsMismatch(await listIgnoredRoots(a), manifest).missing).toEqual(["dist"])
    // Both sides went without it alike, and a fingerprint says so rather than failing.
    const fingerprint = await fingerprintCopiedContent({ targetRoot: a, manifest })
    expect(await fingerprintCopiedContent({ targetRoot: b, manifest })).toBe(fingerprint)
    await mkdir(join(b, "dist"))
    expect(await fingerprintCopiedContent({ targetRoot: b, manifest })).not.toBe(fingerprint)
  })

  /** Old enough that a rewrite at the same size gets another time on a disk that keeps coarse ones. */
  const OLD = new Date(1_000_000_000_000)

  /** Two synced worktrees of a checkout holding files, a folder, a link and Finder's own. */
  async function pair() {
    const root = await repository("*.log\n*.db\n.DS_Store\nlink\ndist/\n")
    await writeFile(join(root, "dev.log"), "one\n")
    await writeFile(join(root, "dev.db"), "rows\n")
    await writeFile(join(root, ".DS_Store"), "finder\n")
    await mkdir(join(root, "dist"))
    await writeFile(join(root, "dist", "app.js"), "app\n")
    await writeFile(join(root, "dist", "app.db"), "rows\n")
    for (const name of ["app.js", "app.db"]) await utimes(join(root, "dist", name), OLD, OLD)
    await symlink("dev.log", join(root, "link"))
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const trash = join(await mkdtemp(join(tmpdir(), "arena-pair-trash-")), "trash")
    /** A side as its sync leaves it, after the checkout changed the way `change` says. */
    const synced = async (name: string, change?: () => Promise<unknown>) => {
      await change?.()
      const targetRoot = await contestant(name)
      await copyIgnoredSeed({ targetRoot, manifest, trash })
      return { targetRoot, records: await recordIgnoredSeed({ targetRoot, manifest }), leftOut: [] as string[] }
    }
    /** The same side when its copy could not take one path. */
    const without = async (side: Awaited<ReturnType<typeof synced>>, path: string) => {
      await rm(join(side.targetRoot, path), { recursive: true })
      const records = new Map(side.records)
      records.delete(path.split("/")[0]!)
      return { ...side, records, leftOut: [path] }
    }
    return { root, manifest, trash, synced, without }
  }
  const held = (side: { readonly targetRoot: string }, path: string) => readFile(join(side.targetRoot, path), "utf8")

  test("leaves a pair that already matches alone, whatever Finder wrote", async () => {
    const { manifest, trash, synced } = await pair()
    const [a, b] = [await synced("a"), await synced("b")]
    await writeFile(join(a.targetRoot, ".DS_Store"), "browsed\n")
    await rm(join(b.targetRoot, ".DS_Store"))
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.size).toBe(0)
    expect(matched.fingerprint).toBe(await fingerprintCopiedContent({ targetRoot: b.targetRoot, manifest }))
    expect(await held(a, ".DS_Store")).toBe("browsed\n")
  })

  test("gives side B what side A copied, without reading the checkout again", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", () => writeFile(join(root, "dev.log"), "one\ntwo\n"))
    // By now the checkout holds a folder where the file was.
    await rm(join(root, "dev.log"))
    await mkdir(join(root, "dev.log"))
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect([...matched.recopied.keys()]).toEqual(["dev.log"])
    expect([await held(a, "dev.log"), await held(b, "dev.log")]).toEqual(["one\n", "one\n"])
    // The record describes the new copy, so the next resync keeps it while the checkout holds still.
    const stats = await lstat(join(b.targetRoot, "dev.log"))
    expect(matched.recopied.get("dev.log")).toMatchObject({
      to: 1,
      record: { targetIdentity: { inode: stats.ino, ctimeMs: stats.ctimeMs } },
    })
  })

  test("takes a file or folder one side went without from the side that has it", async () => {
    const { manifest, trash, synced, without } = await pair()
    const a = await without(await synced("a"), "dev.db")
    const b = await without(await synced("b"), "dist/app.db")
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    // The folder's own mode never differed; only what side B left out says it is short a file.
    expect(new Map([...matched.recopied].map(([root, { to }]) => [root, to]))).toEqual(
      new Map([
        ["dev.db", 0],
        ["dist", 1],
      ]),
    )
    for (const side of [a, b]) {
      expect(await held(side, "dev.db")).toBe("rows\n")
      expect(await held(side, "dist/app.db")).toBe("rows\n")
    }
  })

  test("evens out a file deep in a folder, writing only what differs", async () => {
    const { root, manifest, trash, synced } = await pair()
    await mkdir(join(root, "dist", "deep", "er"), { recursive: true })
    await writeFile(join(root, "dist", "deep", "er", "build.txt"), "one\n")
    await writeFile(join(root, "dist", "deep", "gone.txt"), "here\n")
    await utimes(join(root, "dist", "deep", "er", "build.txt"), OLD, OLD)
    const a = await synced("a")
    const b = await synced("b", async () => {
      // The same size, a file added and a file removed: no root-level identity shows any of them.
      await writeFile(join(root, "dist", "deep", "er", "build.txt"), "two\n")
      await writeFile(join(root, "dist", "deep", "new.txt"), "new\n")
      await rm(join(root, "dist", "deep", "gone.txt"))
    })
    const untouched = await lstat(join(b.targetRoot, "dist", "app.js"))
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.paths).toEqual(["dist/deep/er/build.txt", "dist/deep/gone.txt", "dist/deep/new.txt"])
    expect(matched.recopied.get("dist")).toEqual({ to: 1, record: b.records.get("dist")! })
    for (const side of [a, b]) {
      expect(await held(side, "dist/deep/er/build.txt")).toBe("one\n")
      expect(await held(side, "dist/deep/gone.txt")).toBe("here\n")
      expect(await exists(join(side.targetRoot, "dist/deep/new.txt"))).toBe(false)
    }
    expect((await lstat(join(b.targetRoot, "dist", "app.js"))).ino).toBe(untouched.ino)
  })

  test("leaves a folder alone when only times or Finder's files differ in it", async () => {
    const { manifest, trash, synced } = await pair()
    const [a, b] = [await synced("a"), await synced("b")]
    await utimes(join(b.targetRoot, "dist", "app.js"), new Date(0), new Date(0))
    await writeFile(join(b.targetRoot, "dist", ".DS_Store"), "browsed\n")
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.size).toBe(0)
    expect(matched.paths).toEqual([])
    expect(await held(b, "dist/.DS_Store")).toBe("browsed\n")
  })

  test("takes a cloned and a plainly copied folder as equal without reading them", async () => {
    const { root, manifest, trash, synced } = await pair()
    const [a, b] = [await synced("a"), await synced("b")]
    await rm(join(b.targetRoot, "dist"), { recursive: true })
    await copyDirectory(join(root, "dist"), join(b.targetRoot, "dist"))
    const copied = { ...b, records: await recordIgnoredSeed({ targetRoot: b.targetRoot, manifest }) }
    // Only reading would tell these bytes apart, so finding no difference shows nothing was read.
    const app = join(b.targetRoot, "dist", "app.js")
    const { atime, mtime } = await lstat(app)
    await writeFile(app, "ppa\n")
    await utimes(app, atime, mtime)
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, copied] })
    expect(matched.paths).toEqual([])
  })

  test("evens out a folder both sides went without the same file of", async () => {
    const { root, manifest, trash, synced, without } = await pair()
    const a = await without(await synced("a"), "dist/app.db")
    const b = await without(await synced("b", () => writeFile(join(root, "dist", "app.js"), "new\n")), "dist/app.db")
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.get("dist")).toEqual({ to: 1 })
    expect([await held(a, "dist/app.js"), await held(b, "dist/app.js")]).toEqual(["app\n", "app\n"])
  })

  test("evens out such a folder the other way when side B's files cannot be replaced", async () => {
    const { root, manifest, trash, synced, without } = await pair()
    const a = await without(await synced("a"), "dist/app.db")
    const b = await without(await synced("b", () => writeFile(join(root, "dist", "app.js"), "new\n")), "dist/app.db")
    const clone = async (source: string, target: string) => {
      if (!source.startsWith(a.targetRoot)) await cp(source, target, { recursive: true, preserveTimestamps: true })
      return "clonefile" as const
    }
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b], clone })
    expect(matched.recopied.get("dist")).toEqual({ to: 0 })
    expect([await held(a, "dist/app.js"), await held(b, "dist/app.js")]).toEqual(["new\n", "new\n"])
  })

  test("copies a folder whole when too much of it differs, and names it when neither side is complete", async () => {
    const { root, manifest, trash, synced, without } = await pair()
    const a = await synced("a")
    const b = await synced("b", () =>
      Promise.all(
        Array.from({ length: PATCH_PATH_LIMIT + 1 }, (_, i) => writeFile(join(root, "dist", `${i}.js`), "x")),
      ),
    )
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.get("dist")).toEqual({ to: 1 })
    expect((await readdir(join(b.targetRoot, "dist"))).sort()).toEqual(["app.db", "app.js"])

    const sides = [await without(a, "dist/app.db"), await without(b, "dist/app.js")] as const
    await expect(matchCopiedContent({ manifest, trash, sides })).rejects.toThrow(/dist\/app\.db, dist\/app\.js$/)
  })

  test("takes side B's copy when something wrote into side A since its sync", async () => {
    const { manifest, trash, synced } = await pair()
    const [a, b] = [await synced("a"), await synced("b")]
    await writeFile(join(a.targetRoot, "dev.log"), "from inside\n")
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.get("dev.log")?.to).toBe(0)
    expect([await held(a, "dev.log"), await held(b, "dev.log")]).toEqual(["one\n", "one\n"])
  })

  test("names a file neither side still holds as its sync left it, and leaves both as they are", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", () => writeFile(join(root, "dev.log"), "two\n"))
    await writeFile(join(b.targetRoot, "dev.log"), "from inside B\n")
    // Side A is written to while it is read.
    const copying = async () => {
      await writeFile(join(a.targetRoot, "dev.log"), "from inside A\n")
      return undefined
    }
    await expect(matchCopiedContent({ manifest, trash, sides: [a, b], clone: copying })).rejects.toThrow(/dev\.log$/)
    expect(await held(b, "dev.log")).toBe("from inside B\n")
  })

  test.skipIf(process.platform === "win32")("does not spread a link that leaves the checkout", async () => {
    const { root, manifest, trash, synced } = await pair()
    // As a contestant's worktree sits in the checkout, `..` still lands inside it from there.
    const a = await synced("a", async () => {
      await rm(join(root, "link"))
      await symlink("../outside", join(root, "link"))
    })
    const b = await synced("b", async () => {
      await rm(join(root, "link"))
      await symlink("dev.log", join(root, "link"))
    })
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.recopied.get("link")?.to).toBe(0)
    expect(await readlink(join(a.targetRoot, "link"))).toBe("dev.log")
  })

  test("stops with the signal's own reason and leaves the target's version in place", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", () => writeFile(join(root, "dev.log"), "two\n"))
    const stop = new AbortController()
    const reason = new Error("stopped")
    // A plain copy takes no signal: it finishes after Stop, and must still not be installed.
    const clone = async (source: string, target: string) => {
      await cp(source, target, { recursive: true })
      stop.abort(reason)
      return "clonefile" as const
    }
    const failure = await matchCopiedContent({ manifest, trash, sides: [a, b], clone, signal: stop.signal }).catch(
      (cause: unknown) => cause,
    )
    expect(failure).toBe(reason)
    expect(await held(b, "dev.log")).toBe("two\n")
  })

  test("puts the target's version back when the new copy cannot be moved into place", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", () => writeFile(join(root, "dev.log"), "two\n"))
    // Reported as made but not there, so the move fails as one Windows refuses would.
    const clone = async () => "clonefile" as const
    await expect(matchCopiedContent({ manifest, trash, sides: [a, b], clone })).rejects.toThrow(/ENOENT/)
    expect(await held(b, "dev.log")).toBe("two\n")
  })

  test("evens out the other way when side B's files cannot be replaced", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", async () => {
      await writeFile(join(root, "dev.log"), "two\n")
      await writeFile(join(root, "dist", "app.js"), "new\n")
    })
    // Nothing from side A can be moved into side B, as when another program holds B's files open.
    const clone = async (source: string, target: string) => {
      if (!source.startsWith(a.targetRoot)) await cp(source, target, { recursive: true, preserveTimestamps: true })
      return "clonefile" as const
    }
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b], clone })
    expect([...matched.recopied].map(([path, { to }]) => [path, to])).toEqual([
      ["dev.log", 0],
      ["dist", 0],
    ])
    for (const side of [a, b]) {
      expect(await held(side, "dev.log")).toBe("two\n")
      expect(await held(side, "dist/app.js")).toBe("new\n")
    }
  })

  test("counts a project's own folder whose name starts like Finder's files", async () => {
    const root = await repository("._cache/\ndist/\n")
    for (const folder of ["._cache", "dist/._cache"]) {
      await mkdir(join(root, folder), { recursive: true })
      await writeFile(join(root, folder, "state"), "one\n")
      await writeFile(join(root, folder, "._state"), "finder\n")
    }
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const trash = join(await mkdtemp(join(tmpdir(), "arena-pair-trash-")), "trash")
    const synced = async (name: string) => {
      const targetRoot = await contestant(name)
      await copyIgnoredSeed({ targetRoot, manifest, trash })
      return { targetRoot, records: await recordIgnoredSeed({ targetRoot, manifest }), leftOut: [] }
    }
    const [a, b] = [await synced("a"), await synced("b")]
    for (const folder of ["._cache", "dist/._cache"]) {
      await writeFile(join(b.targetRoot, folder, "state"), "one\ntwo\n")
      await writeFile(join(b.targetRoot, folder, "._state"), "browsed\n")
    }
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.paths).toEqual(["._cache/state", "dist/._cache/state"])
    expect(await held(b, "._cache/state")).toBe("one\n")
    expect(await held(b, "dist/._cache/state")).toBe("one\n")
    expect(ignoredRootsMismatch(["dist"], manifest).missing).toEqual(["._cache"])

    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(true)
    await writeFile(join(root, "._cache", "new"), "new\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(false)
  })

  test("puts back what it replaced in a folder when a later path cannot be moved into place", async () => {
    const { root, manifest, trash, synced } = await pair()
    const a = await synced("a")
    const b = await synced("b", async () => {
      await writeFile(join(root, "dist", "app.js"), "new\n")
      await writeFile(join(root, "dist", "app.db"), "new rows\n")
      await writeFile(join(root, "dist", "extra.js"), "extra\n")
    })
    // app.js is reported as made but is not there; app.db is. The whole folder fails the same way.
    const clone = async (source: string, target: string) => {
      if (basename(source) === "app.db") await cp(source, target)
      return "clonefile" as const
    }
    await expect(matchCopiedContent({ manifest, trash, sides: [a, b], clone })).rejects.toThrow(/ENOENT/)
    expect(await held(b, "dist/app.js")).toBe("new\n")
    expect(await held(b, "dist/app.db")).toBe("new rows\n")
    expect(await held(b, "dist/extra.js")).toBe("extra\n")
    expect(await held(a, "dist/app.js")).toBe("app\n")
  })

  test.skipIf(cannotDenyReads)(
    "takes the side that can be read, and leaves it whole when the other cannot",
    async () => {
      const { manifest, trash, synced } = await pair()
      const [a, b] = [await synced("a"), await synced("b")]
      await chmod(join(a.targetRoot, "dist", "app.js"), 0o000)
      const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
      expect(matched.recopied.get("dist")?.to).toBe(0)
      expect([await held(a, "dist/app.js"), await held(b, "dist/app.js")]).toEqual(["app\n", "app\n"])
    },
  )

  test.skipIf(cannotDenyReads)("does not take a file it cannot look up for one that is not there", async () => {
    const { manifest, trash, synced, without } = await pair()
    const a = await synced("a")
    const b = await without(await synced("b"), "dist/app.db")
    const folders = [a, b].map((side) => join(side.targetRoot, "dist"))
    // Names can be listed, but nothing under them looked up.
    for (const folder of folders) await chmod(folder, 0o444)
    try {
      await expect(matchCopiedContent({ manifest, trash, sides: [a, b] })).rejects.toThrow(/dist\/app\.db$/)
    } finally {
      for (const folder of folders) await chmod(folder, 0o755)
    }
  })

  test.skipIf(cannotDenyReads)(
    "does not take two folders it cannot list for alike when one is short a file",
    async () => {
      const { root, manifest, trash, synced, without } = await pair()
      await mkdir(join(root, "dist", "private"))
      await writeFile(join(root, "dist", "private", "cache.db"), "rows\n")
      const a = await synced("a")
      const b = await without(await synced("b"), "dist/private/cache.db")
      const folders = [a, b].map((side) => join(side.targetRoot, "dist", "private"))
      for (const folder of folders) await chmod(folder, 0o111)
      try {
        await expect(matchCopiedContent({ manifest, trash, sides: [a, b] })).rejects.toThrow(/dist\/private$/)
        // With nothing left out of either, two such folders are alike.
        const full = [a, { ...b, leftOut: [] }] as const
        expect((await matchCopiedContent({ manifest, trash, sides: full })).paths).toEqual([])
      } finally {
        for (const folder of folders) await chmod(folder, 0o755)
      }
    },
  )

  test.skipIf(cannotDenyReads)(
    "takes a file at the root from the side that can read it, and names one neither can",
    async () => {
      const { manifest, trash, synced } = await pair()
      const [a, b] = [await synced("a"), await synced("b")]
      await chmod(join(a.targetRoot, "dev.log"), 0o000)
      const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
      expect(matched.recopied.get("dev.log")?.to).toBe(0)
      expect([await held(a, "dev.log"), await held(b, "dev.log")]).toEqual(["one\n", "one\n"])
      expect(matched.fingerprint).toBe(await fingerprintCopiedContent({ targetRoot: a.targetRoot, manifest }))

      for (const side of [a, b]) await chmod(join(side.targetRoot, "dev.db"), 0o000)
      await expect(matchCopiedContent({ manifest, trash, sides: [a, b] })).rejects.toThrow(/dev\.db$/)
    },
  )

  test.skipIf(cannotDenyReads)("misses no folder named like Finder's files when it cannot look it up", async () => {
    const { root, manifest, trash, synced, without } = await pair()
    await mkdir(join(root, "dist", "._cache"))
    const a = await synced("a")
    const b = await without(await synced("b"), "dist/._cache")
    const folders = [a, b].map((side) => join(side.targetRoot, "dist"))
    for (const folder of folders) await chmod(folder, 0o444)
    try {
      await expect(matchCopiedContent({ manifest, trash, sides: [a, b] })).rejects.toThrow(/dist\/\._cache$/)
    } finally {
      for (const folder of folders) await chmod(folder, 0o755)
    }
  })

  test("follows the spelling of the side it copies from", async () => {
    const { root, manifest, trash, synced } = await pair()
    const apart = !(await exists(join(root, "DIST")))
    await mkdir(join(root, "dist", "Foo"))
    await writeFile(join(root, "dist", "Foo", "index.js"), "upper\n")
    if (apart) await mkdir(join(root, "dist", "foo"))
    if (apart) await writeFile(join(root, "dist", "foo", "index.js"), "lower\n")
    const a = await synced("a")
    const b = await synced("b", async () => {
      if (!apart) return rename(join(root, "dist", "Foo"), join(root, "dist", "foo"))
      await writeFile(join(root, "dist", "Foo", "index.js"), "changed\n")
      await writeFile(join(root, "dist", "foo", "index.js"), "changed too\n")
    })
    const matched = await matchCopiedContent({ manifest, trash, sides: [a, b] })
    expect(matched.paths.length).toBe(apart ? 2 : 4)
    expect((await readdir(join(b.targetRoot, "dist"))).sort()).toEqual(
      apart ? ["Foo", "app.db", "app.js", "foo"] : ["Foo", "app.db", "app.js"],
    )
    expect(await held(b, "dist/Foo/index.js")).toBe("upper\n")
    if (apart) expect(await held(b, "dist/foo/index.js")).toBe("lower\n")
  })

  test("stops while it compares, even when nothing differs, and passes Stop on to each copy", async () => {
    const { root, manifest, trash, synced } = await pair()
    const [a, same] = [await synced("a"), await synced("same")]
    const reason = new Error("stopped")
    const stopped = { manifest, trash, signal: AbortSignal.abort(reason) }
    expect(await matchCopiedContent({ ...stopped, sides: [a, same] }).catch((cause: unknown) => cause)).toBe(reason)

    const b = await synced("b", () => writeFile(join(root, "dist", "app.js"), "new\n"))
    const stop = new AbortController()
    const clone = async (_source: string, _target: string, options?: { readonly signal?: AbortSignal }) => {
      expect(options?.signal).toBe(stop.signal)
      stop.abort(reason)
      throw reason
    }
    const failure = await matchCopiedContent({ manifest, trash, sides: [a, b], clone, signal: stop.signal }).catch(
      (cause: unknown) => cause,
    )
    expect(failure).toBe(reason)
    expect(await held(b, "dist/app.js")).toBe("new\n")
  })

  test("reuses a pair after Finder rewrote or added its files in the checkout", async () => {
    const { root, manifest } = await pair()
    await writeFile(join(root, ".DS_Store"), "browsed\n")
    await mkdir(join(root, "docs"))
    await writeFile(join(root, "docs", ".DS_Store"), "browsed\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(true)
    await writeFile(join(root, "dev.log"), "two\n")
    expect(await matchesIgnoredContentSnapshot({ canonical: root, manifest })).toBe(false)
  })

  test("tells two sides that went without different roots apart", () => {
    expect(differentlyLeftOut([], [])).toEqual([])
    expect(differentlyLeftOut(["dev.db", "dist"], ["dist", "dev.db"])).toEqual([])
    // A build emptied dist between the two copies: only one side went without it.
    expect(differentlyLeftOut(["dist"], [])).toEqual(["dist"])
    expect(differentlyLeftOut(["dev.db"], ["dist", "dev.db"])).toEqual(["dist"])
    expect(differentlyLeftOut(["out"], ["dist"])).toEqual(["dist", "out"])
  })

  test.skipIf(process.platform !== "win32")("goes without an ignored file a running program holds", async () => {
    const root = await repository("*.db\n")
    await writeFile(join(root, "dev.db"), "rows\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    const decided = await plan(directory, manifest, new Map())
    const holder = await holdOpen(join(root, "dev.db"), 10_000)
    try {
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      expect(applied.leftOut).toEqual(["dev.db"])
    } finally {
      holder.kill()
      await holder.exited
    }
    expect(await exists(join(directory, "dev.db"))).toBe(false)
    expect(await fingerprintCopiedContent({ targetRoot: directory, manifest })).toMatch(/^sha256:/)
  })

  test.skipIf(process.platform !== "win32")(
    "tells two sides apart when a file under a root was held during only one copy",
    async () => {
      const root = await repository("dist/\n")
      await mkdir(join(root, "dist"), { recursive: true })
      await writeFile(join(root, "dist", "app.js"), "app\n")
      await writeFile(join(root, "dist", "other.js"), "other\n")
      const manifest = await createIgnoredContentSnapshot({ canonical: root })
      const seed = async (side: string) => {
        const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), side)
        await $`git clone -q ${root} ${directory}`
        const decided = await plan(directory, manifest, new Map())
        return { directory, applied: await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided }) }
      }

      const holder = await holdOpen(join(root, "dist", "app.js"), 10_000)
      const a = await seed("a").finally(async () => {
        holder.kill()
        await holder.exited
      })
      const b = await seed("b")

      expect(await exists(join(a.directory, "dist", "other.js"))).toBe(true)
      expect(await exists(join(a.directory, "dist", "app.js"))).toBe(false)
      expect(a.applied.leftOut).toEqual(["dist/app.js"])
      // Not kept as it is at the next sync: copied again in full.
      expect(a.applied.records.has("dist")).toBe(false)
      expect(await readFile(join(b.directory, "dist", "app.js"), "utf8")).toBe("app\n")
      expect(b.applied.leftOut).toEqual([])
      expect(b.applied.records.has("dist")).toBe(true)
      expect(differentlyLeftOut(a.applied.leftOut, b.applied.leftOut)).toEqual(["dist/app.js"])
    },
  )

  test.skipIf(cannotDenyReads)("records a file under a root this process cannot read", async () => {
    const root = await repository("dist/\n")
    await mkdir(join(root, "dist", "assets"), { recursive: true })
    await writeFile(join(root, "dist", "assets", "app.js"), "app\n")
    await writeFile(join(root, "dist", "other.js"), "other\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    const decided = await plan(directory, manifest, new Map())
    await chmod(join(root, "dist", "assets", "app.js"), 0o000)
    try {
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      expect(applied.leftOut).toEqual(["dist/assets/app.js"])
      expect(applied.records.has("dist")).toBe(false)
    } finally {
      await chmod(join(root, "dist", "assets", "app.js"), 0o644)
    }
    expect(await readFile(join(directory, "dist", "other.js"), "utf8")).toBe("other\n")
  })

  test.skipIf(cannotDenyReads)(
    "counts an unreadable folder as left out whatever its name, but no Finder file",
    async () => {
      const root = await repository("dist/\n")
      await mkdir(join(root, "dist", "._cache"), { recursive: true })
      await writeFile(join(root, "dist", "._cache", "state"), "one\n")
      await writeFile(join(root, "dist", "._app.js"), "finder\n")
      await writeFile(join(root, "dist", "app.js"), "app\n")
      const manifest = await createIgnoredContentSnapshot({ canonical: root })
      const trash = join(await mkdtemp(join(tmpdir(), "arena-pair-trash-")), "trash")
      const synced = async (name: string, refused?: string) => {
        const targetRoot = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), name)
        await $`git clone -q ${root} ${targetRoot}`
        const decided = await plan(targetRoot, manifest, new Map())
        const mode = refused && (await lstat(join(root, refused))).mode & 0o7777
        if (refused) await chmod(join(root, refused), 0o000)
        try {
          return { targetRoot, ...(await applyIgnoredResync({ targetRoot, manifest, plan: decided, trash })) }
        } finally {
          if (refused) await chmod(join(root, refused), mode as number)
        }
      }
      const finder = await synced("finder", "dist/._app.js")
      expect(finder.leftOut).toEqual([])
      expect(finder.records.has("dist")).toBe(true)

      const [a, b] = [await synced("a", "dist/._cache"), await synced("b")]
      expect(a.leftOut).toEqual(["dist/._cache"])
      expect(a.records.has("dist")).toBe(false)
      expect(differentlyLeftOut(a.leftOut, b.leftOut)).toEqual(["dist/._cache"])
      // So the complete side is the one copied from, and it keeps its folder.
      await matchCopiedContent({ manifest, trash, sides: [a, b] })
      for (const side of [a, b]) expect(await held(side, "dist/._cache/state")).toBe("one\n")
    },
  )

  test("does not certify a partial tree when a child vanishes after the copy listed it", async () => {
    const root = await repository("dist/\n")
    await mkdir(join(root, "dist"))
    await writeFile(join(root, "dist", "app.js"), "app\n")
    await writeFile(join(root, "dist", "other.js"), "other\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const targetRoot = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${targetRoot}`
    const applied = await applyIgnoredResync({
      targetRoot,
      manifest,
      plan: await plan(targetRoot, manifest, new Map()),
      clone: async () => undefined,
      copy: async (source, target) => {
        await mkdir(target)
        await writeFile(join(target, "other.js"), "other\n")
        await rm(join(source, "app.js"))
        await readFile(join(source, "app.js"))
      },
    })
    expect(applied.leftOut).toEqual(["dist/app.js"])
    expect(applied.records.has("dist")).toBe(false)
    expect(await readFile(join(targetRoot, "dist", "other.js"), "utf8")).toBe("other\n")
  })

  test.skipIf(cannotDenyReads)("goes without an ignored file this process cannot read", async () => {
    const root = await repository("*.db\n")
    await writeFile(join(root, "dev.db"), "rows\n")
    const manifest = await createIgnoredContentSnapshot({ canonical: root })
    const directory = join(await mkdtemp(join(tmpdir(), "arena-slot-test-")), "slot")
    await $`git clone -q ${root} ${directory}`
    const decided = await plan(directory, manifest, new Map())
    await chmod(join(root, "dev.db"), 0o000)
    try {
      const applied = await applyIgnoredResync({ targetRoot: directory, manifest, plan: decided })
      expect(applied.leftOut).toEqual(["dev.db"])
    } finally {
      await chmod(join(root, "dev.db"), 0o644)
    }
    expect(await exists(join(directory, "dev.db"))).toBe(false)
  })
})
