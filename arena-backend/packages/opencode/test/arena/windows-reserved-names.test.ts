import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { finalize } from "@/arena/git"
import { Git } from "@/git"

const gitLayer = LayerNode.compile(LayerNode.group([Git.node]))
const run = <A, E>(effect: Effect.Effect<A, E, Git.Service>) => Effect.runPromise(effect.pipe(Effect.provide(gitLayer)))

// A file this process cannot read fails `git add` the way a file named `nul` fails it on Windows.
const cannotDenyReads = process.platform === "win32" || process.getuid?.() === 0
const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const cleanups: string[] = []

afterEach(async () => {
  Object.defineProperty(process, "platform", platform)
  for (const dir of cleanups.splice(0)) {
    await $`chmod -R u+rwX ${dir}`.quiet().nothrow()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function contestantWorktree() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "arena-reserved-names-")))
  cleanups.push(dir)
  const canonical = path.join(dir, "canonical")
  await fs.mkdir(canonical)
  await $`git init -q -b main`.cwd(canonical).quiet()
  await $`git config user.email test@example.com && git config user.name Test && git config commit.gpgsign false`
    .cwd(canonical)
    .quiet()
  await fs.writeFile(path.join(canonical, "base.txt"), "base\n")
  await $`git add base.txt && git commit -qm base`.cwd(canonical).quiet()
  const base = (await $`git rev-parse HEAD`.cwd(canonical).quiet().text()).trim()
  const worktree = path.join(dir, "side")
  await $`git worktree add -q --detach ${worktree} ${base}`.cwd(canonical).quiet()
  return { worktree, base }
}

async function unreadable(file: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "")
  await fs.chmod(file, 0o000)
}

async function treeFiles(worktree: string, commit: string) {
  const listed = await $`git ls-tree -r -z --name-only ${commit}`.cwd(worktree).quiet().text()
  return listed.split("\0").filter(Boolean).sort()
}

test.skipIf(cannotDenyReads)("saves a Windows side that holds files Windows cannot read by name", async () => {
  const { worktree, base } = await contestantWorktree()
  // Git Bash turns a `2>nul` redirect into a real file Git for Windows cannot read.
  for (const name of ["nul", "logs/NUL.txt", "src/aux/index.js", "Com1", "lpt9.log", "con .txt", "notes.", "draft "]) {
    await unreadable(path.join(worktree, name))
  }
  for (const name of ["kept.txt", "null.txt", "connect.ts", "auxiliary/auxc.md", "com10", "v1.2.txt", "a .b"]) {
    await fs.mkdir(path.dirname(path.join(worktree, name)), { recursive: true })
    await fs.writeFile(path.join(worktree, name), "kept\n")
  }
  // A nested repository's files are staged on another path.
  const nested = path.join(worktree, "vendor/lib")
  await fs.mkdir(nested, { recursive: true })
  await $`git init -q`.cwd(nested).quiet()
  await fs.writeFile(path.join(nested, "lib.js"), "lib\n")
  await unreadable(path.join(nested, "nul"))

  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  const result = await run(finalize({ worktree, baseSHA: base, permanentRef: "refs/battles/reserved/turn-0/a" }))
  Object.defineProperty(process, "platform", platform)

  expect(await treeFiles(worktree, result.finalCommit)).toEqual(
    [
      "a .b",
      "auxiliary/auxc.md",
      "base.txt",
      "com10",
      "connect.ts",
      "kept.txt",
      "null.txt",
      "v1.2.txt",
      "vendor/lib/lib.js",
    ].sort(),
  )
})

test.skipIf(process.platform === "win32")("keeps reserved Windows names on other platforms", async () => {
  const { worktree, base } = await contestantWorktree()
  await fs.writeFile(path.join(worktree, "aux.c"), "int main(void) { return 0; }\n")
  await fs.writeFile(path.join(worktree, "nul"), "\n")
  await fs.writeFile(path.join(worktree, "notes."), "\n")
  const result = await run(finalize({ worktree, baseSHA: base, permanentRef: "refs/battles/reserved/turn-0/b" }))
  expect(await treeFiles(worktree, result.finalCommit)).toEqual(["aux.c", "base.txt", "notes.", "nul"])
})

// The real case with no stand-in: on Windows the files are made the way an agent's Git Bash makes them.
test.skipIf(process.platform !== "win32")("saves a real Windows side after an agent's `2>nul`", async () => {
  const { worktree, base } = await contestantWorktree()
  const script = [
    "echo edit > app.js",
    "ls does-not-exist 2>nul",
    "mkdir -p logs && echo x > logs/NUL.txt && echo x > COM1 && echo x > 'notes.' && echo x > 'draft '",
    "echo x > com10 && echo x > nullable.ts && echo x > aux-dir.md",
    "mkdir -p vendor/lib && git -C vendor/lib init -q",
    "echo lib > vendor/lib/lib.js && echo x > vendor/lib/nul",
    "true",
  ].join("; ")
  await $`bash -c ${script}`.cwd(worktree).quiet().nothrow()
  const result = await run(finalize({ worktree, baseSHA: base, permanentRef: "refs/battles/reserved/turn-0/c" }))
  expect(await treeFiles(worktree, result.finalCommit)).toEqual([
    "app.js",
    "aux-dir.md",
    "base.txt",
    "com10",
    "nullable.ts",
    "vendor/lib/lib.js",
  ])
})
