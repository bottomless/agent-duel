import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import path from "node:path"
import { PRIVATE_REF_PREFIXES } from "@/worktree/layout"
import { saveHistoryProjection } from "./history-checkpoint"
import { pinObjectFiles } from "./pinned-repo"
import { Meter, SnapshotSkip, syncFile } from "./archive"
import {
  GitCommandError,
  isolatedEnvironment,
  createIsolatedRepository,
  ObjectReader,
  TreeProjector,
  writeLooseObject,
  type IsolatedRepository,
  gitBytes,
  gitText,
  repositoryArgs,

  type SnapshotRepository,
} from "./git-objects"
import { deniedPathMatcher, unsafeName, type EffectiveLimits } from "./policy"

/**
 * The project's history as a contestant's host repository starts with it (`repo`, one per turn):
 * a Git bundle of every branch, tag and remote-tracking ref and of HEAD, attached or detached.
 *
 * The refs are read once, when the turn is admitted, and the bundle is written then from exactly
 * those ref values. A local clone of the object store (or a standalone bundle) pins them, so refs
 * that move later cannot change the snapshot. The
 * bundle holds objects reachable from the frozen refs and nothing else: no config, hooks, index,
 * reflog, stash, Arena's own refs, or unreachable objects.
 *
 * The frozen bundle is local input. Only the separately packed and verified retained history
 * can be uploaded. Each commit and ref is projected under the same path policy as a base tree.
 */
export const REPO_FORMAT_VERSION = 1
export const REPO_RECORD_NAME = "repo.json"
export const REPO_BUNDLE_NAME = "repo.bundle"

const REF_NAMESPACES = ["refs/heads/", "refs/tags/", "refs/remotes/"]

export interface FrozenRef {
  readonly name: string
  readonly oid: string
}

/** Written beside the bundle when a turn's refs were frozen. */
export interface RepoRecord {
  readonly format: "agent-duel-frozen-repo"
  readonly formatVersion: 1
  readonly frozenAt: string
  readonly objectFormat: "sha1" | "sha256"
  /** `ref` is the branch HEAD named, null when it was detached. `oid` is null on an unborn branch. */
  readonly head: { readonly oid: string | null; readonly ref: string | null }
  readonly refs: readonly FrozenRef[]
  /** SHA-256 over `<oid> <name>\n` for every ref and `HEAD`, in byte order of the names. */
  readonly refsDigest: string
  readonly sourceShallow?: readonly string[]
  readonly pinned?: true
  readonly bundleBytes: number
  readonly bundleSha256: string
}

export interface StagedRepo {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly diagnostics: {
    readonly frozenAt: string
    readonly refsDigest: string
    readonly historyCutoff: string
    readonly boundaryDigest: string
    readonly shallowCount: number
    readonly head: RepoRecord["head"]
    readonly refs: number
    readonly excludedPaths: number
    readonly omittedRefs: number
    readonly branches: number
    readonly tags: number
    readonly remotes: number
    readonly objects: number
    /** What a restore of this bundle does not bring back. */
    readonly gaps: readonly string[]
  }
  readonly exportMs: number
}

export function refsDigest(refs: readonly FrozenRef[], head: string | null) {
  const all = [...refs, ...(head ? [{ name: "HEAD", oid: head }] : [])].sort((left, right) =>
    Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)),
  )
  return createHash("sha256").update(all.map((ref) => `${ref.oid} ${ref.name}\n`).join("")).digest("hex")
}

export async function historyCutoff(source: IsolatedRepository, frozenAt: string) {
  const newest = await gitText(source.repository, "newest_frozen_commit", [
    "log", "--all", "--no-walk=sorted", "-1", "--format=%ct",
  ], { env: source.env })
  // With only tree or blob refs there is no commit clock. Keep dating tree tags from capture.
  const frozen = Date.parse(frozenAt)
  const date = new Date(newest ? Math.min(frozen, Number(newest) * 1000) : frozen)
  const month = date.getUTCMonth()
  date.setUTCFullYear(date.getUTCFullYear() - 1)
  if (date.getUTCMonth() !== month) date.setUTCDate(0)
  return date.toISOString()
}

function parseRefs(text: string): FrozenRef[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }))
}

export async function fileDigest(file: string) {
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer)
    bytes += (chunk as Buffer).length
  }
  return { bytes, sha256: hash.digest("hex") }
}

/** Install only the named roots. An unborn HEAD must not adopt a branch from the init template. */
export async function installRefs(isolated: IsolatedRepository, refs: readonly FrozenRef[], head: FrozenRefs["head"]) {
  const { repository, env } = isolated
  const updates = refs.map((ref) => `create ${ref.name} ${ref.oid}\n`).join("")
  if (updates) await gitBytes(repository, "install_refs", ["update-ref", "--stdin"], { env, stdin: Buffer.from(updates) })
  if (head.ref || !head.oid) {
    await gitBytes(repository, "install_symbolic_head", ["symbolic-ref", "HEAD", head.ref ?? "refs/agent-duel/unborn"], { env })
  } else {
    await gitBytes(repository, "install_detached_head", ["update-ref", "--no-deref", "HEAD", head.oid], { env })
  }
}

/** The ref values a turn starts with, read in one pass. Everything later is built from this alone. */
export interface FrozenRefs {
  readonly objectFormat: "sha1" | "sha256"
  readonly head: RepoRecord["head"]
  readonly refs: readonly FrozenRef[]
  readonly shallow: boolean
}

/**
 * Reads the frozen ref set: a few small Git commands and no object walk, cheap enough to run while
 * a contestant's tools are gated. `refsFrom` is the contestant's own repository, which holds the
 * refs as it was staged with them. `head` is the commit the turn recorded as the checkout's HEAD at
 * admission; the checkout is asked when it is absent.
 */
export async function readFrozenRefs(input: {
  readonly refsFrom: SnapshotRepository
  readonly checkout: SnapshotRepository
  readonly head?: string | undefined
}): Promise<FrozenRefs> {
  const checkout = { root: input.checkout.root }
  const refs = parseRefs(
    await gitText(input.refsFrom, "list_refs", ["for-each-ref", "--format=%(objectname) %(refname)", ...REF_NAMESPACES]),
  ).filter((ref) => !PRIVATE_REF_PREFIXES.some((prefix) => ref.name.startsWith(prefix)))
  const symbolic = await gitText(checkout, "read_head_ref", ["symbolic-ref", "--quiet", "HEAD"]).catch(() => null)
  const headOid =
    input.head ?? (await gitText(checkout, "read_head", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => null))
  // A branch that does not name the commit the battle started from is not what HEAD was, so HEAD
  // is kept as that commit alone.
  const branch = refs.find((ref) => ref.name === symbolic)
  return {
    objectFormat: (await gitText(checkout, "read_object_format", ["rev-parse", "--show-object-format"])) === "sha256" ? "sha256" : "sha1",
    head: { oid: headOid, ref: branch && branch.oid === headOid ? branch.name : null },
    refs,
    shallow: (await gitText(checkout, "read_shallow", ["rev-parse", "--is-shallow-repository"])) === "true",
  }
}

/**
 * Writes the bundle of `frozen` and its record into `destination`. Throws `SnapshotSkip` for a
 * repository that is not bundled. Without `frozen` the refs are read from the checkout now.
 * `alternates` are further object directories that hold the frozen refs' objects.
 */
export async function freezeRepository(input: {
  readonly repository: SnapshotRepository
  readonly pinObjects?: boolean
  readonly frozen?: FrozenRefs
  readonly destination: string
  readonly head?: string | undefined
  readonly now: string
  readonly alternates?: readonly string[]
}): Promise<RepoRecord> {
  const checkout = { root: input.repository.root }
  const { objectFormat, head, refs, shallow } =
    input.frozen ?? (await readFrozenRefs({ refsFrom: checkout, checkout, head: input.head }))
  const sourceShallow = shallow
    ? (await readFile(await gitText(checkout, "read_shallow_path", ["rev-parse", "--path-format=absolute", "--git-path", "shallow"]), "utf8")).trim().split("\n")
    : []
  if (sourceShallow.some(oid => !(objectFormat === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/).test(oid))) throw new SnapshotSkip("repo_changed", "invalid shallow boundary")
  const installShallow = async (gitDir: string) => {
    if (sourceShallow.length) await writeFile(path.join(gitDir, "shallow"), sourceShallow.join("\n") + "\n")
  }
  if (!refs.length && !head.oid) throw new SnapshotSkip("repo_not_frozen", "the repository has no commit")
  const common =
    input.repository.gitDir ??
    (await gitText(checkout, "read_common_dir", ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
  await mkdir(input.destination, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(path.join(input.destination, "stage-"))
  try {
    // An empty repository that borrows the objects and holds only the frozen ref values. The
    // bundle is cut from it, so the user's config, hooks and later ref updates never apply.
    const isolated = await createIsolatedRepository({
      directory: path.join(stage, "frozen.git"),
      objectFormat,
      alternates: [path.join(common, "objects"), ...(input.alternates ?? [])],
    })
    const { repository, env } = isolated
    await installShallow(repository.gitDir)
    await installRefs(isolated, refs, head)
    if (input.pinObjects) {
      try {
        const pinned = await createIsolatedRepository({ directory: path.join(stage, "pinned.git"), objectFormat })
        const loose = gitLines(
          repository,
          "reachable_loose_objects",
          ["rev-list", "--objects", "--all", "--no-object-names", "--unpacked"],
          env,
        )
        await pinObjectFiles(
          path.join(pinned.repository.gitDir, "objects"),
          [path.join(common, "objects"), ...(input.alternates ?? [])],
          loose,
        )
        await installShallow(pinned.repository.gitDir)
        await installRefs(pinned, refs, head)
        // The source is independent of the checkout. An in-flight repack or missing alternate takes the old path.
        await gitBytes(
          pinned.repository,
          "verify_frozen_reachability",
          ["rev-list", "--all", "--objects", "--quiet", "--missing=error"],
          { env: pinned.env },
        )
        const record: RepoRecord = {
          format: "agent-duel-frozen-repo",
          formatVersion: 1,
          frozenAt: input.now,
      ...(sourceShallow.length ? { sourceShallow } : {}),
          objectFormat,
          head,
          refs,
          refsDigest: refsDigest(refs, head.oid),
          pinned: true,
          bundleBytes: 0,
          bundleSha256: "",
        }
        await rename(pinned.repository.gitDir, path.join(input.destination, "pinned.git"))
        await writeFile(path.join(stage, REPO_RECORD_NAME), JSON.stringify(record), { mode: 0o600 })
        await rename(path.join(stage, REPO_RECORD_NAME), path.join(input.destination, REPO_RECORD_NAME))
        return record
      } catch {
        // File clones are unavailable across volumes and some filesystems. The ordinary freeze also handles racing repacks.
      }
    }
    const partial = path.join(stage, REPO_BUNDLE_NAME)
    await gitBytes(repository, "bundle_create", ["bundle", "create", "--quiet", partial, "--all"], { env })
    const digest = await fileDigest(partial)
    const record: RepoRecord = {
      format: "agent-duel-frozen-repo",
      formatVersion: 1,
      frozenAt: input.now,
      ...(sourceShallow.length ? { sourceShallow } : {}),
      objectFormat,
      head,
      refs,
      refsDigest: refsDigest(refs, head.oid),
      bundleBytes: digest.bytes,
      bundleSha256: digest.sha256,
    }
    await rename(partial, path.join(input.destination, REPO_BUNDLE_NAME))
    await writeFile(path.join(input.destination, REPO_RECORD_NAME), `${JSON.stringify(record)}\n`, { mode: 0o600 })
    return record
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function* readChunks(stream: ReadableStream<Uint8Array>) {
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

/** Streams a Git command's output record by record, split at `separator`. */
async function* gitLines(
  repository: SnapshotRepository,
  operation: string,
  args: readonly string[],
  env: Record<string, string>,
  separator = 10,
  stdin?: Uint8Array,
) {
  const child = Bun.spawn(["git", ...repositoryArgs(repository), ...args], { env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" })
  const stderr = new Response(child.stderr).text()
  let rest: Buffer = Buffer.alloc(0)
  try {
    for await (const chunk of readChunks(child.stdout)) {
      const data = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk)
      let start = 0
      for (let end = data.indexOf(separator, start); end >= 0; end = data.indexOf(separator, start)) {
        yield data.subarray(start, end)
        start = end + 1
      }
      rest = data.subarray(start)
    }
    if (rest.length) yield rest
    if ((await child.exited) !== 0) throw new GitCommandError(operation, (await stderr).trim() || `git ${args[0]} failed`)
  } finally {
    child.kill()
  }
}

export async function readRepoRecord(source: string) {
  try {
    const parsed = JSON.parse(await readFile(path.join(source, REPO_RECORD_NAME), "utf8")) as RepoRecord
    return parsed.format === "agent-duel-frozen-repo" && Array.isArray(parsed.refs) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Revalidate the immutable ref set before either a delta or a standalone export. */
export async function openPinnedHistory(source: string, record: RepoRecord): Promise<IsolatedRepository> {
  const gitDir = path.join(source, "pinned.git")
  const repository = { root: gitDir, gitDir }
  const env = isolatedEnvironment()
  const observed = parseRefs(
    await gitText(repository, "verify_pinned_refs", ["for-each-ref", "--format=%(objectname) %(refname)"], { env }),
  )
  const head = await gitText(repository, "verify_pinned_head", ["rev-parse", "--verify", "--quiet", "HEAD"], {
    env,
  }).catch(() => null)
  if (
    !record.pinned ||
    record.refsDigest !== refsDigest(record.refs, record.head.oid) ||
    refsDigest(observed, head) !== record.refsDigest ||
    (record.head.ref !== null && !record.refs.some((r) => r.name === record.head.ref && r.oid === record.head.oid)) ||
    (head &&
      (await gitText(repository, "verify_pinned_symbolic_head", ["symbolic-ref", "--quiet", "HEAD"], { env }).catch(
        () => null,
      )) !== record.head.ref) ||
    record.refs.some(
      (r) =>
        !REF_NAMESPACES.some((ns) => r.name.startsWith(ns)) || PRIVATE_REF_PREFIXES.some((ns) => r.name.startsWith(ns)),
    )
  ) {
    throw new SnapshotSkip("repo_changed", "the pinned refs do not match the capture")
  }
  return { repository, env }
}

async function fetchBundle(isolated: IsolatedRepository, bundle: string, expected: string) {
  const { repository, env } = isolated
  const advertised = parseRefs(await gitText(repository, "bundle_heads", ["bundle", "list-heads", bundle], { env }))
  const markers = advertised.filter(ref => ref.name.startsWith("refs/agent-duel-shallow/"))
  const listed = advertised.filter(ref => !ref.name.startsWith("refs/agent-duel-shallow/"))
  for (const ref of markers) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref.oid) || ref.name !== "refs/agent-duel-shallow/" + ref.oid) throw new Error("Invalid shallow boundary")
  }
  if (markers.length) await writeFile(path.join(repository.gitDir, "shallow"), markers.map(ref => ref.oid).join("\n") + "\n", { flag: "wx" })
  const head = listed.find((ref) => ref.name === "HEAD")?.oid ?? null
  const refs = listed.filter((ref) => ref.name !== "HEAD")
  if (refsDigest(refs, head) !== expected) throw new SnapshotSkip("repo_changed", "the bundle does not hold its expected refs")
  await gitBytes(repository, "bundle_fetch", [
    // Historical trees can spell the same octal mode with leading zeros. Preserve their object IDs.
    "-c", "fetch.fsckObjects=true", "-c", "fetch.fsck.zeroPaddedFilemode=warn", "fetch", "--quiet", "--no-tags", bundle,
    ...(refs.length ? ["+refs/*:refs/*", "^refs/agent-duel-shallow/*"] : []),
    ...(head ? ["+HEAD:refs/agent-duel-frozen/HEAD"] : []),
  ], { env }).catch(() => {
    throw new SnapshotSkip("repo_invalid_bundle", "Git could not import and verify the history bundle")
  })
}

/** Commit and tag headers are ASCII; latin1 preserves every original byte in names and messages. */
function metadata(raw: Buffer) {
  const split = raw.indexOf("\n\n")
  if (split < 0) throw new Error("Invalid history object headers")
  return { headers: raw.toString("latin1", 0, split).split(/\n(?! )/), message: raw.subarray(split + 2) }
}

function encodeMetadata(headers: readonly string[], message: Buffer) {
  return Buffer.concat([Buffer.from(headers.join("\n") + "\n\n", "latin1"), message])
}

/**
 * Rebuild trees and history in dependency order. An untouched object keeps its ID; a changed
 * parent changes every descendant's ID even when its child's own files were unaffected.
 */
export async function projectHistory(
  source: IsolatedRepository,
  output: IsolatedRepository,
  record: RepoRecord,
  limits: EffectiveLimits,
  cutoff: string,
  prior?: { commits: ReadonlyMap<string, string>; boundaries: string[] },
) {
  const reader = new ObjectReader(source.repository, source.env)
  try {
    const denied = deniedPathMatcher(limits.deniedPaths)
    let submodules = false
    let attributes = false
    const write = (type: "tree" | "commit" | "tag", body: Buffer) =>
      writeLooseObject(output.repository.gitDir, record.objectFormat, type, body)
    const projector = new TreeProjector({
      reader, format: record.objectFormat, write: (body) => write("tree", body),
      drop: (file, entry) => {
        if (unsafeName(entry.name)) throw new SnapshotSkip("unsafe_path", "the history holds an unsafe path")
        const name = file.toString("utf8")
        if (denied(name)) return true
        if (entry.mode === "160000" || name === ".gitmodules") submodules = true
        if (entry.name.equals(Buffer.from(".gitattributes"))) attributes = true
        return false
      },
    })
    const shallow = new Set<string>()
    const commits = new Map<string, string>(prior?.commits)
    for await (const line of gitLines(
      source.repository,
      "ordered_commits",
      ["rev-list", "--since=" + cutoff, "--reverse", "--topo-order", "--all", ...(prior?.boundaries ?? []).map((oid) => "^" + oid)],
      source.env,
    )) {
      const original = line.toString("ascii")
      const { headers, message } = metadata(await reader.read(original, "commit"))
      let changed = false
      const missingParents = headers.filter(h => h.startsWith("parent ") && !commits.has(h.slice(7)))
      const boundary = missingParents.length > 0 && !headers.some(h => h.startsWith("parent ") && commits.has(h.slice(7)))
      for (let i = 0; i < headers.length; i++) {
        const header = headers[i]!
        if (!header.startsWith("tree ") && !header.startsWith("parent ")) continue
        const [key, oid] = header.split(" ")
        const mapped = key === "tree" ? (await projector.project(oid!)).oid : commits.get(oid!)
        if (!mapped) {
          if (key !== "parent") throw new Error("History is missing a tree")
          // A shallow marker cuts every parent. For a merge straddling the cutoff, retain the recent parents.
          if (!boundary) { headers.splice(i--, 1); changed = true }
          continue
        }
        if (oid !== mapped) {
          headers[i] = `${key} ${mapped}`
          changed = true
        }
      }
      // Signatures and embedded merge tags authenticate the *old* object or parent.
      const unsigned = changed && headers.filter((field) => !/^(?:gpgsig(?:-sha256)?|mergetag) /.test(field))
      const retained = unsigned ? await write("commit", encodeMetadata(unsigned, message)) : original
      commits.set(original, retained)
      if (boundary) shallow.add(retained)
    }
    const tags = new Map<string, string | null>()
    async function target(oid: string, datedTree = false): Promise<string | null> {
      const commit = commits.get(oid)
      if (commit) return commit
      const tag = tags.get(oid)
      if (tag !== undefined) return tag
      const { type } = await reader.info(oid)
      if (type === "tree") return datedTree ? (await projector.project(oid)).oid : null
      // A detached blob has no path against which a file exclusion could be checked.
      if (type === "blob" || type === "commit") return null
      if (type !== "tag") throw new Error("Unexpected history ref target")
      const { headers, message } = metadata(await reader.read(oid, "tag"))
      const first = headers[0]
      if (!first?.startsWith("object ")) throw new Error("Invalid annotated tag")
      const oldTarget = first.slice(7)
      const tagTime = headers.find(field => field.startsWith("tagger "))?.match(/ (\d+) [+-]\d{4}$/)?.[1]
      const retained = await target(oldTarget, Number(tagTime) * 1000 >= Date.parse(cutoff))
      let mapped = retained === null ? null : oid
      if (retained !== null && oldTarget !== retained) {
        headers[0] = `object ${retained}`
        // Git appends one of these signature formats after the annotation, at a line boundary.
        const sig = message.toString("latin1").search(/^-----BEGIN (?:PGP SIGNATURE|PGP MESSAGE|SIGNED MESSAGE|SSH SIGNATURE)-----\r?$/m)
        mapped = await write("tag", encodeMetadata(headers, sig < 0 ? message : message.subarray(0, sig)))
      }
      tags.set(oid, mapped)
      return mapped
    }
    const refs: FrozenRef[] = []
    for (const ref of record.refs) {
      const oid = await target(ref.oid)
      if (oid) refs.push({ name: ref.name, oid })
    }
    const head = { ...record.head, oid: record.head.oid ? await target(record.head.oid) : null }
    if (!head.oid) head.ref = null
    if (!head.oid && !refs.length) throw new SnapshotSkip("repo_unsupported_ref", "no ref has history to retain within the one-year window")
    if (shallow.size) {
      await writeFile(path.join(output.repository.gitDir, "shallow"), [...shallow].sort().join("\n") + "\n")
      // Bundle v2/v3 has no shallow header. These reserved refs carry native Git shallow boundaries.
      const boundaries = [...shallow].map(oid => ({ name: "refs/agent-duel-shallow/" + oid, oid }))
      await installRefs(output, boundaries, { ref: null, oid: null })
    }
    await installRefs(output, refs, head)
    return { refs, head, commits, shallow, excludedPaths: projector.dropped, submodules, attributes }
  } finally {
    await reader.close()
  }
}

/** Charge the size of the *retained*, compressed bundle. The local frozen copy can be bigger. */
async function packRetained(output: IsolatedRepository, filename: string, limit: number) {
  const { repository, env } = output
  const child = Bun.spawn([
    "git", ...repositoryArgs(repository), "-c", "pack.threads=1", "-c", "pack.allowPackReuse=false",
    "bundle", "create", "--quiet", "-", "--all",
  ], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const stderr = new Response(child.stderr).text()
  const meter = new Meter(limit)
  try {
    await pipeline(readChunks(child.stdout), meter, createWriteStream(filename, { flags: "wx", mode: 0o600 }))
    if ((await child.exited) !== 0) throw new GitCommandError("pack_retained", (await stderr).trim())
    await syncFile(filename)
    return { bytes: meter.bytes, sha256: meter.hash.digest("hex") }
  } finally {
    child.kill()
    await child.exited
  }
}

/**
 * Checks the frozen source, then writes a new self-contained bundle from the retained ref tips.
 * The raw input may hold excluded or unreachable bytes and is never used as an upload artifact.
 */
export async function verifyRepoBundle(input: {
  readonly source: string
  readonly limits: EffectiveLimits
  readonly scratch: string
  readonly destination?: string
  readonly rememberProjection?: boolean
}): Promise<StagedRepo> {
  const started = performance.now()
  const record = await readRepoRecord(input.source)
  if (!record) throw new SnapshotSkip("repo_not_frozen", "the turn's history was not frozen")
  const pinned = record.pinned ? await openPinnedHistory(input.source, record) : undefined
  const bundle = path.join(input.source, REPO_BUNDLE_NAME)
  if (!pinned) {
    const size = await stat(bundle).then(
      (info) => info.size,
      () => -1,
    )
    if (size !== record.bundleBytes) throw new SnapshotSkip("repo_not_frozen", "the frozen bundle is gone")
    if ((await fileDigest(bundle)).sha256 !== record.bundleSha256)
      throw new SnapshotSkip("repo_changed", "the frozen bundle changed on disk")
  }
  if (
    refsDigest(record.refs, record.head.oid) !== record.refsDigest ||
    (record.head.ref !== null && !record.refs.some((r) => r.name === record.head.ref && r.oid === record.head.oid)) ||
    record.refs.some(
      (r) =>
        !REF_NAMESPACES.some((ns) => r.name.startsWith(ns)) || PRIVATE_REF_PREFIXES.some((ns) => r.name.startsWith(ns)),
    )
  ) {
    throw new SnapshotSkip("repo_changed", "the frozen metadata does not match its recorded refs")
  }
  const frozen =
    pinned ??
    (await createIsolatedRepository({
      directory: path.join(input.scratch, "source.git"),
      objectFormat: record.objectFormat,
    }))
  if (!pinned) {
    if (record.sourceShallow?.length) await writeFile(path.join(frozen.repository.gitDir, "shallow"), record.sourceShallow.join("\n") + "\n")
    await fetchBundle(frozen, bundle, record.refsDigest)
  }
  const retained = await createIsolatedRepository({
    directory: path.join(input.scratch, "retained.git"), objectFormat: record.objectFormat,
    alternates: [path.join(frozen.repository.gitDir, "objects")],
  })
  const cutoff = await historyCutoff(frozen, record.frozenAt)
  const result = await projectHistory(frozen, retained, record, input.limits, cutoff)
  const digest = refsDigest(result.refs, result.head.oid)
  const destination = input.destination ?? path.join(input.source, "retained.bundle")
  const stage = await mkdtemp(path.join(path.dirname(destination), "repo-upload-"))
  try {
    const partial = path.join(stage, "history.bundle")
    const packed = await packRetained(retained, partial, input.limits.maxRepoBytes ?? input.limits.maxArchiveBytes)
    const verified = await createIsolatedRepository({ directory: path.join(input.scratch, "verified.git"), objectFormat: record.objectFormat })
    await fetchBundle(verified, partial, digest)
    const counts = await gitText(verified.repository, "object_counts", ["count-objects", "-v"], { env: verified.env })
    const objects = [...counts.matchAll(/^(?:count|in-pack): (\d+)$/gm)].reduce((n, m) => n + Number(m[1]), 0)
    const count = (prefix: string) => result.refs.filter((ref) => ref.name.startsWith(prefix)).length
    const omittedRefs = record.refs.length - result.refs.length
    await rename(partial, destination)
    const staged = {
      path: destination, ...packed,
      diagnostics: {
        historyCutoff: cutoff, shallowCount: result.shallow.size,
        boundaryDigest: createHash("sha256").update([...result.shallow].sort().join("\n")).digest("hex"),
        frozenAt: record.frozenAt, refsDigest: digest, head: result.head, refs: result.refs.length,
        branches: count("refs/heads/"), tags: count("refs/tags/"), remotes: count("refs/remotes/"),
        excludedPaths: result.excludedPaths, omittedRefs, objects,
        gaps: [
          ...(result.excludedPaths ? ["history: excluded paths were removed; affected commits and tags have new object IDs"] : []),
          ...(omittedRefs ? ["history: refs outside the retention window or without a retained target were omitted"] : []),
          ...(result.submodules ? ["submodules: the commits submodules point at are not in the bundle"] : []),
          ...(result.attributes ? ["attributes: LFS objects and other filtered content are stored as committed, not as checked out"] : []),
          "host_repository: config, hooks, index, reflogs, stash and unreachable objects are not in the bundle",
        ],
      },
      exportMs: Math.round(performance.now() - started),
    }
    if (input.rememberProjection && !result.shallow.size && result.commits.size <= 70_000) {
      await saveHistoryProjection(input.source, verified, {
        raw: { digest: record.refsDigest, cutoff },
        commits: [...result.commits],
        refs: result.refs,
        head: result.head,
        refsDigest: digest,
        format: record.objectFormat,
        metadata: staged.diagnostics,
        fullBytes: packed.bytes,
      }).catch(() => undefined)
    }
    return staged
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export * as SnapshotRepoBundle from "./repo-bundle"
