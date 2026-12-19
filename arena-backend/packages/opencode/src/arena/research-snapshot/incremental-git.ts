import { randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { header, Meter, padding, paxEntry, paxRecord, syncFile, zstdCompressor } from "./archive"
import {
  createIsolatedRepository,
  GitCommandError,
  gitBytes,
  gitText,
  objectFormatOf,
  projectTrees,
  repositoryArgs,
  repositoryEnvironment,
  type IsolatedRepository,
  type ObjectFormat,
  type SnapshotRepository,
} from "./git-objects"
import type { SnapshotJob } from "./jobs"
import { applyInIsolation } from "./patch"
import { deniedBytesMatcher, type EffectiveLimits } from "./policy"
import { fileDigest, historyCutoff, installRefs, openPinnedHistory, projectHistory, readRepoRecord as readFrozenRecord, refsDigest, type FrozenRef } from "./repo-bundle"
import { readHistoryProjection, saveHistoryProjection } from "./history-checkpoint"

/**
 * Git delta format 1, the incremental transport of a `base` archive or a `repo` bundle. The logical
 * artifact stays format 1: the control plane rebuilds a full archive or bundle from the delta and
 * the immutable objects it names, and every existing check runs on that.
 *
 * A delta is a zstd-compressed pax tar. Its first entry, `agent-duel-git-delta.json`, names one
 * dependency by its opaque object ID. A `base` delta is either `identity` (the retained starting
 * tree is the dependency's tree) or `patch` (the entry `delta.patch`, in the side patch format,
 * turns the dependency's tree into it). A `repo` delta lists every ref and HEAD and carries, as
 * `delta.pack`, a thin pack of the objects the dependency's bundle does not hold.
 *
 * Only retained trees and retained history go in. A dependency's tree must come out the same from
 * today's path policy before a patch against it is written, because a patch holds the lines it
 * removes. Anything that does not hold returns `undefined`, and the collector sends the full file.
 */
export const GIT_DELTA_FORMAT = "agent-duel-git-delta"
export const GIT_DELTA_VERSION = 1
export const GIT_DELTA_HEADER_NAME = "agent-duel-git-delta.json"
export const GIT_DELTA_PATCH_NAME = "delta.patch"
export const GIT_DELTA_PACK_NAME = "delta.pack"

/** The control plane refuses a longer chain; a candidate this deep starts a full checkpoint instead. */
const MAX_DEPENDENCY_DEPTH = 16
const MAX_PATCH_CANDIDATES = 3
/** Recent commits remembered with a bundle's refs, so a rewritten tip still finds shared history. */
const MAX_HAVES = 1024
/** A bundle up to this size is opened when it is remembered, to list those commits. */
const REMEMBER_UNBUNDLE_BYTES = 256 * 1024 * 1024
const MAX_RECORD_BYTES = 8 * 1024 * 1024
const CACHE_EXPIRY_MS = 90 * 24 * 60 * 60_000
const STALE_WORK_MS = 24 * 60 * 60_000
const CACHE_LIMITS = {
  objects: { files: 256, bytes: 64 * 1024 * 1024 },
  trees: { files: 512, bytes: 1024 * 1024 },
  haves: { files: 16, bytes: 4 * 1024 * 1024 },
} as const

const OBJECT_ID = /^[0-9a-f]{64}$/
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

/** One immutable object the control plane offers as a dependency. */
export interface IncrementalCandidate {
  readonly id: string
  readonly kind: "base" | "side" | "repo" | "inputs" | "reads"
  readonly turnID: string
  readonly chatID: string
  readonly side?: "a" | "b" | undefined
  /** A side's retained ending tree, or a base's retained starting tree. */
  readonly tree?: string | undefined
  /** The SHA-256 of the object as stored. */
  readonly sha256: string
  readonly depth: number
}

export interface GitDeltaInput {
  readonly requireDelta?: boolean
  readonly job: SnapshotJob
  /** The staged, verified format 1 file: a tree archive or a retained history bundle. */
  readonly fullPath: string
  readonly fullMeta: Record<string, unknown>
  readonly output: string
  readonly candidates: readonly IncrementalCandidate[]
  readonly limits: EffectiveLimits
  readonly cacheDirectory?: string | undefined
}

interface RepoRecord {
  readonly format: "agent-duel-git-cache"
  readonly version: 1
  readonly kind: "repo"
  readonly objectID: string
  readonly chatID: string
  readonly projectID: string
  readonly turnID: string
  readonly objectFormat: ObjectFormat
  readonly refsDigest: string
  readonly refs: readonly FrozenRef[]
  readonly head: string | null
  /** The bundle's shallow boundaries, sorted. Absent in records from before cut histories had deltas: none. */
  readonly shallow?: readonly string[]
  readonly haves: readonly string[]
  /** The SHA-256 of the object as uploaded, which a candidate repeats. */
  readonly sha256: string | null
  readonly at: number
}

function text(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function record(value: string | null): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function oidPattern(format: ObjectFormat) {
  return format === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/
}

function repositoryOf(job: SnapshotJob): SnapshotRepository {
  return job.gitDir ? { gitDir: job.gitDir, root: job.projectRoot } : { root: job.projectRoot }
}

/** Git history is shared only inside one chat, and never through an object the control plane would refuse. */
function eligible(candidate: IncrementalCandidate, job: SnapshotJob) {
  return (
    OBJECT_ID.test(candidate.id) &&
    candidate.chatID === job.chatID &&
    Number.isInteger(candidate.depth) &&
    candidate.depth >= 0 &&
    candidate.depth < MAX_DEPENDENCY_DEPTH
  )
}

function cacheRoot(cacheDirectory: string) {
  return path.join(cacheDirectory, "git-v1")
}

async function writeAtomic(file: string, body: string) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const partial = `${file}.${randomUUID()}.partial`
  try {
    await writeFile(partial, body, { mode: 0o600, flag: "wx" })
    await rename(partial, file)
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readJSON(file: string, limit: number): Promise<unknown> {
  try {
    if ((await stat(file)).size > limit) return undefined
    return JSON.parse(await readFile(file, "utf8"))
  } catch {
    return undefined
  }
}

/** Keeps each cache directory inside its file count, byte total and age, oldest first out. */
async function prune(root: string, now = Date.now()) {
  for (const [name, limit] of Object.entries(CACHE_LIMITS)) {
    const directory = path.join(root, name)
    const files: { file: string; bytes: number; at: number }[] = []
    for (const entry of await readdir(directory).catch(() => [] as string[])) {
      const file = path.join(directory, entry)
      const info = await stat(file).catch(() => undefined)
      if (!info) continue
      if (now - info.mtimeMs > CACHE_EXPIRY_MS || (entry.endsWith(".partial") && now - info.mtimeMs > STALE_WORK_MS)) {
        await rm(file, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      files.push({ file, bytes: info.size, at: info.mtimeMs })
    }
    files.sort((left, right) => right.at - left.at)
    let bytes = 0
    for (const [index, item] of files.entries()) {
      bytes += item.bytes
      if (index >= limit.files || bytes > limit.bytes) await rm(item.file, { force: true }).catch(() => undefined)
    }
  }
  // A crash can leave a scratch directory behind.
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (!entry.startsWith("work-")) continue
    const directory = path.join(root, entry)
    const info = await stat(directory).catch(() => undefined)
    if (info && now - info.mtimeMs > STALE_WORK_MS)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Remembers which tree a retained tree was projected from. A retained tree that lost entries exists
 * only while it is exported, so a later patch against it has to build it again from this.
 */
async function rememberTree(cacheDirectory: string, retained: string, original: string) {
  if (retained === original) return
  const root = cacheRoot(cacheDirectory)
  await writeAtomic(path.join(root, "trees", `${retained}.json`), `${JSON.stringify({ original, at: Date.now() })}\n`)
  await prune(root)
}

async function originalOf(cacheDirectory: string | undefined, retained: string) {
  if (!cacheDirectory) return undefined
  const known = await readJSON(path.join(cacheRoot(cacheDirectory), "trees", `${retained}.json`), 4096)
  const original =
    typeof known === "object" && known !== null ? text((known as Record<string, unknown>).original) : undefined
  return original && original.length === retained.length && /^[0-9a-f]+$/.test(original) ? original : undefined
}

async function* chunksOf(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return
      yield chunk.value
    }
  } finally {
    reader.releaseLock()
  }
}

/** Streams a Git command's output to a new file. More than `limit` bytes fails, and the delta with it. */
async function gitToFile(input: {
  readonly repository: SnapshotRepository
  readonly operation: string
  readonly args: readonly string[]
  readonly env: Record<string, string>
  readonly stdin?: Uint8Array
  readonly destination: string
  readonly limit: number
}) {
  const child = Bun.spawn(["git", ...repositoryArgs(input.repository), ...input.args], {
    env: input.env,
    stdin: input.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const meter = new Meter(input.limit)
  try {
    await pipeline(chunksOf(child.stdout), meter, createWriteStream(input.destination, { flags: "wx", mode: 0o600 }))
    if ((await child.exited) !== 0) {
      throw new GitCommandError(input.operation, (await stderr).trim() || `git ${input.args[0]} failed`)
    }
    return { bytes: meter.bytes, sha256: meter.hash.digest("hex") }
  } finally {
    child.kill()
    await child.exited.catch(() => undefined)
  }
}

async function* containerEntries(input: {
  readonly header: Record<string, unknown>
  readonly payload?: { readonly name: string; readonly file: string; readonly bytes: number } | undefined
}): AsyncGenerator<Buffer> {
  const head = Buffer.from(`${JSON.stringify(input.header)}\n`)
  if (head.length > 32 * 1024 * 1024) throw new Error("Delta metadata exceeds the reader limit")
  yield header({ name: Buffer.from(GIT_DELTA_HEADER_NAME), mode: 0o644, size: head.length, type: "0" })
  yield head
  yield padding(head.length)
  if (input.payload) {
    const { name, file, bytes } = input.payload
    if (bytes >= 0o77777777777) yield* paxEntry([paxRecord("size", Buffer.from(String(bytes)))])
    yield header({ name: Buffer.from(name), mode: 0o644, size: bytes, type: "0" })
    let written = 0
    for await (const chunk of createReadStream(file)) {
      written += (chunk as Buffer).length
      yield chunk as Buffer
    }
    if (written !== bytes) throw new Error("The delta payload changed while it was packaged")
    yield padding(bytes)
  }
  yield Buffer.alloc(1024)
}

/** Writes one delta file and returns its size. A delta of more than `limit` bytes is no saving and fails. */
async function writeContainer(input: {
  readonly output: string
  readonly header: Record<string, unknown>
  readonly payload?: { readonly name: string; readonly file: string; readonly bytes: number } | undefined
  readonly limit: number
}) {
  const partial = `${input.output}.partial`
  await rm(partial, { force: true })
  const meter = new Meter(input.limit)
  try {
    await pipeline(
      containerEntries(input),
      zstdCompressor(),
      meter,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    )
    await syncFile(partial)
    await rename(partial, input.output)
    return meter.bytes
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
}

async function hasTree(repository: SnapshotRepository, tree: string) {
  return (await gitText(repository, "probe_delta_tree", ["cat-file", "-t", tree]).catch(() => undefined)) === "tree"
}

/** Whether Git writes this exact tree back from an index, which is how the control plane rebuilds it. */
async function reproducible(repository: SnapshotRepository, tree: string) {
  return (await applyInIsolation({ repository, baseTree: tree, patchFile: "", empty: true })) === tree
}

/** The side patch format, between two retained trees. */
function writeTreePatch(input: {
  readonly repository: SnapshotRepository
  readonly from: string
  readonly to: string
  readonly destination: string
  readonly limit: number
}) {
  return gitToFile({
    repository: input.repository,
    operation: "write_base_delta",
    env: repositoryEnvironment(),
    args: [
      "diff-tree",
      "-p",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-textconv",
      "--no-ext-diff",
      "--no-color",
      "--submodule=short",
      "--ignore-submodules=none",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "-r",
      input.from,
      input.to,
    ],
    destination: input.destination,
    limit: input.limit,
  })
}

async function baseDelta(input: GitDeltaInput, work: string) {
  const { job, limits } = input
  // These are the reader's per-expansion bounds. Bigger verified trees remain full checkpoints.
  if (
    Number(input.fullMeta.totalBytes) > 64 * 1024 ** 3 ||
    Number(input.fullMeta.files) + Number(input.fullMeta.directories) > 2_000_000
  )
    return undefined
  const target = text(input.fullMeta.retainedBaseTree)
  if (!target) return undefined
  const objectFormat = objectFormatOf(job.baseTree)
  if (objectFormatOf(target) !== objectFormat) return undefined
  if (input.cacheDirectory) await rememberTree(input.cacheDirectory, target, job.baseTree).catch(() => undefined)
  // Nothing of this turn is a dependency of its own starting tree: not its earlier attempt, and
  // never a side, whose result an evaluation holds out.
  const usable = input.candidates.filter(
    (candidate) =>
      (candidate.kind === "base" || candidate.kind === "side") &&
      eligible(candidate, job) &&
      candidate.turnID !== job.turnID &&
      candidate.tree !== undefined &&
      oidPattern(objectFormat).test(candidate.tree),
  )
  if (!usable.length) return undefined
  const fullBytes = input.requireDelta ? limits.maxArchiveBytes + 1 : (await stat(input.fullPath)).size
  const repository = repositoryOf(job)
  const drop = deniedBytesMatcher(limits.deniedPaths)
  const common = {
    format: GIT_DELTA_FORMAT,
    version: GIT_DELTA_VERSION,
    kind: "base",
    objectFormat,
    tree: target,
    engine: record(job.engine),
  }
  const dependencyOf = (candidate: IncrementalCandidate) => ({
    id: candidate.id,
    kind: candidate.kind,
    tree: candidate.tree,
  })
  const identity = async (candidate: IncrementalCandidate) => {
    await writeContainer({
      output: input.output,
      header: { ...common, mode: "identity", dependency: dependencyOf(candidate) },
      limit: fullBytes - 1,
    })
    return { dependencies: [candidate.id] }
  }

  const same = usable.filter((candidate) => candidate.tree === target).sort((left, right) => left.depth - right.depth)
  // An earlier archive of the same tree is copied entry by entry, whatever the tree holds.
  const copy = same.find((candidate) => candidate.kind === "base")
  if (copy) return identity(copy)
  const winner = same[0]
  if (winner) {
    // The winner's result became this turn's start. The control plane rebuilds it with Git, which
    // writes neither legacy modes nor empty directories.
    const projection = await projectTrees({ repository, trees: [job.baseTree], drop })
    try {
      if (projection.trees[0]!.oid !== target || !(await reproducible(projection.repository, target))) return undefined
    } finally {
      await projection.dispose()
    }
    return identity(winner)
  }

  let best: { readonly file: string; readonly bytes: number; readonly id: string } | undefined
  const ordered = [...usable].sort(
    (left, right) => Number(right.kind === "side") - Number(left.kind === "side") || left.depth - right.depth,
  )
  for (const [index, candidate] of ordered.slice(0, MAX_PATCH_CANDIDATES).entries()) {
    const prior = candidate.tree!
    const original = (await originalOf(input.cacheDirectory, prior)) ?? prior
    if (!(await hasTree(repository, original))) continue
    const projection = await projectTrees({ repository, trees: [original, job.baseTree], drop }).catch(() => undefined)
    if (!projection) continue
    try {
      // Today's policy must retain exactly the tree that was stored: the patch carries its lines.
      if (projection.trees[0]!.oid !== prior || projection.trees[1]!.oid !== target) continue
      const patchFile = path.join(work, `${index}.patch`)
      const patch: { bytes: number; sha256: string } | undefined = await writeTreePatch({
        repository: projection.repository,
        from: prior,
        to: target,
        destination: patchFile,
        limit: limits.maxPatchBytes,
      }).catch(() => undefined)
      if (!patch) continue
      const applied: string | undefined = await applyInIsolation({
        repository: projection.repository,
        baseTree: prior,
        patchFile,
        empty: patch.bytes === 0,
      }).catch(() => undefined)
      if (applied !== target) continue
      const file = path.join(work, `${index}.delta`)
      const bytes = await writeContainer({
        output: file,
        header: {
          ...common,
          mode: "patch",
          dependency: dependencyOf(candidate),
          patch: { bytes: patch.bytes, sha256: patch.bytes === 0 ? EMPTY_SHA256 : patch.sha256 },
        },
        payload: patch.bytes === 0 ? undefined : { name: GIT_DELTA_PATCH_NAME, file: patchFile, bytes: patch.bytes },
        limit: (best?.bytes ?? fullBytes) - 1,
      }).catch(() => undefined)
      if (bytes === undefined) continue
      best = { file, bytes, id: candidate.id }
      if (bytes * 2 <= fullBytes) break
    } finally {
      await projection.dispose()
    }
  }
  if (!best) return undefined
  await rename(best.file, input.output)
  return { dependencies: [best.id] }
}

interface BundleHeads {
  readonly refs: readonly FrozenRef[]
  readonly head: string | null
  /** Over `refs` and `head` only, as the staged bundle's metadata records it. */
  readonly refsDigest: string
  /** Native shallow boundaries, from the reserved `refs/agent-duel-shallow/<oid>` refs, sorted. */
  readonly shallow: readonly string[]
}

const SHALLOW_PREFIX = "refs/agent-duel-shallow/"

/** The refs a bundle lists, read from its header alone. */
async function bundleHeads(
  scratch: IsolatedRepository,
  bundle: string,
  objectFormat: ObjectFormat,
): Promise<BundleHeads | undefined> {
  const listed = (
    await gitText(scratch.repository, "delta_bundle_heads", ["bundle", "list-heads", bundle], { env: scratch.env })
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }))
  if (!listed.length || listed.some((ref) => !oidPattern(objectFormat).test(ref.oid) || !ref.name)) return undefined
  const markers = listed.filter((ref) => ref.name.startsWith(SHALLOW_PREFIX))
  if (markers.some((ref) => ref.name !== SHALLOW_PREFIX + ref.oid)) return undefined
  const head = listed.find((ref) => ref.name === "HEAD")?.oid ?? null
  const refs = listed.filter((ref) => ref.name !== "HEAD" && !ref.name.startsWith(SHALLOW_PREFIX))
  const shallow = markers.map((ref) => ref.oid).sort()
  return { refs, head, refsDigest: refsDigest(refs, head), shallow }
}

function sameShallow(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((oid, i) => oid === right[i])
}

async function fetchBundle(scratch: IsolatedRepository, bundle: string, heads: BundleHeads) {
  // Without them Git looks for the parents the cut left out and refuses the bundle.
  if (heads.shallow.length)
    await writeFile(path.join(scratch.repository.gitDir, "shallow"), heads.shallow.join("\n") + "\n", { flag: "wx" })
  await gitBytes(
    scratch.repository,
    "delta_fetch_bundle",
    [
      "fetch",
      "--quiet",
      "--no-tags",
      bundle,
      ...(heads.refs.length ? ["+refs/*:refs/*", `^${SHALLOW_PREFIX}*`] : []),
      ...(heads.head ? ["+HEAD:refs/agent-duel-frozen/HEAD"] : []),
    ],
    { env: scratch.env },
  )
}

/**
 * The newest commits and their root trees. When the one-year cut moves past a parent, every commit
 * after it gets a new ID, but its trees keep theirs: those trees still bound a later delta.
 */
async function recentCommits(scratch: IsolatedRepository) {
  const listed = await gitText(
    scratch.repository,
    "delta_recent_commits",
    ["log", `--max-count=${MAX_HAVES}`, "--all", "--format=%H %T"],
    {
      env: scratch.env,
    },
  ).catch(() => "")
  return [...new Set(listed.split("\n").filter(Boolean).flatMap((line) => line.split(" ")))]
}

/** The objects of `oids` this repository holds that can bound a history walk. */
async function present(scratch: IsolatedRepository, oids: readonly string[]) {
  if (!oids.length) return []
  const answered = await gitText(scratch.repository, "delta_probe_objects", ["cat-file", "--batch-check"], {
    env: scratch.env,
    stdin: Buffer.from(oids.map((oid) => `${oid}\n`).join("")),
  })
  const found: string[] = []
  for (const line of answered.split("\n")) {
    const [oid, type] = line.split(" ")
    if (oid && (type === "commit" || type === "tag" || type === "tree")) found.push(oid)
  }
  return found
}

function havesFile(cacheDirectory: string, digest: string) {
  return path.join(cacheRoot(cacheDirectory), "haves", `${digest}.json`)
}

async function readHaves(cacheDirectory: string, digest: string, objectFormat: ObjectFormat) {
  const stored = await readJSON(havesFile(cacheDirectory, digest), MAX_RECORD_BYTES)
  if (!Array.isArray(stored)) return undefined
  return stored
    .filter((oid): oid is string => typeof oid === "string" && oidPattern(objectFormat).test(oid))
    .slice(0, 2 * MAX_HAVES)
}

async function readRepoRecord(
  cacheDirectory: string,
  candidate: IncrementalCandidate,
  job: SnapshotJob,
  objectFormat: ObjectFormat,
) {
  const stored = await readJSON(
    path.join(cacheRoot(cacheDirectory), "objects", `${candidate.id}.json`),
    MAX_RECORD_BYTES,
  )
  if (typeof stored !== "object" || stored === null) return undefined
  const known = stored as Partial<RepoRecord>
  if (known.format !== "agent-duel-git-cache" || known.version !== 1 || known.kind !== "repo") return undefined
  if (known.objectID !== candidate.id || known.chatID !== job.chatID || known.projectID !== job.projectID)
    return undefined
  if (
    known.objectFormat !== objectFormat ||
    !text(known.refsDigest) ||
    !Array.isArray(known.refs) ||
    !Array.isArray(known.haves)
  )
    return undefined
  // The ID must still name the bytes this record describes.
  if (known.sha256 && known.sha256 !== candidate.sha256) return undefined
  const valid = oidPattern(objectFormat)
  const refs = known.refs.filter(
    (ref) => typeof ref?.name === "string" && typeof ref.oid === "string" && valid.test(ref.oid),
  )
  if (refs.length !== known.refs.length) return undefined
  const head = typeof known.head === "string" && valid.test(known.head) ? known.head : null
  if (refsDigest(refs, head) !== known.refsDigest) return undefined
  const shallow = known.shallow ?? []
  if (!Array.isArray(shallow) || shallow.some((oid) => typeof oid !== "string" || !valid.test(oid))) return undefined
  return {
    refsDigest: known.refsDigest!,
    refs,
    head,
    shallow: [...shallow].sort(),
    haves: known.haves.filter((oid) => typeof oid === "string" && valid.test(oid)),
  }
}

async function repoDelta(input: GitDeltaInput, work: string) {
  const { job, cacheDirectory } = input
  // Without a record of what an earlier bundle held there is nothing to build on.
  if (!cacheDirectory) return undefined
  const objectFormat = objectFormatOf(job.baseTree)
  const usable = input.candidates.filter(
    (candidate) => candidate.kind === "repo" && eligible(candidate, job) && candidate.turnID !== job.turnID,
  )
  if (!usable.length) return undefined
  const scratch = await createIsolatedRepository({ directory: path.join(work, "full.git"), objectFormat })
  const heads = await bundleHeads(scratch, input.fullPath, objectFormat)
  if (!heads || heads.refs.length > 500_000) return undefined
  const expected = text(input.fullMeta.refsDigest)
  if (expected && expected !== heads.refsDigest) return undefined
  const tips = [...new Set([...heads.refs.map((ref) => ref.oid), ...(heads.head ? [heads.head] : [])])]
  const known: {
    readonly candidate: IncrementalCandidate
    readonly prior: NonNullable<Awaited<ReturnType<typeof readRepoRecord>>>
    readonly shared: number
  }[] = []
  for (const candidate of usable) {
    const prior = await readRepoRecord(cacheDirectory, candidate, job, objectFormat)
    if (!prior) continue
    const held = new Set([...prior.refs.map((ref) => ref.oid), ...(prior.head ? [prior.head] : [])])
    known.push({ candidate, prior, shared: tips.filter((oid) => held.has(oid)).length })
  }
  if (!known.length) return undefined
  const fullBytes = input.requireDelta ? (input.limits.maxRepoBytes ?? input.limits.maxArchiveBytes) + 1 : (await stat(input.fullPath)).size
  const headRef = text((input.fullMeta.head as { ref?: unknown } | null | undefined)?.ref)
  const common = {
    format: GIT_DELTA_FORMAT,
    version: GIT_DELTA_VERSION,
    kind: "repo",
    objectFormat,
    refsDigest: heads.refsDigest,
    refs: heads.refs,
    head: {
      oid: heads.head,
      ref: headRef && heads.refs.some((ref) => ref.name === headRef && ref.oid === heads.head) ? headRef : null,
    },
    // Where a history cut at one year ends. The control plane cuts the rebuilt bundle here, so
    // nothing the dependency held from before the window comes back.
    ...(heads.shallow.length ? { shallow: heads.shallow } : {}),
  }

  const same = known
    .filter((item) => item.prior.refsDigest === heads.refsDigest && sameShallow(item.prior.shallow, heads.shallow))
    .sort((left, right) => left.candidate.depth - right.candidate.depth)[0]
  if (same) {
    await writeContainer({
      output: input.output,
      header: {
        ...common,
        mode: "identity",
        dependency: { id: same.candidate.id, kind: "repo", refsDigest: same.prior.refsDigest },
      },
      limit: fullBytes - 1,
    })
    // The same refs reach the same history, so its remembered commits carry over unread.
    if (same.prior.haves.length) {
      await writeAtomic(havesFile(cacheDirectory, heads.refsDigest), `${JSON.stringify(same.prior.haves)}\n`).catch(
        () => undefined,
      )
    }
    return { dependencies: [same.candidate.id] }
  }

  const chosen = known.sort(
    (left, right) => right.shared - left.shared || left.candidate.depth - right.candidate.depth,
  )[0]!
  await fetchBundle(scratch, input.fullPath, heads)
  // Whoever remembers this bundle after its upload finds its recent commits here, already listed.
  await writeAtomic(
    havesFile(cacheDirectory, heads.refsDigest),
    `${JSON.stringify(await recentCommits(scratch))}\n`,
  ).catch(() => undefined)
  // Everything the dependency holds that this history still reaches bounds the walk. A tip that
  // was rewritten or deleted is not here, and the remembered commits behind it stand in.
  const prerequisites = await present(scratch, [
    ...new Set([
      ...chosen.prior.refs.map((ref) => ref.oid),
      ...(chosen.prior.head ? [chosen.prior.head] : []),
      ...chosen.prior.haves,
    ]),
  ])
  // No shared history: a delta would hold everything and still need its dependency.
  if (!prerequisites.length || prerequisites.length > 65_536) return undefined
  const packFile = path.join(work, GIT_DELTA_PACK_NAME)
  const pack = await gitToFile({
    repository: scratch.repository,
    operation: "write_repo_delta",
    env: scratch.env,
    args: ["-c", "pack.threads=1", "pack-objects", "--revs", "--thin", "--stdout", "--delta-base-offset", "-q"],
    stdin: Buffer.from([...tips, ...prerequisites.map((oid) => `^${oid}`)].map((line) => `${line}\n`).join("")),
    destination: packFile,
    limit: fullBytes,
  })
  const objects = await packObjects(packFile)
  const dependency = { id: chosen.candidate.id, kind: "repo", refsDigest: chosen.prior.refsDigest }
  await writeContainer({
    output: input.output,
    header: objects
      ? {
          ...common,
          mode: "pack",
          dependency,
          prerequisites,
          pack: { bytes: pack.bytes, sha256: pack.sha256, objects },
        }
      : { ...common, mode: "refs", dependency, prerequisites: [] },
    payload: objects ? { name: GIT_DELTA_PACK_NAME, file: packFile, bytes: pack.bytes } : undefined,
    limit: fullBytes - 1,
  })
  return { dependencies: [chosen.candidate.id] }
}

/** How many objects a pack file declares in its header. */
async function packObjects(file: string) {
  const handle = await open(file, "r")
  try {
    const head = Buffer.alloc(12)
    const { bytesRead } = await handle.read(head, 0, 12, 0)
    if (bytesRead !== 12 || head.toString("latin1", 0, 4) !== "PACK") throw new Error("Git wrote no pack")
    return head.readUInt32BE(8)
  } finally {
    await handle.close()
  }
}

/**
 * Writes the delta of a staged `base` archive or `repo` bundle to `output` and returns the objects
 * it depends on. `undefined` means the full file is sent: no candidate fits, the delta is not
 * smaller, or anything failed. It reads the local repository and the staged file and nothing else.
 */
export async function makeGitDelta(input: GitDeltaInput): Promise<{ dependencies: string[] } | undefined> {
  const { job } = input
  if ((job.kind !== "base" && job.kind !== "repo") || !input.candidates.length) return undefined
  const work = `${input.output}.work`
  await rm(input.output, { force: true })
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true, mode: 0o700 })
  try {
    return await (job.kind === "base" ? baseDelta(input, work) : repoDelta(input, work))
  } catch {
    // A capture never waits on its delta: the collector sends the full file.
    await rm(input.output, { force: true }).catch(() => undefined)
    return undefined
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Records what a stored object holds, so a later capture can be a delta of it. For a `repo` job,
 * `fullPath` is the staged full bundle, also when its delta was what went up. A `base` or `side`
 * job records only which tree its retained tree was projected from, and reads no file.
 */
export async function rememberGit(input: {
  readonly job: SnapshotJob
  readonly fullPath: string
  readonly objectID: string
  readonly cacheDirectory: string
}): Promise<void> {
  const { job } = input
  if (!OBJECT_ID.test(input.objectID)) return
  const meta = record(job.stagedMeta)
  if (job.kind === "base" || job.kind === "side") {
    const original = job.kind === "base" ? job.baseTree : job.endTree
    const retained = text(job.kind === "base" ? meta.retainedBaseTree : meta.retainedEndTree)
    if (original && retained) await rememberTree(input.cacheDirectory, retained, original)
    return
  }
  if (job.kind !== "repo") return
  const root = cacheRoot(input.cacheDirectory)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const work = await mkdtemp(path.join(root, "work-"))
  try {
    const objectFormat = objectFormatOf(job.baseTree)
    const scratch = await createIsolatedRepository({ directory: path.join(work, "full.git"), objectFormat })
    const heads = await bundleHeads(scratch, input.fullPath, objectFormat)
    if (!heads) return
    let haves = await readHaves(input.cacheDirectory, heads.refsDigest, objectFormat)
    if (!haves && (await stat(input.fullPath)).size <= REMEMBER_UNBUNDLE_BYTES) {
      await fetchBundle(scratch, input.fullPath, heads)
      haves = await recentCommits(scratch)
    }
    const known: RepoRecord = {
      format: "agent-duel-git-cache",
      version: 1,
      kind: "repo",
      objectID: input.objectID,
      chatID: job.chatID,
      projectID: job.projectID,
      turnID: job.turnID,
      objectFormat,
      refsDigest: heads.refsDigest,
      refs: heads.refs,
      head: heads.head,
      ...(heads.shallow.length ? { shallow: heads.shallow } : {}),
      haves: haves ?? [],
      sha256: job.stagedSha256,
      at: Date.now(),
    }
    const body = `${JSON.stringify(known)}\n`
    // A repository with more refs than fit is sent whole each time.
    if (Buffer.byteLength(body) > MAX_RECORD_BYTES) return
    await writeAtomic(path.join(root, "objects", `${input.objectID}.json`), body)
    await prune(root)
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined)
  }
}

export * as SnapshotIncrementalGit from "./incremental-git"

/** Compare small histories when their minimum possible standalone size does not already prove a saving. */
async function smallerThanBundle(repo: IsolatedRepository, bytes: number, commitCount: number, knownBytes?: number) {
  if (knownBytes !== undefined) return bytes < knownBytes
  // Each packed object starts with at least one object header and one RFC 1950 stream (at least 8 bytes).
  if (commitCount * 9 > bytes) return true
  const child = Bun.spawn(
    ["git", ...repositoryArgs(repo.repository), "-c", "pack.threads=1", "bundle", "create", "-", "--all"],
    { env: repo.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  )
  try {
    let emitted = 0
    for await (const chunk of chunksOf(child.stdout)) {
      emitted += chunk.length
      if (emitted > bytes) return true
    }
    return false
  } finally {
    child.kill()
    await child.exited.catch(() => undefined)
  }
}

export async function makePinnedRepoDelta(input: {
  source: string
  job: SnapshotJob
  output: string
  cacheDirectory: string
  policyDigest: string
  candidates: readonly IncrementalCandidate[]
  limits: EffectiveLimits
  maxBytes: number
}) {
  if (input.job.kind !== "repo" || input.maxBytes <= 0) return undefined
  const record = await readFrozenRecord(input.source)
  if (!record?.pinned || record.sourceShallow?.length) return undefined
  await rm(input.output, { force: true })
  const work = await mkdtemp(path.join(path.dirname(input.output), "repo-delta-"))
  const started = performance.now()
  try {
    const source = await openPinnedHistory(input.source, record)
    const cutoff = await historyCutoff(source, record.frozenAt)
    const cutoffMs = Date.parse(cutoff)
    // Git timestamps have second precision. A commit exactly at the cutoff is retained.
    const lastExcludedSecond = Math.floor(cutoffMs / 1000) - 1
    if (await gitText(source.repository, "check_history_window", ["rev-list", "-1", "--min-age=" + lastExcludedSecond, "--all"], { env: source.env })) return undefined
    const targetTypes = await gitText(source.repository, "check_dated_refs", ["for-each-ref", "--format=%(objecttype):%(*objecttype)"], { env: source.env })
    // Tree tags have their own clock and nested tags require peeling. Use the full projector for those.
    if (targetTypes.split("\n").some(type => type !== "commit:" && type !== "tag:commit" && type !== "")) return undefined
    const candidates = input.candidates.filter(
      (c) => c.kind === "repo" && eligible(c, input.job) && c.turnID !== input.job.turnID,
    )
    for (const [i, candidate] of candidates.slice(0, 8).entries()) {
      const checkpoint = await readHistoryProjection(
        input.cacheDirectory,
        input.job,
        candidate,
        input.policyDigest,
      ).catch(() => undefined)
      if (!checkpoint) continue
      const prior = checkpoint.projection
      if (prior.format !== record.objectFormat || refsDigest(prior.refs, prior.head.oid) !== prior.refsDigest) continue
      const dir = path.join(work, String(i))
      await mkdir(dir, { mode: 0o700 })
      try {
        const verified = await createIsolatedRepository({
          directory: path.join(dir, "verified.git"),
          objectFormat: record.objectFormat,
          alternates: [checkpoint.objects],
        })
        const priorCommits = new Map(prior.commits)
        // A narrower window can have removed a merge parent without leaving a shallow marker.
        // Its objects can still seed the pack, but rebuild the mappings when the window widens.
        const priorCutoff = prior.raw.cutoff
        const reuseMappings = typeof priorCutoff === "string" && Date.parse(priorCutoff) <= cutoffMs
        const reuseRefs = reuseMappings && record.refsDigest === prior.raw.digest
        let refs = prior.refs
        let head = { ...prior.head, ref: record.head.ref }
        let mappings = prior.commits
        let prerequisites: string[] = []
        let addedExcluded = 0
        let submodules = false
        let attributes = false
        let pack: { bytes: number; sha256: string; objects: number } | undefined
        const packFile = path.join(dir, "pack")
        if (!reuseRefs) {
          // Only the intersection of the two *frozen* reachable graphs can be a prerequisite.
          const currentCommits = (
            await gitText(
              source.repository,
              "find_current_commits",
              ["rev-list", "--topo-order", "--max-count=70001", "--all"],
              { env: source.env },
            )
          )
            .split("\n")
            .filter(Boolean)
          if (currentCommits.length > 70_000) continue
          const boundaries = currentCommits.filter((oid) => priorCommits.get(oid)).slice(0, 128)
          if (!boundaries.length) continue
          const retained = await createIsolatedRepository({
            directory: path.join(dir, "retained.git"),
            objectFormat: record.objectFormat,
            alternates: [checkpoint.objects, path.join(source.repository.gitDir, "objects")],
          })
          const priorHistory = reuseMappings ? { commits: priorCommits, boundaries } : undefined
          const result = await projectHistory(source, retained, record, input.limits, cutoff, priorHistory)
          refs = result.refs
          head = result.head
          mappings = currentCommits.map((oid) => [oid, result.commits.get(oid)!])
          addedExcluded = result.excludedPaths
          submodules = result.submodules
          attributes = result.attributes
          prerequisites = [...new Set(boundaries.map((oid) => priorCommits.get(oid)!))]
          if (refsDigest(refs, head.oid) !== prior.refsDigest) {
            const tips = [...new Set([...refs.map((r) => r.oid), ...(head.oid ? [head.oid] : [])])]
            const output = await gitToFile({
              repository: retained.repository,
              env: retained.env,
              operation: "pack_added_history",
              args: [
                "-c",
                "pack.threads=1",
                "pack-objects",
                "--revs",
                "--thin",
                "--stdout",
                "--delta-base-offset",
                "-q",
              ],
              stdin: Buffer.from([...tips, ...prerequisites.map((oid) => "^" + oid)].join("\n") + "\n"),
              destination: packFile,
              limit: Math.min(input.maxBytes, input.limits.maxRepoBytes ?? input.limits.maxArchiveBytes),
            })
            const objects = await packObjects(packFile)
            if (objects) {
              pack = { ...output, objects }
              // This repository sees only the cloud donor's retained objects and this actual payload.
              const child = Bun.spawn(
                ["git", ...repositoryArgs(verified.repository), "index-pack", "--stdin", "--fix-thin", "--strict=zeroPaddedFilemode=warn"],
                { env: verified.env, stdin: Bun.file(packFile), stdout: "ignore", stderr: "ignore" },
              )
              if ((await child.exited) !== 0) continue
            }
          }
        }
        await installRefs(verified, refs, head)
        await gitBytes(
          verified.repository,
          "verify_delta_reachability",
          ["rev-list", "--all", "--objects", "--quiet", "--missing=error"],
          { env: verified.env },
        )
        const digest = refsDigest(refs, head.oid)
        const mode = digest === prior.refsDigest ? "identity" : pack ? "pack" : "refs"
        const header = {
          format: GIT_DELTA_FORMAT,
          version: GIT_DELTA_VERSION,
          kind: "repo",
          objectFormat: record.objectFormat,
          refsDigest: digest,
          refs,
          head,
          mode,
          dependency: { id: candidate.id, kind: "repo", refsDigest: prior.refsDigest },
          ...(mode === "identity" ? {} : { prerequisites: pack ? prerequisites : [], ...(pack ? { pack } : {}) }),
        }
        const bytes = await writeContainer({
          output: input.output,
          header,
          payload: pack ? { name: GIT_DELTA_PACK_NAME, file: packFile, bytes: pack.bytes } : undefined,
          limit: input.maxBytes,
        })
        const knownBytes = digest === prior.refsDigest ? prior.fullBytes : undefined
        if (!(await smallerThanBundle(verified, bytes, new Set(mappings.map((pair) => pair[1])).size, knownBytes)))
          continue
        const count = (prefix: string) => refs.filter((ref) => ref.name.startsWith(prefix)).length
        const gaps = Array.isArray(prior.metadata.gaps)
          ? prior.metadata.gaps.filter((gap): gap is string => typeof gap === "string")
          : []
        const omittedRefs = record.refs.length - refs.length
        const metadata = {
          ...(reuseRefs ? prior.metadata : {}),
          frozenAt: record.frozenAt,
          historyCutoff: cutoff,
          refsDigest: digest,
          head,
          refs: refs.length,
          branches: count("refs/heads/"),
          tags: count("refs/tags/"),
          remotes: count("refs/remotes/"),
          omittedRefs,
          ...(!reuseRefs ? { excludedPathsInNewObjects: addedExcluded } : {}),
          gaps: [
            ...new Set([
              ...gaps,
              ...(addedExcluded
                ? ["history: excluded paths were removed; affected commits and tags have new object IDs"]
                : []),
              ...(omittedRefs ? ["history: refs to standalone blobs without a file path were omitted"] : []),
              ...(submodules ? ["submodules: the commits submodules point at are not in the bundle"] : []),
              ...(attributes
                ? ["attributes: LFS objects and other filtered content are stored as committed, not as checked out"]
                : []),
            ]),
          ],
          objectFormat: record.objectFormat,
          exportMs: Math.round(performance.now() - started),
        }
        const { sha256 } = await fileDigest(input.output)
        await saveHistoryProjection(input.source, verified, {
          raw: { digest: record.refsDigest, cutoff },
          commits: mappings,
          refs,
          head,
          refsDigest: digest,
          format: record.objectFormat,
          metadata,
          ...(knownBytes !== undefined ? { fullBytes: knownBytes } : {}),
        }).catch(() => undefined)
        return { bytes, sha256, dependencies: [candidate.id], metadata }
      } catch {
        // The next offer may have an intact checkpoint (for example, after local cache eviction).
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  await rm(input.output, { force: true })
  return undefined
}
