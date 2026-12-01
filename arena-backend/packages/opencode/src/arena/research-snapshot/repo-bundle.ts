import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { devNull } from "node:os"
import path from "node:path"
import { PRIVATE_REF_PREFIXES } from "@/worktree/layout"
import { SnapshotSkip } from "./archive"
import {
  GitCommandError,
  gitBytes,
  gitText,
  repositoryArgs,
  repositoryEnvironment,
  type SnapshotRepository,
} from "./git-objects"
import { deniedPathMatcher, unsafeName, type EffectiveLimits } from "./policy"

/**
 * The project's history as a contestant's host repository starts with it (`repo`, one per turn):
 * a Git bundle of every branch, tag and remote-tracking ref and of HEAD, attached or detached.
 *
 * The refs are read once, when the turn is admitted, and the bundle is written then from exactly
 * those ref values. A retry sends the same file, so a ref that moves later never reaches it. The
 * bundle holds objects reachable from the frozen refs and nothing else: no config, hooks, index,
 * reflog, stash, Arena's own refs, or unreachable objects.
 *
 * Before it is sent, the bundle is fetched into an empty repository with Git's object checks on
 * and every path its history ever held is tested against the denied paths. One denied or unsafe
 * path anywhere in the history, a deleted file's included, keeps the whole bundle back. A shallow
 * clone is not bundled at all.
 */
export const REPO_FORMAT_VERSION = 1
export const REPO_RECORD_NAME = "repo.json"
export const REPO_BUNDLE_NAME = "repo.bundle"

/** A repository whose packs are larger than a battle's whole budget is not bundled. */
const MAX_REPOSITORY_BYTES = 5_000_000_000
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
    readonly head: RepoRecord["head"]
    readonly refs: number
    readonly branches: number
    readonly tags: number
    readonly remotes: number
    readonly objects: number
    /** What a restore of this bundle does not bring back. */
    readonly gaps: readonly string[]
  }
  readonly exportMs: number
}

function isolatedEnvironment() {
  return repositoryEnvironment({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: "1" })
}

export function refsDigest(refs: readonly FrozenRef[], head: string | null) {
  const all = [...refs, ...(head ? [{ name: "HEAD", oid: head }] : [])].sort((left, right) =>
    Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)),
  )
  return createHash("sha256").update(all.map((ref) => `${ref.oid} ${ref.name}\n`).join("")).digest("hex")
}

function parseRefs(text: string): FrozenRef[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ oid: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }))
}

async function fileDigest(file: string) {
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer)
    bytes += (chunk as Buffer).length
  }
  return { bytes, sha256: hash.digest("hex") }
}

async function emptyRepository(directory: string, objectFormat: string) {
  const env = isolatedEnvironment()
  await gitBytes({ root: path.dirname(directory) }, "init_repository", [
    "init", "--quiet", "--bare", "--template=", `--object-format=${objectFormat}`, directory,
  ], { env })
  return { repository: { gitDir: directory, root: directory } satisfies SnapshotRepository, env }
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
  readonly frozen?: FrozenRefs
  readonly destination: string
  readonly head?: string | undefined
  readonly now: string
  readonly alternates?: readonly string[]
}): Promise<RepoRecord> {
  const checkout = { root: input.repository.root }
  const { objectFormat, head, refs, shallow } =
    input.frozen ?? (await readFrozenRefs({ refsFrom: checkout, checkout, head: input.head }))
  if (shallow) throw new SnapshotSkip("repo_shallow", "a shallow clone's history is not bundled")
  if (!refs.length && !head.oid) throw new SnapshotSkip("repo_not_frozen", "the repository has no commit")
  const common =
    input.repository.gitDir ??
    (await gitText(checkout, "read_common_dir", ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
  const sizes = await gitText(checkout, "read_sizes", ["count-objects", "-v"])
  const kib = (name: string) => Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(sizes)?.[1] ?? 0)
  if ((kib("size") + kib("size-pack")) * 1024 > MAX_REPOSITORY_BYTES) {
    throw new SnapshotSkip("archive_too_large", "the repository is larger than a battle's budget")
  }

  await mkdir(input.destination, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(path.join(input.destination, "stage-"))
  try {
    // An empty repository that borrows the objects and holds only the frozen ref values. The
    // bundle is cut from it, so the user's config, hooks and later ref updates never apply.
    const { repository, env } = await emptyRepository(path.join(stage, "frozen.git"), objectFormat)
    await writeFile(
      path.join(repository.gitDir, "objects", "info", "alternates"),
      [path.join(common, "objects"), ...(input.alternates ?? [])].map((directory) => `${directory}\n`).join(""),
    )
    const updates = refs.map((ref) => `create ${ref.name} ${ref.oid}\n`).join("")
    await gitBytes(repository, "freeze_refs", ["update-ref", "--stdin"], { env, stdin: Buffer.from(updates) })
    if (head.ref) await gitBytes(repository, "freeze_head", ["symbolic-ref", "HEAD", head.ref], { env })
    else if (head.oid) await gitBytes(repository, "freeze_head", ["update-ref", "--no-deref", "HEAD", head.oid], { env })
    const partial = path.join(stage, REPO_BUNDLE_NAME)
    await gitBytes(repository, "bundle_create", ["bundle", "create", "--quiet", partial, "--all"], { env })
    const digest = await fileDigest(partial)
    const record: RepoRecord = {
      format: "agent-duel-frozen-repo",
      formatVersion: 1,
      frozenAt: input.now,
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
    for await (const chunk of child.stdout) {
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

/**
 * Proves the frozen bundle before it is sent: it is the file the freeze wrote, an empty repository
 * can fetch it with Git's object checks on, it holds exactly the frozen refs, and no path in its
 * history is denied or unsafe. Throws `SnapshotSkip` otherwise. `scratch` is an empty directory
 * this may fill and the caller removes.
 */
export async function verifyRepoBundle(input: {
  /** The directory `repoSource` names. */
  readonly source: string
  readonly limits: EffectiveLimits
  readonly scratch: string
}): Promise<StagedRepo> {
  const started = performance.now()
  const record = await readRepoRecord(input.source)
  if (!record) throw new SnapshotSkip("repo_not_frozen", "the turn's history was not frozen")
  const bundle = path.join(input.source, REPO_BUNDLE_NAME)
  const size = await stat(bundle).then((info) => info.size, () => -1)
  if (size !== record.bundleBytes) throw new SnapshotSkip("repo_not_frozen", "the frozen bundle is gone")
  if (size > (input.limits.maxRepoBytes ?? input.limits.maxArchiveBytes)) {
    throw new SnapshotSkip("archive_too_large", `the history bundle is ${size} bytes`)
  }
  if ((await fileDigest(bundle)).sha256 !== record.bundleSha256) throw new SnapshotSkip("repo_changed", "the frozen bundle changed on disk")

  const { repository, env } = await emptyRepository(path.join(input.scratch, "check.git"), record.objectFormat)
  const listed = parseRefs(await gitText(repository, "bundle_heads", ["bundle", "list-heads", bundle], { env }))
  const listedHead = listed.find((ref) => ref.name === "HEAD")?.oid ?? null
  const listedRefs = listed.filter((ref) => ref.name !== "HEAD")
  if (refsDigest(listedRefs, listedHead) !== record.refsDigest) {
    throw new SnapshotSkip("repo_changed", "the bundle does not hold the frozen refs")
  }
  // Git's own checks refuse the trees no checkout may hold: `.git` in any spelling, `..`, a
  // `.gitmodules` that runs commands. Its message can name local paths, so it is not passed on.
  await gitBytes(repository, "bundle_fetch", [
    "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", bundle, "+refs/*:refs/*",
    ...(listedHead ? ["+HEAD:refs/agent-duel-frozen/HEAD"] : []),
  ], { env }).catch(() => {
    throw new SnapshotSkip("unsafe_path", "the history bundle failed Git's object checks")
  })
  const denied = deniedPathMatcher(input.limits.deniedPaths)
  let objects = 0
  let submodules = false
  let attributes = false
  const screen = (raw: Buffer) => {
    const file = raw.toString("utf8")
    if (raw.toString("latin1").split("/").some((part) => unsafeName(Buffer.from(part, "latin1")))) {
      throw new SnapshotSkip("unsafe_path", "the history holds an unsafe path")
    }
    // A path deleted long ago is still in the history, so it is refused like a current one.
    if (denied(file)) throw new SnapshotSkip("denied_path", file)
    if (file === ".gitmodules") submodules = true
    if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes = true
  }
  // Every object, under the one name Git lists it by. This also reaches a tree or blob that only a
  // tag points at. `--missing=error` fails the screen on an incomplete bundle.
  const commits: Buffer[] = []
  for await (const line of gitLines(repository, "list_objects", ["rev-list", "--objects", "--all", "--missing=error"], env)) {
    objects++
    const space = line.indexOf(0x20)
    if (space < 0) commits.push(Buffer.from(line))
    else if (space < line.length - 1) screen(line.subarray(space + 1))
  }
  // An object has one name in that listing however many paths it ever had: a secret copied to a
  // second path, or renamed, shows only once. So every commit is compared with each of its parents
  // (a root with nothing), which names every path at the commit that first held it there, as raw
  // bytes. Any failure here fails the stage: a bundle is never sent partly screened.
  // A ref can also point, directly or through tags, at a tree or a blob that no commit holds. The
  // object listing gave such a tree's entries one name per object, so each distinct tree is walked
  // once and every entry screened, an entry that shares its blob with another name included. A blob
  // or any other target has no file path its bytes could be screened under, so the bundle is held back.
  const peeled = await gitText(repository, "peel_refs", ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    env,
    stdin: Buffer.from(listedRefs.map((ref) => `${ref.name}^{}\n`).join("")),
  })
  const targets = peeled.split("\n").filter(Boolean)
  if (targets.length !== listedRefs.length) throw new Error("A ref of the bundle could not be resolved")
  const trees = new Set<string>()
  for (const target of targets) {
    const [oid, type] = target.split(" ")
    if (type === "missing") throw new Error("A ref of the bundle could not be resolved")
    if (type === "tree") trees.add(oid!)
    else if (type !== "commit") throw new SnapshotSkip("repo_unsupported_ref", "a ref points at an object that is not a commit or a tree")
  }
  for (const tree of trees) {
    for await (const name of gitLines(repository, "list_tree", ["ls-tree", "-r", "-t", "-z", "--name-only", "--full-tree", tree], env, 0)) {
      if (name.length) screen(name)
    }
  }
  const everyPath = ["diff-tree", "--stdin", "--root", "-m", "-r", "-t", "--no-renames", "--name-only", "--no-commit-id", "-z"]
  const list = Buffer.from(commits.map((commit) => `${commit.toString("latin1")}\n`).join(""), "latin1")
  if (commits.length) {
    for await (const name of gitLines(repository, "list_paths", everyPath, env, 0, list)) if (name.length) screen(name)
  }
  const count = (prefix: string) => record.refs.filter((ref) => ref.name.startsWith(prefix)).length
  return {
    path: bundle,
    bytes: size,
    sha256: record.bundleSha256,
    diagnostics: {
      frozenAt: record.frozenAt,
      refsDigest: record.refsDigest,
      head: record.head,
      refs: record.refs.length,
      branches: count("refs/heads/"),
      tags: count("refs/tags/"),
      remotes: count("refs/remotes/"),
      objects,
      gaps: [
        ...(submodules ? ["submodules: the commits submodules point at are not in the bundle"] : []),
        ...(attributes ? ["attributes: LFS objects and other filtered content are stored as committed, not as checked out"] : []),
        "host_repository: config, hooks, index, reflogs, stash and unreachable objects are not in the bundle",
      ],
    },
    exportMs: Math.round(performance.now() - started),
  }
}

export * as SnapshotRepoBundle from "./repo-bundle"
