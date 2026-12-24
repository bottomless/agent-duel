import { $ } from "bun"
import { expect, test } from "bun:test"
import { chmod, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ArenaGitCorruption } from "@/arena/git-corruption"
import { Git } from "@/git"
import { tmpdir } from "../fixture/fixture"

test("a failed allocation or a generic Git error is not evidence of a damaged object", () => {
  const oid = "a".repeat(40)
  const pack = `fatal: packed object ${oid} (stored in .git/objects/pack/example.pack) is corrupt`
  expect(
    ArenaGitCorruption.corruptObject(`remote: error: Out of memory, malloc failed\nremote: ${pack}`),
  ).toBeUndefined()
  expect(ArenaGitCorruption.corruptObject("error: inflate: data stream error")).toBeUndefined()
  expect(ArenaGitCorruption.corruptObject("fatal: unable to write file")).toBeUndefined()
  expect(ArenaGitCorruption.corruptObject(pack)).toBe(oid)
  expect(ArenaGitCorruption.corruptObject(`fatal: cannot read existing object info ${oid}`)).toBeUndefined()
  expect(ArenaGitCorruption.corruptObject(`error: corrupt loose object '${oid}'`)).toBe(oid)
  const sha256 = "a".repeat(64)
  expect(ArenaGitCorruption.corruptObject(`error: object file .git\\objects\\aa\\${sha256.slice(2)} is empty`)).toBe(
    sha256,
  )
  expect(ArenaGitCorruption.isCorruption("fatal: fetch-pack: invalid index-pack output")).toBe(false)
  expect(ArenaGitCorruption.isTransferFailure("fatal: fetch-pack: invalid index-pack output")).toBe(true)
  expect(
    ArenaGitCorruption.isTransferFailure("error: malloc failed\nfatal: fetch-pack: invalid index-pack output"),
  ).toBe(false)
  expect(ArenaGitCorruption.isCorruption("fatal: SHA1 COLLISION FOUND WITH object")).toBe(true)
  expect(ArenaGitCorruption.isCorruption(`error: malloc failed\n${pack}`)).toBe(false)
})

test("each pack diagnostic independently identifies damage", () => {
  const oid = "b".repeat(40)
  for (const line of [
    "error: .git/objects/pack/example.pack pack checksum mismatch",
    `error: index CRC mismatch for object ${oid} from .git/objects/pack/example.pack at offset 117`,
    `error: packed ${oid} from .git/objects/pack/example.pack is corrupt`,
  ])
    expect(ArenaGitCorruption.isCorruption(line)).toBe(true)
})

test("an error confined to the contestant copy does not block or keep probing the checkout", async () => {
  await using repo = await tmpdir({ git: true })
  const head = (await $`git rev-parse HEAD`.cwd(repo.path).quiet()).text().trim()
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(
    repo.path,
    `fatal: loose object ${head} (stored in private-copy) is corrupt\nfatal: SHA1 COLLISION FOUND WITH ${"a".repeat(40)} !`,
  )
  const reads: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const real = yield* Git.Service
      const git: Git.Interface = {
        ...real,
        run(args, options) {
          reads.push(options.cwd)
          return real.run(args, options)
        },
      }
      yield* guard.check(git, "unrelated")
      yield* guard.check(git, repo.path)
      yield* guard.check(git, repo.path)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
  expect(reads).toEqual([repo.path, repo.path])
})

test("a truncated blob still blocks on a streaming failure until repaired", async () => {
  await using repo = await tmpdir({ git: true })
  const payload = "abc".repeat(30000)
  const oid = (await $`printf %s ${payload} | git hash-object -w --stdin`.cwd(repo.path).quiet()).text().trim()
  const file = path.join(repo.path, ".git/objects", oid.slice(0, 2), oid.slice(2))
  const bytes = await readFile(file)
  await chmod(file, 0o600)
  await writeFile(file, bytes.subarray(0, bytes.length / 2))
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(repo.path, `fatal: loose object ${oid} (stored in private-copy) is corrupt`)
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      for (let i = 0; i < 2; i++) {
        const failure = yield* Effect.flip(guard.check(git, repo.path))
        expect(failure.code).toBe("arena_git_corruption")
      }
      yield* Effect.promise(() => writeFile(file, bytes))
      yield* guard.check(git, repo.path)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

function failedGit(git: Git.Interface, stderr: string): Git.Interface {
  return {
    ...git,
    run: () =>
      Effect.succeed({
        exitCode: 128,
        stderr: Buffer.from(stderr),
        stdout: Buffer.alloc(0),
        text: () => "",
        truncated: false,
      }),
  }
}

test("timeouts and temporary Git failures keep the suspect for the next attempt", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const real = yield* Git.Service
      const guard = new ArenaGitCorruption.Guard()
      const oid = "b".repeat(40)
      const detail = "fatal: packed object " + oid + " is corrupt"
      guard.remember("project", detail)
      const stalled = { ...real, run: () => Effect.never }
      const failed = (stderr: string) => failedGit(real, stderr)
      expect((yield* Effect.flip(guard.check(stalled, "project", 25))).code).toBe("arena_git_check_failed")
      expect((yield* Effect.flip(guard.check(failed("ENOMEM"), "project"))).code).toBe("arena_git_check_failed")
      const inconclusive = failed(`error: Permission denied\nfatal: Not a valid object name ${oid}`)
      expect((yield* Effect.flip(guard.check(inconclusive, "project"))).code).toBe("arena_git_check_failed")
      for (const error of [
        "error: non-monotonic index .git/objects/pack/pack-real.idx",
        "error: non-monotonic index .git/objects/pack/._pack-copy.idx\nerror: Permission denied",
      ]) {
        const result = failed(`${error}\nfatal: Not a valid object name ${oid}`)
        expect((yield* Effect.flip(guard.check(result, "project"))).code).toBe("arena_git_check_failed")
      }
      expect((yield* Effect.flip(guard.check(failed(detail), "project"))).code).toBe("arena_git_corruption")
      const promisor = failed(`warning: lazy fetching disabled\nfatal: could not fetch ${oid} from promisor remote`)
      yield* guard.check(promisor, "project")
      yield* guard.check(failed(detail), "project")
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test.each([
  ["non-monotonic index", "example file".repeat(128)],
  ["is too small", "short"],
])("a macOS pack sidecar does not hide a missing private object (%s)", async (message, contents) => {
  await using repo = await tmpdir({ git: true })
  const prefix = path.join(repo.path, ".git", "objects", "pack", "._pack-" + "b".repeat(40))
  for (const ext of ["idx", "pack"]) await writeFile(`${prefix}.${ext}`, contents)
  const oid = "a".repeat(40)
  const result = await $`git cat-file -p ${oid}`
    .env({ ...process.env, LC_ALL: "C" })
    .cwd(repo.path)
    .quiet()
    .nothrow()
  expect(result.stderr.toString()).toContain(message)
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(repo.path, `fatal: loose object ${oid} is corrupt`)
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      yield* guard.check(git, repo.path)
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, repo.path)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test("AppleDouble warnings do not hide real pack errors during recovery", async () => {
  const guard = new ArenaGitCorruption.Guard()
  guard.remember("project", "fatal: SHA1 COLLISION FOUND")
  const sidecar = ".git/objects/pack/._pack-copy"
  const warnings = [
    `error: non-monotonic index ${sidecar}.idx`,
    `error: index file ${sidecar}.idx is too small`,
    `error: packfile ${sidecar}.pack index not opened`,
    `error: unable to load rev-index for pack '${sidecar}.pack'`,
  ]
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      const check = (...extra: string[]) => guard.check(failedGit(git, [...warnings, ...extra].join("\n")), "project")
      expect((yield* Effect.flip(check("error: pack checksum mismatch"))).code).toBe("arena_git_corruption")
      for (const line of warnings) {
        const realPack = line.replace("._pack-copy", "pack-real")
        expect((yield* Effect.flip(check(realPack))).code).toBe("arena_git_check_failed")
      }
      yield* check()
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, "project")
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

const objectPath = `.git/objects/bb/${"b".repeat(38)}`
const missing = `error: ${"b".repeat(40)}: object corrupt or missing: ${objectPath}`

test.each([
  `error: unable to mmap ${objectPath}: Permission denied`,
  `error: unable to open ${objectPath}: Input/output error`,
  "fatal: Out of memory, malloc failed",
])("an inconclusive fsck can recover from %s", async (error) => {
  const guard = new ArenaGitCorruption.Guard()
  guard.remember("project", "fatal: SHA1 COLLISION FOUND")
  await Effect.runPromise(
    Effect.gen(function* () {
      const real = yield* Git.Service
      const git = failedGit(real, `${error}\n${missing}`)
      expect((yield* Effect.flip(guard.check(git, "project"))).code).toBe("arena_git_check_failed")
      yield* guard.check(git, "project")
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, "project")
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test.each([
  `error: unable to mmap ${objectPath}: Permission denied\n${missing}\nerror: hash-path mismatch`,
  `error: unable to open another-file: Permission denied\nerror: unable to unpack header of ${objectPath}\n${missing}`,
  `fatal: malloc failed\n${missing}\nerror: .git/objects/pack/example.pack pack checksum mismatch`,
])("fsck still blocks on independent damage alongside a read error (%#)", async (detail) => {
  const guard = new ArenaGitCorruption.Guard()
  guard.remember("project", "fatal: SHA1 COLLISION FOUND")
  await Effect.runPromise(
    Effect.gen(function* () {
      const real = yield* Git.Service
      const git = failedGit(real, detail)
      for (let i = 0; i < 3; i++) {
        expect((yield* Effect.flip(guard.check(git, "project"))).code).toBe("arena_git_corruption")
      }
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test("a missing object and an alternate warning in a partial clone do not block or fetch", async () => {
  await using repo = await tmpdir({ git: true })
  await writeFile(path.join(repo.path, "data"), "absent from the clone")
  await $`git config uploadpack.allowFilter true && git add data && git commit -qm data`.cwd(repo.path).quiet()
  const oid = (await $`git rev-parse HEAD:data`.cwd(repo.path).quiet()).text().trim()
  await $`git clone --no-local --filter=blob:none --no-checkout . partial`.cwd(repo.path).quiet()
  const root = path.join(repo.path, "partial")
  const objects = path.join(root, ".git", "objects")
  await writeFile(path.join(objects, "info", "alternates"), path.join(repo.path, "gone") + "\n")
  const packs = await readdir(path.join(objects, "pack"))
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(root, `error: corrupt loose object '${oid}'`)
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      yield* guard.check(git, root)
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, root)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
  expect(await readdir(path.join(objects, "pack"))).toEqual(packs)
})

test.each(["with ID", "without ID", "hash mismatch", "mixed diagnostics"])(
  "checks object integrity before retry (%s)",
  async (kind) => {
    await using repo = await tmpdir({ git: true })
    const oid = (await $`echo correct | git hash-object -w --stdin`.cwd(repo.path).quiet()).text().trim()
    const other = (await $`echo altered | git hash-object -w --stdin`.cwd(repo.path).quiet()).text().trim()
    const file = (id: string) => path.join(repo.path, ".git/objects", id.slice(0, 2), id.slice(2))
    const bytes = await readFile(file(oid))
    await chmod(file(oid), 0o600)
    await writeFile(file(oid), await readFile(file(other)))
    // The object can still be decompressed, so a plain read misses this damage.
    expect((await $`git cat-file -p ${oid}`.cwd(repo.path).quiet()).text().trim()).toBe("altered")
    const guard = new ArenaGitCorruption.Guard()
    const diagnostics: Record<string, string> = {
      "with ID": `fatal: SHA1 COLLISION FOUND WITH ${oid} !`,
      "hash mismatch": `error: hash mismatch ${oid}`,
      "mixed diagnostics": `error: corrupt loose object '${other}'\nfatal: SHA1 COLLISION FOUND`,
      "without ID": "fatal: SHA1 COLLISION FOUND",
    }
    guard.remember(repo.path, diagnostics[kind])
    await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* Git.Service
        for (let i = 0; i < 2; i++) {
          expect((yield* Effect.flip(guard.check(git, repo.path))).code).toBe("arena_git_corruption")
        }
        // An inconclusive scan may give way to a retry only before damage has been confirmed.
        const stalled = { ...git, run: () => Effect.never }
        for (let i = 0; i < 2; i++) {
          expect((yield* Effect.flip(guard.check(stalled, repo.path, 25))).code).toBe("arena_git_check_failed")
        }
        yield* Effect.promise(() => writeFile(file(oid), bytes))
        yield* guard.check(git, repo.path)
      }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
    )
  },
)

test("a private-only diagnostic without an ID clears on a clean checkout check", async () => {
  await using repo = await tmpdir({ git: true })
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(repo.path, "fatal: SHA1 COLLISION FOUND")
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      const stalled = { ...git, run: () => Effect.never }
      expect((yield* Effect.flip(guard.check(stalled, repo.path, 25))).code).toBe("arena_git_check_failed")
      yield* guard.check(git, repo.path)
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, repo.path)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test("an unrelated badTimezone commit cannot block a retry after an unnamed private failure", async () => {
  await using repo = await tmpdir({ git: true })
  const tree = (await $`git rev-parse HEAD^{tree}`.cwd(repo.path).quiet()).text().trim()
  const historical = `tree ${tree}\nauthor T <t@example.com> 1700000000 UTC\ncommitter T <t@example.com> 1700000000 +0000\n\nhistory\n`
  await $`printf %s ${historical} | git hash-object --literally -t commit -w --stdin`.cwd(repo.path).quiet()
  const result = await $`git fsck --no-dangling --no-reflogs`.cwd(repo.path).quiet().nothrow()
  expect(result.stderr.toString()).toContain("badTimezone")
  const guard = new ArenaGitCorruption.Guard()
  guard.remember(repo.path, "error: inflate: data stream error\nfatal: fetch-pack: invalid index-pack output")
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      yield* guard.check(git, repo.path)
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, repo.path)
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})

test("repeated scan timeouts alone cannot permanently block the project", async () => {
  const guard = new ArenaGitCorruption.Guard()
  guard.remember("project", "fatal: SHA1 COLLISION FOUND")
  await Effect.runPromise(
    Effect.gen(function* () {
      const git = yield* Git.Service
      const stalled = { ...git, run: () => Effect.never }
      expect((yield* Effect.flip(guard.check(stalled, "project", 25))).code).toBe("arena_git_check_failed")
      yield* guard.check(stalled, "project", 25)
      yield* guard.check({ ...git, run: () => Effect.die("already cleared") }, "project")
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
})
