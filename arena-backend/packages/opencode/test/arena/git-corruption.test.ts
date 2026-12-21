import { $ } from "bun"
import { expect, test } from "bun:test"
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
  expect(ArenaGitCorruption.isCorruption("fatal: fetch-pack: invalid index-pack output")).toBe(false)
  expect(ArenaGitCorruption.isCorruption("fatal: SHA1 COLLISION FOUND WITH object")).toBe(true)
  expect(ArenaGitCorruption.isCorruption(`error: malloc failed\n${pack}`)).toBe(false)
})

test("an error confined to the contestant copy does not block or keep probing the checkout", async () => {
  await using repo = await tmpdir({ git: true })
  const head = (await $`git rev-parse HEAD`.cwd(repo.path).quiet()).text().trim()
  const guard = new ArenaGitCorruption.Guard()
  for (const oid of [head, "a".repeat(40)]) {
    guard.remember(repo.path, new Error(`fatal: loose object ${oid} (stored in private-copy) is corrupt`))
  }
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
