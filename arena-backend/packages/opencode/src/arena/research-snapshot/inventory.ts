import { createHash, randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGzip } from "node:zlib"
import { gitBytes } from "./git-objects"
import {
  safeRelativePath,
  frozenLayout,
  inputsSource,
  readsSource,
  recordedReadsLayout,
  repoSource,
  sourcesDirectory,
  turnKey,
} from "./inputs-archive"
import { readRepoRecord } from "./repo-bundle"
import { deniedBytesMatcher, deniedPathMatcher, withLocalDeniedPaths, type EffectiveLimits } from "./policy"
import type { SnapshotJob } from "./jobs"
import { storedPatchSource } from "./historical-backfill"

export const inventoryKind = {
  base: "inventory",
  side: "sideInventory",
  reads: "readsInventory",
  inputs: "inputsInventory",
  repo: "repoInventory",
} as const

async function* records(job: SnapshotJob, directory: string, limits: EffectiveLimits) {
  const repo = { root: job.projectRoot, ...(job.gitDir ? { gitDir: job.gitDir } : {}) }
  const denied = deniedPathMatcher(withLocalDeniedPaths(limits).deniedPaths)
  yield {
    format: "agent-duel-upload-inventory",
    version: 1,
    turnID: job.turnID,
    kind: job.kind,
    side: job.side,
    epoch: job.epoch,
    baseTree: job.baseTree,
    slots: ["base", "repo", "side:a", "side:b", "reads:a", "reads:b", "inputs", "environment"],
  }
  if (job.kind === "base" || job.kind === "side") {
    let paths: Buffer | undefined
    try {
      paths =
        job.kind === "side"
          ? await gitBytes(repo, "inventory_patch", [
              "diff-tree",
              "--no-renames",
              "--no-commit-id",
              "--name-only",
              "-r",
              "-z",
              job.baseTree,
              job.endTree!,
            ])
          : await gitBytes(repo, "inventory_tree", ["ls-tree", "-r", "-z", "--name-only", job.baseTree])
    } catch {
      if (job.side) {
        const patch = await readFile(storedPatchSource(directory, job.turnID, job.side)).catch(() => undefined)
        if (patch) {
          const stats = await gitBytes(repo, "inventory_stored_patch", ["apply", "--numstat", "-z", "-"], {
            stdin: patch,
          }).catch(() => undefined)
          if (stats)
            paths = Buffer.from(stats.toString("latin1").replace(/(^|\0)[^\t\0]+\t[^\t\0]+\t/g, "$1"), "latin1")
        }
      }
    }
    if (!paths) yield { slot: job.kind, gap: "git_paths_unavailable" }
    else {
      const drop = deniedBytesMatcher(limits.deniedPaths)
      for (let start = 0; start < paths.length; ) {
        const end = paths.indexOf(0, start)
        if (end < 0) throw new Error("Truncated Git path inventory")
        const raw = paths.subarray(start, end)
        start = end + 1
        if (drop(raw)) continue
        const name = raw.toString("utf8")
        yield Buffer.from(name).equals(raw)
          ? { slot: job.kind, path: name }
          : { slot: job.kind, pathBase64: raw.toString("base64") }
      }
    }
  }
  if (job.kind === "base" || job.kind === "inputs") {
    const layout = await frozenLayout({ baseTree: job.baseTree, regenerable: { repository: repo }, source: inputsSource(directory, job.turnID), limits }).catch((error) => {
      if (job.kind === "base" || error?.reason === "inputs_not_frozen") return undefined
      throw error
    })
    if (!layout) yield { slot: "inputs", gap: "frozen_tree_unavailable" }
    else {
      for (const entry of layout.entries)
        yield { slot: "inputs", path: entry.path, type: entry.kind, bytes: entry.size }
      for (const item of [...layout.omitted, ...layout.record.notStaged])
        yield {
          slot: "inputs",
          gap: item.reason,
          ...(safeRelativePath(item.path) && !denied(item.path) ? { path: item.path } : {}),
        }
    }
  }
  if (job.kind === "base" || job.kind === "repo") {
    const history = await readRepoRecord(repoSource(directory, job.turnID))
    if (!history) yield { slot: "repo", gap: "frozen_refs_unavailable" }
    else for (const ref of history.refs) yield { slot: "repo", ref: ref.name, oid: ref.oid }
  }
  if (job.kind === "reads" && job.side) {
    const side = job.side
    const { recorded, events, unreadable } = await recordedReadsLayout({
      source: readsSource(directory, job.turnID, side),
      limits,
    })
    if (!recorded) yield { slot: "reads", side, gap: "no_read_log" }
    if (unreadable) yield { slot: "reads", side, gap: "unreadable_log_entries", count: unreadable }
    for (const event of events) {
      if ((!event.path && !event.sha256 && !event.gap) || (event.path && denied(event.path))) continue
      yield {
        slot: "reads",
        side,
        root: event.root,
        path: event.path,
        sha256: event.sha256,
        bytes: event.bytes,
        gap: event.gap,
      }
    }
  }
}

/** Freeze once: an interrupted manifest upload must resume with the exact same compressed bytes. */
export async function fileInventory(
  job: SnapshotJob,
  directory: string,
  limits: EffectiveLimits,
  policyDigest: string,
) {
  const parent = path.join(sourcesDirectory(directory), turnKey(job.turnID), "inventories")
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const key = createHash("sha256")
    .update(JSON.stringify(["starting-files-only", job.partition, job.jobID, job.epoch, policyDigest]))
    .digest("hex")
  const file = path.join(parent, key + ".jsonl.gz")
  if (!(await stat(file).catch(() => undefined))) {
    const temp = file + "." + randomUUID()
    try {
      async function* lines() {
        for await (const record of records(job, directory, limits)) yield JSON.stringify(record) + "\n"
      }
      await pipeline(Readable.from(lines()), createGzip(), createWriteStream(temp, { flags: "wx", mode: 0o600 }))
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
  }
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return { file, bytes: (await stat(file)).size, sha256: hash.digest("hex") }
}
