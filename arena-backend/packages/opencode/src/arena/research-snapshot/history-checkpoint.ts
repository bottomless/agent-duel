import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { gitText, type IsolatedRepository } from "./git-objects"
import type { FrozenRef, RepoRecord } from "./repo-bundle"
import type { SnapshotJob } from "./jobs"
import type { IncrementalCandidate } from "./incremental-git"

export interface HistoryProjection {
  // Older maps have only a diagnostic cutoff, which an incremental export could inherit from its donor.
  raw: { digest: string; cutoff?: string }
  commits: [string, string][]
  refs: readonly FrozenRef[]
  head: RepoRecord["head"]
  refsDigest: string
  metadata: Record<string, unknown>
  format: RepoRecord["objectFormat"]
  fullBytes?: number
}
const receipt = "verified-history"
const validID = /^[0-9a-f]{64}$/
const maxMapBytes = 12 * 1024 * 1024

/** This directory contains only objects reachable from a verified, path-filtered capture. */
export async function saveHistoryProjection(
  source: string,
  verified: IsolatedRepository,
  projection: HistoryProjection,
) {
  const raw = JSON.stringify(projection)
  if (Buffer.byteLength(raw) > maxMapBytes) return
  const stage = path.join(source, receipt + "-" + randomUUID())
  await mkdir(stage, { mode: 0o700 })
  try {
    const counts = await gitText(verified.repository, "size_history_cache", ["count-objects", "-v"], {
      env: verified.env,
    })
    const bytes = [...counts.matchAll(/^(?:size|size-pack): (\d+)$/gm)].reduce(
      (total, m) => total + 1024 * Number(m[1]),
      Buffer.byteLength(raw),
    )
    await writeFile(path.join(stage, "map.json"), raw, { mode: 0o600 })
    await writeFile(path.join(stage, "size"), String(bytes), { mode: 0o600 })
    await rename(verified.repository.gitDir, path.join(stage, "repo.git"))
    await rm(path.join(source, receipt), { recursive: true, force: true })
    await rename(stage, path.join(source, receipt))
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

function durable(directory: string) {
  return path.join(directory, "history-projections-v1")
}

export async function rememberHistoryProjection(
  source: string,
  cacheDirectory: string,
  objectID: string,
  job: SnapshotJob,
) {
  if (!validID.test(objectID) || !job.stagedSha256) return
  const stage = path.join(source, receipt)
  const raw = await readFile(path.join(stage, "map.json"))
  const root = durable(cacheDirectory)
  const proof = {
    id: objectID,
    sha256: job.stagedSha256,
    chatID: job.chatID,
    projectID: job.projectID,
    policyDigest: JSON.parse(job.stagedMeta ?? "{}").policyDigest,
    mapSha256: createHash("sha256").update(raw).digest("hex"),
  }
  await writeFile(path.join(stage, "proof.json"), JSON.stringify(proof), { mode: 0o600 })
  await mkdir(root, { recursive: true, mode: 0o700 })
  await rename(stage, path.join(root, objectID)).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error
  })
  const entries = await Promise.all(
    (await readdir(root))
      .filter((x) => validID.test(x))
      .map(async (name) => {
        const dir = path.join(root, name)
        try {
          return { dir, time: (await stat(dir)).mtimeMs, bytes: Number(await readFile(path.join(dir, "size"), "utf8")) }
        } catch {
          return undefined
        }
      }),
  )
  let total = 0
  for (const [i, item] of entries
    .filter((x) => x !== undefined)
    .sort((a, b) => b.time - a.time)
    .entries()) {
    total += item.bytes
    if (i >= 64 || !Number.isFinite(total) || total > 5_000_000_000 || Date.now() - item.time > 30 * 86400_000)
      await rm(item.dir, { recursive: true, force: true })
  }
}

export async function readHistoryProjection(
  cacheDirectory: string,
  job: SnapshotJob,
  candidate: IncrementalCandidate,
  policyDigest: string,
) {
  if (!validID.test(candidate.id)) return undefined
  const directory = path.join(durable(cacheDirectory), candidate.id)
  const proof = JSON.parse(await readFile(path.join(directory, "proof.json"), "utf8"))
  if (
    proof.id !== candidate.id ||
    proof.sha256 !== candidate.sha256 ||
    proof.chatID !== job.chatID ||
    proof.projectID !== job.projectID ||
    proof.policyDigest !== policyDigest
  )
    return undefined
  const file = path.join(directory, "map.json")
  if ((await stat(file)).size > maxMapBytes) return undefined
  const raw = await readFile(file)
  if (createHash("sha256").update(raw).digest("hex") !== proof.mapSha256) return undefined
  const projection = JSON.parse(raw.toString("utf8")) as HistoryProjection
  return { projection, objects: path.join(directory, "repo.git", "objects") }
}
