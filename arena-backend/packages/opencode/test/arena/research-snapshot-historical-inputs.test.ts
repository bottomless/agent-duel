import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createHash } from "node:crypto"
import { gitText } from "../../src/arena/research-snapshot/git-objects"
import { historicalInputsAdapter } from "../../src/arena/research-snapshot/historical-inputs"
import {
  inputsSource,
  readsSource,
  FROZEN_RECORD_NAME,
  FROZEN_TREE_DIRNAME,
  READS_LOG_NAME,
  READS_BLOBS_DIRNAME,
} from "../../src/arena/research-snapshot/inputs-archive"

test("recovers old candidates under recorded scopes with per-side evidence, current timestamps, and deterministic fallback", async () => {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "historical-inputs-test-")))
  try {
    const root = path.join(tmp, "project")
    const worktree = path.join(root, ".agent-duel", "worktrees", "slot-a")
    const reused = path.join(root, ".agent-duel", "worktrees", "reused")
    const inputs = path.join(tmp, "external")
    const uploads = path.join(tmp, "uploads")
    const directory = path.join(tmp, "snapshots")
    const sha = (s: string) => createHash("sha256").update(s).digest("hex")
    const turnID = "turn"
    const large = "several buffers".repeat(65000)
    const files = new Map([
      [path.join(root, "cache", "large"), large],
      [path.join(root, "cache", "empty"), ""],
      [path.join(root, "cache", "data.csv"), "original directory copy"],
      [path.join(worktree, "cache", "data.csv"), "surviving contestant copy"],
      [path.join(worktree, "cache", "nested", ".env.example"), "excluded"],
      [path.join(worktree, "cache", "private.txt"), "excluded"],
      [path.join(root, "seen.csv"), "source only"],
      [path.join(reused, "seen.csv"), "recycled for another battle"],
      [path.join(root, "unmentioned.csv"), "from copy manifest"],
      [path.join(inputs, "test.csv"), "side A external"],
      [path.join(inputs, "other.csv"), "side B external"],
      [path.join(uploads, "id-1", "offered.txt"), "this battle's attachment"],
      [path.join(uploads, "id-2", "other.txt"), "another battle's attachment"],
    ])
    for (const [file, body] of files) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, body)
    }
    await utimes(path.join(worktree, "cache", "data.csv"), new Date(10_000), new Date(10_000))
    await symlink(inputs, path.join(worktree, "cache", "jump"))
    await gitText({ root }, "init", ["init", "--quiet"])
    const tree = await gitText({ root }, "tree", ["write-tree"])
    const json = (kind: string, data: unknown, runID?: string) => ({
      kind,
      turnID,
      runID,
      data: Buffer.from(JSON.stringify(data)),
      compression: "none",
    })
    const manifest = {
      entries: [
        { state: "copied", relativePath: "cache", type: "directory" },
        { state: "copied", relativePath: "unmentioned.csv", type: "file", sourceIdentity: { size: 19, mtimeMs: 1 } },
      ],
    }
    const parts = (side: "a" | "b") => {
      const tool = (name: string, input: unknown) => ({
        type: "tool",
        tool: name,
        state: { status: "completed", input },
      })
      return [
        ...(side === "a"
          ? [
              {
                info: { id: side, role: "user" },
                parts: [
                  { type: "file", url: "arena-image:sha256:" + sha("image"), filename: "attachment.png" },
                  {
                    type: "text",
                    text: "Uploaded file: offered.txt\nPath: " + path.join(uploads, "id-1", "offered.txt"),
                    metadata: { arenaAttachment: { kind: "file", label: "offered.txt" } },
                  },
                ],
              },
            ]
          : [{ info: { id: side, role: "user" }, parts: [] }]),
        {
          info: { id: side + "-m", role: "assistant" },
          parts: [
            tool("read", { filePath: "seen.csv" }),
            tool("bash", { command: "cat " + path.join(inputs, "test.csv") }),
            tool("read", { filePath: path.join(uploads, "id-2", "other.txt") }),
            tool("read", { filePath: path.join(inputs, side === "a" ? "test.csv" : "other.csv") }),
          ],
        },
      ]
    }
    const artifacts = new Map<string, Record<string, unknown>>([
      ["turn|copy-manifest", json("other", manifest)],
      ...(["a", "b"] as const).map(
        (side) =>
          [side + "|transcript", json("transcript", [{ sessionID: side, messages: parts(side) }], side)] as const,
      ),
      ["a|image|" + sha("image"), { kind: "image", turnID, runID: "a", data: Buffer.from("image") }],
    ])
    const calls: string[] = []
    const adapter = historicalInputsAdapter({
      sourceID: "test",
      inputRootsFor: () => [inputs],
      attachmentRoots: [uploads],
      transfer: {
        async backfillEvidence(input) {
          calls.push(String(input.side))
          expect(JSON.stringify(input)).not.toContain(tmp)
          expect(JSON.stringify(input)).not.toContain("id-2")
          if (input.side === "b") throw Error("model offline")
          const transcript = input.transcript as {
            events: { id: string; tool: string; paths: { id: string; path: string }[] }[]
          }
          const event = transcript.events.find((e) => e.tool === "bash")!
          return {
            status: "ready",
            evidence: {
              method: "model",
              actions: [
                { eventID: event.id, pathID: event.paths[0]!.id, path: event.paths[0]!.path, action: "read" },
                { eventID: event.id, pathID: "bad", path: "input-1/private.txt", action: "read" },
              ],
            },
          }
        },
      },
    })
    const result = await adapter.recoverInputs({
      directory,
      turnID,
      chatID: "c",
      projectID: "p",
      repository: { root },
      turn: { createdAt: new Date(5_000), voteAt: new Date(20_000) },
      documents: { row: () => undefined, artifact: async (id) => artifacts.get(id), worktreeOwned: (id) => id === "a" },
      sides: (["a", "b"] as const).map((side) => ({
        side,
        runID: side,
        run: { rootSessionID: side, promptMessageID: side, worktree: side === "a" ? worktree : reused },
      })),
      provenance: { base: { tree, source: "frozen_tree" }, sides: {} },
      deniedPaths: ["private.txt"],
      wanted: { inputs: true, reads: ["a", "b"] },
      signal: new AbortController().signal,
    })
    expect(calls).toEqual(["a", "b"])
    expect(result.inputs?.status).toBe("materialized")
    const base = inputsSource(directory, turnID)
    const staged = path.join(base, FROZEN_TREE_DIRNAME)
    expect(await readFile(path.join(staged, "cache", "data.csv"), "utf8")).toBe("surviving contestant copy")
    expect(await readFile(path.join(staged, "seen.csv"), "utf8")).toBe("source only")
    for (const name of ["cache/nested/.env.example", "cache/private.txt", "cache/jump/test.csv"])
      expect(await stat(path.join(staged, name)).catch(() => null)).toBeNull()
    const record = JSON.parse(await readFile(path.join(base, FROZEN_RECORD_NAME), "utf8"))
    expect(record.recovery.files.find((f: { path: string }) => f.path === "cache/data.csv")).toMatchObject({
      source: "worktree-a", verification: "unverified", modifiedSinceBattleStart: true, modifiedAfterBattle: false,
    })
    const index = JSON.parse(await readFile(path.join(base, "frozen-hashes.json"), "utf8"))
    const largeFile = await stat(path.join(staged, "cache", "large"), { bigint: true })
    expect(index["cache/large"]).toEqual({
      dev: String(largeFile.dev), ino: String(largeFile.ino), size: large.length,
      mtimeNs: String(largeFile.mtimeNs), ctimeNs: String(largeFile.ctimeNs), sha256: sha(large),
    })
    expect(await readFile(path.join(staged, "cache", "large"), "utf8")).toBe(large)
    expect(index["cache/empty"].sha256).toBe(sha(""))
    expect(JSON.stringify(record)).not.toContain('"ino":')
    expect(record.recovery.files.find((f: { path: string }) => f.path === "unmentioned.csv")).toMatchObject({
      originalMtimeMs: 1,
      modifiedAfterBattle: true,
      verification: "unverified",
      source: "project",
    })
    for (const side of ["a", "b"] as const) {
      const root = readsSource(directory, turnID, side)
      const log = await readFile(path.join(root, READS_LOG_NAME), "utf8")
      expect(log).not.toContain("id-2")
      expect(await readFile(path.join(root, READS_BLOBS_DIRNAME, sha("source only")), "utf8")).toBe("source only")
      expect(log).toContain('"source":"recovered_workspace"')
      const body = side === "a" ? "side A external" : "side B external"
      expect(await readFile(path.join(root, READS_BLOBS_DIRNAME, sha(body)), "utf8")).toBe(body)
      if (side === "a") {
        expect(log).toContain('"via":"model"')
        expect(await readFile(path.join(root, READS_BLOBS_DIRNAME, sha("image")), "utf8")).toBe("image")
      } else expect(log).toContain('"b":"unavailable"')
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
