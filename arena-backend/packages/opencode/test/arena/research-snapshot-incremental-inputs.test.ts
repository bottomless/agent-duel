import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { exportInputsArchive, readArchive } from "../../src/arena/research-snapshot/inputs-archive"
import { knownInputs, makeInputsDelta, rememberInputs } from "../../src/arena/research-snapshot/incremental-inputs"
import type { SnapshotJob } from "../../src/arena/research-snapshot/jobs"

test("reuses renamed ignored files across chats in the account, while preserving new files and deletions", async () => {
  await using home = await tmpdir()
  const retained = randomBytes(72_000)
  const fresh = randomBytes(5_000)
  const removed = randomBytes(8_000)
  const limits = { maxArchiveBytes: 500_000, maxFiles: 100, maxPatchBytes: 500_000, deniedPaths: [".env*"] }
  const cacheDirectory = path.join(home.path, "indexes")
  async function stage(turnID: string, files: Record<string, Buffer>) {
    const source = path.join(home.path, turnID)
    const folder = path.join(source, "ignored")
    await mkdir(folder, { recursive: true })
    for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(folder, name), bytes)
    await writeFile(path.join(source, "frozen.json"), JSON.stringify({
      format: "agent-duel-frozen-inputs", formatVersion: 1, frozenAt: "2026-01-01",
      roots: Object.keys(files).map(path => ({ path, type: "file", method: "copy" })), omitted: [], notStaged: [],
    }))
    const baseTree = "a".repeat(40)
    const fullPath = path.join(source, "full.tar.zst")
    const full = await exportInputsArchive({ source, destination: fullPath, baseTree, limits, engine: {} })
    const job = { kind: "inputs", accountID: "a", destination: "https://control.example", partition: "a", side: null,
      turnID, chatID: "chat-" + turnID, stagedPath: fullPath, stagedSha256: full.sha256 } as SnapshotJob
    return { job, fullPath, fullMeta: full.diagnostics, cacheDirectory, limits, sha256: full.sha256 }
  }
  const first = await stage("first", { old: retained, removed })
  const next = await stage("next", { renamed: retained, addition: fresh, empty: Buffer.alloc(0) })
  const id = "a".repeat(64)
  await rememberInputs({ ...first, objectID: id })
  expect(await knownInputs(next)).toEqual([id])
  expect(await knownInputs({ ...next, job: { ...next.job, accountID: "another" } })).toEqual([])
  const output = path.join(home.path, "delta")
  const candidate = { id, kind: "inputs" as const, turnID: "first", chatID: "chat-first", depth: 0, sha256: first.sha256 }
  const produced = await makeInputsDelta({ ...next, output, fullMeta: { ...next.fullMeta }, candidates: [candidate] })
  expect(produced?.dependencies).toEqual([id])
  expect((await readFile(output)).length).toBeLessThan((await readFile(next.fullPath)).length / 2)
  const inline: Buffer[] = []
  for await (const entry of readArchive(output)) {
    for await (const chunk of entry.body) if (entry.path.toString().startsWith("objects/")) inline.push(chunk)
  }
  expect(Buffer.concat(inline)).toEqual(fresh)
})
