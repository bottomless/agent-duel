import { test, expect } from "bun:test"
import { $ } from "bun"
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { timeline } from "@/arena/summarizer/timeline"
import { preserveTrees } from "@/arena/summarizer/evidence"

test("finishes snapshotting a tree larger than the subprocess pipe buffers", async () => {
  const repository = await mkdtemp(join(tmpdir(), "arena-summary-large-"))
  await using tmp = {
    [Symbol.asyncDispose]: () => rm(repository, { recursive: true, force: true }),
  }
  await $`git init`.cwd(repository).quiet()
  await $`git config user.email test@example.com`.cwd(repository).quiet()
  await $`git config user.name test`.cwd(repository).quiet()
  const files = Array.from({ length: 12 }, (_, index) => `evidence-${index}.txt`)
  const content = "saved evidence\n".repeat(4000)
  await Promise.all(files.map((name) => writeFile(join(repository, name), `${name}\n${content}`)))
  await $`git add .`.cwd(repository).quiet()
  await $`git commit -m evidence`.cwd(repository).quiet()
  const commit = (await $`git rev-parse HEAD`.cwd(repository).text()).trim()
  const directory = join(repository, "snapshots")
  await preserveTrees({ repository, directory, commits: { base: commit, a: commit, b: commit } })
  for (const side of ["base", "a", "b"])
    for (const name of files) expect(await readFile(join(directory, side, name), "utf8")).toBe(`${name}\n${content}`)
}, 5000)

test("keeps both battle revisions after the original checkout changes, without touching its index", async () => {
  const directoryRoot = await mkdtemp(join(tmpdir(), "arena-summary-evidence-"))
  await using tmp = {
    path: directoryRoot,
    [Symbol.asyncDispose]: () => rm(directoryRoot, { recursive: true, force: true }),
  }
  await $`git init`.cwd(tmp.path).quiet()
  await $`git config user.email test@example.com`.cwd(tmp.path).quiet()
  await $`git config user.name test`.cwd(tmp.path).quiet()
  await writeFile(join(tmp.path, "answer.txt"), "A\n")
  await writeFile(join(tmp.path, ".gitattributes"), "answer.txt filter=unsafe\nanswer.txt export-ignore\n")
  await symlink("/outside-the-battle", join(tmp.path, "linked"))
  await $`git add answer.txt .gitattributes linked`.cwd(tmp.path).quiet()
  await $`git commit -m A`.cwd(tmp.path).quiet()
  const a = (await $`git rev-parse HEAD`.cwd(tmp.path).text()).trim()
  await writeFile(join(tmp.path, "answer.txt"), "B\n")
  await $`git add answer.txt`.cwd(tmp.path).quiet()
  await $`git commit -m B`.cwd(tmp.path).quiet()
  const b = (await $`git rev-parse HEAD`.cwd(tmp.path).text()).trim()
  await writeFile(join(tmp.path, "answer.txt"), "next battle\n")
  await $`git add answer.txt`.cwd(tmp.path).quiet()
  const index = (await $`git write-tree`.cwd(tmp.path).text()).trim()
  const directory = join(tmp.path, "evidence")
  await mkdir(directory)
  await $`git config filter.unsafe.smudge 'echo MUTATED'`.cwd(tmp.path).quiet()
  await preserveTrees({ repository: tmp.path, directory, commits: { base: a, a, b } })
  expect(await readFile(join(directory, "a/answer.txt"), "utf8")).toBe("A\n")
  expect(await readFile(join(directory, "b/answer.txt"), "utf8")).toBe("B\n")
  expect(await readFile(join(directory, "b/linked"), "utf8")).toBe("/outside-the-battle")
  expect((await $`git write-tree`.cwd(tmp.path).text()).trim()).toBe(index)
  expect(await readFile(join(tmp.path, "answer.txt"), "utf8")).toBe("next battle\n")
})

test("timeline evidence keeps full tool output and removes private reasoning and routing metadata", () => {
  const previous = process.env.OPENCODE_ARENA
  process.env.OPENCODE_ARENA = "1"
  try {
    const output = "line of evidence\n".repeat(3000)
    const encoded = timeline([
      {
        info: {
          id: "msg",
          sessionID: "session",
          role: "assistant",
          time: { created: 1 },
          modelID: "hidden/model",
          providerID: "hidden-provider",
        },
        parts: [
          { id: "reason", sessionID: "session", messageID: "msg", type: "reasoning", text: "PRIVATE_REASONING" },
          { id: "text", sessionID: "session", messageID: "msg", type: "text", text: "Visible explanation" },
          {
            id: "tool",
            sessionID: "session",
            messageID: "msg",
            type: "tool",
            tool: "shell",
            callID: "provider_call_id",
            state: {
              status: "completed",
              input: { command: "test" },
              output,
              title: "Tests",
              time: { start: 1, end: 2 },
              metadata: { provider: "hidden-provider" },
            },
          },
        ],
      },
    ])
    expect(encoded).not.toContain("PRIVATE_REASONING")
    expect(encoded).not.toContain("hidden/model")
    expect(encoded).not.toContain("hidden-provider")
    expect(encoded).toContain("Visible explanation")
    expect(JSON.parse(encoded)[0].parts.find((part: { type: string }) => part.type === "tool").state.output).toBe(
      output,
    )
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_ARENA
    else process.env.OPENCODE_ARENA = previous
  }
})
