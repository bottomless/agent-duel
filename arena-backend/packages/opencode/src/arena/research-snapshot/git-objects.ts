import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import path from "node:path"
import { deflateSync } from "node:zlib"

/**
 * Raw object access for research snapshots. Everything here reads objects as Git stores them:
 * no attributes, filters, textconv or replace refs apply, and a partial clone's missing object
 * is an error rather than a fetch, so the collector never contacts a remote.
 *
 * It also holds the privacy projection: a tree with the entries an export leaves out removed,
 * written as new tree objects into a temporary repository of the collector's own. The user's
 * repository is only ever read.
 */

/** Where the collector finds a repository's objects without touching its working tree or index. */
export interface SnapshotRepository {
  /** The common Git directory, when known. Commands then run without a working tree. */
  readonly gitDir?: string
  /** The checkout root, used when the Git directory is unknown. */
  readonly root: string
}

const strippedEnvironment = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "OPENROUTER_API_KEY",
  "PASEO_ARENA_SESSION_TOKEN",
  "PASEO_OPENCODE_CONTROL_TOKEN",
]

/** The environment for reading the user's repository. */
export function repositoryEnvironment(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  for (const key of strippedEnvironment) delete env[key]
  return {
    ...env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
    ...extra,
  }
}

/** The environment for a repository of the collector's own: no system or user configuration applies. */
export function isolatedEnvironment(extra: Record<string, string> = {}) {
  // Git for Windows rejects the device path (\\.\nul) returned by os.devNull.
  const globalConfig = process.platform === "win32" ? "NUL" : devNull
  return repositoryEnvironment({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_ATTR_NOSYSTEM: "1", ...extra })
}

export function repositoryArgs(repository: SnapshotRepository) {
  return repository.gitDir ? [`--git-dir=${repository.gitDir}`] : ["-C", repository.root]
}

export class GitCommandError extends Error {
  constructor(
    readonly operation: string,
    message: string,
  ) {
    super(message)
    this.name = "SnapshotGitCommandError"
  }
}

/** Runs one Git command and returns its raw stdout bytes. */
export async function gitBytes(
  repository: SnapshotRepository,
  operation: string,
  args: readonly string[],
  options: { readonly env?: Record<string, string>; readonly cwd?: string; readonly stdin?: Uint8Array } = {},
) {
  const child = Bun.spawn(["git", ...repositoryArgs(repository), ...args], {
    cwd: options.cwd,
    env: options.env ?? repositoryEnvironment(),
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new GitCommandError(operation, stderr.trim() || `git ${args[0]} exited with ${code}`)
  return Buffer.from(stdout)
}

export async function gitText(
  repository: SnapshotRepository,
  operation: string,
  args: readonly string[],
  options?: Parameters<typeof gitBytes>[3],
) {
  return (await gitBytes(repository, operation, args, options)).toString("utf8").trim()
}

export type ObjectFormat = "sha1" | "sha256"

export function objectFormatOf(oid: string): ObjectFormat {
  if (/^[0-9a-f]{40}$/.test(oid)) return "sha1"
  if (/^[0-9a-f]{64}$/.test(oid)) return "sha256"
  throw new Error(`Not a Git object ID: ${oid}`)
}

export function objectHash(format: ObjectFormat, type: string, size: number) {
  return createHash(format).update(`${type} ${size}\0`)
}

/** One raw entry of a tree object, kept byte for byte. */
export interface RawTreeEntry {
  /** The mode exactly as the tree object spells it, such as `100644` or `40000`. */
  readonly mode: string
  readonly name: Buffer
  readonly oid: string
}

export type EntryKind = "tree" | "file" | "symlink" | "gitlink"

export function entryKind(mode: string): EntryKind {
  const value = Number.parseInt(mode, 8)
  const type = value & 0o170000
  if (type === 0o040000) return "tree"
  if (type === 0o120000) return "symlink"
  if (type === 0o160000) return "gitlink"
  return "file"
}

export function parseTree(body: Buffer, format: ObjectFormat): RawTreeEntry[] {
  const oidBytes = format === "sha1" ? 20 : 32
  const entries: RawTreeEntry[] = []
  let offset = 0
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset)
    const nul = body.indexOf(0x00, space + 1)
    if (space < 0 || nul < 0 || nul + 1 + oidBytes > body.length) throw new Error("Malformed tree object")
    entries.push({
      mode: body.subarray(offset, space).toString("latin1"),
      name: Buffer.from(body.subarray(space + 1, nul)),
      oid: body.subarray(nul + 1, nul + 1 + oidBytes).toString("hex"),
    })
    offset = nul + 1 + oidBytes
  }
  return entries
}

export class ObjectMismatchError extends Error {
  constructor(oid: string) {
    super(`Git object ${oid} does not match its ID`)
  }
}

export class MissingObjectError extends Error {
  constructor(readonly oid: string) {
    super(`Git object ${oid} is missing`)
    this.name = "SnapshotMissingObjectError"
  }
}

/**
 * One `git cat-file --batch-command` process. Requests are answered in order, one at a time, so
 * a blob streams through without being held in memory.
 */
export class ObjectReader {
  private readonly child: Bun.Subprocess<"pipe", "pipe", "ignore">
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private bufferedChunks: Buffer[] = []
  private buffered = 0
  private done = false

  constructor(repository: SnapshotRepository, env: Record<string, string> = repositoryEnvironment()) {
    this.child = Bun.spawn(["git", ...repositoryArgs(repository), "cat-file", "--batch-command"], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      // The reader consumes only the batch protocol. A full unread diagnostics pipe can stall it.
      stderr: "ignore",
    })
    this.reader = this.child.stdout.getReader()
  }

  private async more() {
    if (this.done) throw new Error("git cat-file ended early")
    const next = await this.reader.read()
    if (next.done) {
      this.done = true
      throw new Error("git cat-file ended early")
    }
    this.bufferedChunks.push(Buffer.from(next.value))
    this.buffered += next.value.byteLength
  }

  private take(count: number) {
    const parts: Buffer[] = []
    let remaining = count
    while (remaining > 0) {
      const head = this.bufferedChunks[0]!
      if (head.length <= remaining) {
        parts.push(head)
        this.bufferedChunks.shift()
        remaining -= head.length
      } else {
        parts.push(head.subarray(0, remaining))
        this.bufferedChunks[0] = head.subarray(remaining)
        remaining = 0
      }
    }
    this.buffered -= count
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  }

  private async line() {
    for (;;) {
      let seen = 0
      for (const chunk of this.bufferedChunks) {
        const index = chunk.indexOf(0x0a)
        if (index >= 0) {
          const text = this.take(seen + index + 1).toString("latin1")
          return text.slice(0, -1)
        }
        seen += chunk.length
      }
      await this.more()
    }
  }

  private async request(command: "info" | "contents", oid: string) {
    this.child.stdin.write(`${command} ${oid}\n`)
    await this.child.stdin.flush()
    const header = await this.line()
    if (header.endsWith(" missing")) throw new MissingObjectError(oid)
    const [answered, type, size] = header.split(" ")
    if (answered !== oid || !type || size === undefined) throw new Error(`Unexpected cat-file answer: ${header}`)
    return { type, size: Number(size) }
  }

  async info(oid: string) {
    return this.request("info", oid)
  }

  /**
   * Yields an object's bytes as they arrive and verifies them against the object ID once the last
   * byte is read. The caller must consume the iterator to the end before the next request.
   */
  async *chunks(oid: string, expectedType: string): AsyncGenerator<Buffer> {
    const { type, size } = await this.request("contents", oid)
    if (type !== expectedType) throw new Error(`Git object ${oid} is a ${type}, not a ${expectedType}`)
    const hash = objectHash(objectFormatOf(oid), type, size)
    let remaining = size
    while (remaining > 0) {
      if (this.buffered === 0) await this.more()
      const chunk = this.take(Math.min(remaining, this.buffered))
      remaining -= chunk.length
      hash.update(chunk)
      yield chunk
    }
    while (this.buffered < 1) await this.more()
    this.take(1)
    if (hash.digest("hex") !== oid) throw new ObjectMismatchError(oid)
  }

  /** Streams an object's bytes to `sink` and verifies them against the object ID. */
  async contents(oid: string, expectedType: string, sink: (chunk: Buffer) => void | Promise<void>) {
    let size = 0
    for await (const chunk of this.chunks(oid, expectedType)) {
      size += chunk.length
      await sink(chunk)
    }
    return size
  }

  async read(oid: string, expectedType: string) {
    const parts: Buffer[] = []
    await this.contents(oid, expectedType, (chunk) => {
      parts.push(chunk)
    })
    return Buffer.concat(parts)
  }

  async close() {
    try {
      this.child.stdin.end()
    } catch {}
    this.child.kill()
    await this.child.exited.catch(() => undefined)
  }
}

/** An empty bare repository of the collector's own, with the environment its commands run in. */
export interface IsolatedRepository {
  readonly repository: { readonly gitDir: string; readonly root: string }
  readonly env: Record<string, string>
}

/**
 * Creates an empty bare repository with no template, hooks or configuration of the user's.
 * `alternates` are object directories it borrows objects from without copying or changing them.
 */
export async function createIsolatedRepository(input: {
  readonly directory: string
  readonly objectFormat: ObjectFormat
  readonly alternates?: readonly string[]
}): Promise<IsolatedRepository> {
  const env = isolatedEnvironment()
  await gitBytes(
    { root: path.dirname(input.directory) },
    "init_repository",
    ["init", "--quiet", "--bare", "--template=", `--object-format=${input.objectFormat}`, input.directory],
    { env },
  )
  if (input.alternates?.length) {
    const info = path.join(input.directory, "objects", "info")
    await mkdir(info, { recursive: true })
    await writeFile(path.join(info, "alternates"), input.alternates.map((directory) => `${directory}\n`).join(""))
  }
  return { repository: { gitDir: input.directory, root: input.directory }, env }
}

/** The directory a repository's objects live in, shared by all of its worktrees. */
export function objectsDirectory(repository: SnapshotRepository) {
  return gitText(repository, "find_objects_directory", ["rev-parse", "--path-format=absolute", "--git-path", "objects"])
}

/**
 * Stores one object as a loose object of `gitDir` and returns its ID. The bytes are kept exactly
 * as given, so an object rebuilt from another keeps every byte this code did not change. Only ever
 * called on a repository `createIsolatedRepository` made.
 */
export async function writeLooseObject(gitDir: string, format: ObjectFormat, type: "tree" | "commit" | "tag", body: Buffer) {
  const header = Buffer.from(`${type} ${body.length}\0`, "latin1")
  const oid = createHash(format).update(header).update(body).digest("hex")
  const directory = path.join(gitDir, "objects", oid.slice(0, 2))
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, oid.slice(2)), deflateSync(Buffer.concat([header, body])), { flag: "wx", mode: 0o444 }).catch(
    (error: NodeJS.ErrnoException) => {
      // The same object written before holds the same bytes.
      if (error.code !== "EEXIST") throw error
    },
  )
  return oid
}

const SLASH = Buffer.from("/")
const NUL = Buffer.from([0])

export function treeEntryBytes(entry: RawTreeEntry) {
  return Buffer.concat([Buffer.from(`${entry.mode} `, "latin1"), entry.name, NUL, Buffer.from(entry.oid, "hex")])
}

/**
 * Decides whether one tree entry is left out. `file` is the entry's path from the root of the tree,
 * as raw bytes. A directory that is left out is never opened. It may throw to refuse the whole tree.
 */
export type DropEntry = (file: Buffer, entry: RawTreeEntry) => boolean

export interface ProjectedTree {
  /** The retained tree: the tree itself when nothing under it was left out. */
  readonly oid: string
  /** Entries left out under this tree. A directory left out counts once, whatever it holds. */
  readonly removed: number
  readonly empty: boolean
}

/**
 * Rebuilds trees without the entries `drop` names. A tree with nothing left out keeps its ID, and
 * every other byte of a rebuilt tree is the original's: entry order, modes as spelled, names. A
 * directory that loses its last entry is removed with it, because Git's index holds no empty
 * directory and a patch could never produce one. A directory that was already empty stays.
 *
 * Results are remembered per tree and path, so projecting every commit of a history reads each
 * distinct directory once.
 */
export class TreeProjector {
  private readonly known = new Map<string, ProjectedTree>()
  /** Entries left out so far, counted once per distinct tree and path. */
  dropped = 0

  constructor(
    private readonly options: {
      /** Reads the original trees. Nothing is read from it while another request is open. */
      readonly reader: ObjectReader
      readonly format: ObjectFormat
      readonly drop: DropEntry
      /** Stores a rebuilt tree object and returns its ID. */
      readonly write: (body: Buffer) => Promise<string>
    },
  ) {}

  async project(tree: string, prefix: Buffer = Buffer.alloc(0)): Promise<ProjectedTree> {
    // The same tree object under another path can hold other denied paths.
    const key = `${tree}:${prefix.toString("latin1")}`
    const known = this.known.get(key)
    if (known) return known
    const body = await this.options.reader.read(tree, "tree")
    const kept: Buffer[] = []
    let removed = 0
    let changed = false
    for (const entry of parseTree(body, this.options.format)) {
      const file = prefix.length === 0 ? entry.name : Buffer.concat([prefix, SLASH, entry.name])
      if (this.options.drop(file, entry)) {
        removed++
        this.dropped++
        changed = true
        continue
      }
      if (entryKind(entry.mode) === "tree") {
        const child = await this.project(entry.oid, file)
        if (child.oid !== entry.oid) {
          removed += child.removed
          changed = true
          if (!child.empty) kept.push(treeEntryBytes({ ...entry, oid: child.oid }))
          continue
        }
      }
      kept.push(treeEntryBytes(entry))
    }
    const result: ProjectedTree = changed
      ? { oid: await this.options.write(Buffer.concat(kept)), removed, empty: kept.length === 0 }
      : { oid: tree, removed: 0, empty: body.length === 0 }
    this.known.set(key, result)
    return result
  }
}

export interface TreeProjection {
  /** One per requested tree, in order. */
  readonly trees: readonly ProjectedTree[]
  /** Where the retained trees are read: the source repository when nothing was left out. */
  readonly repository: SnapshotRepository
  /** The environment for commands on `repository`; undefined for the source repository's own. */
  readonly env: Record<string, string> | undefined
  /** The object directory that holds the rebuilt trees, when any was written. */
  readonly objects: string | undefined
  /** Removes the temporary repository. */
  dispose(): Promise<void>
}

/**
 * Projects `trees` of `repository`. Rebuilt trees go to a temporary repository that borrows the
 * source's objects, made only when a tree changes. Nothing is written to the source.
 */
export async function projectTrees(input: {
  readonly repository: SnapshotRepository
  readonly trees: readonly string[]
  readonly drop: DropEntry
}): Promise<TreeProjection> {
  const first = input.trees[0]
  if (first === undefined) throw new Error("No tree to project")
  const format = objectFormatOf(first)
  const state: { directory?: string; workspace?: IsolatedRepository } = {}
  const dispose = async () => {
    if (state.directory) await rm(state.directory, { recursive: true, force: true }).catch(() => undefined)
  }
  const reader = new ObjectReader(input.repository)
  try {
    const projector = new TreeProjector({
      reader,
      format,
      drop: input.drop,
      write: async (body) => {
        if (!state.workspace) {
          state.directory = await mkdtemp(path.join(tmpdir(), "agent-duel-snapshot-project-"))
          state.workspace = await createIsolatedRepository({
            directory: path.join(state.directory, "projected.git"),
            objectFormat: format,
            alternates: [await objectsDirectory(input.repository)],
          })
        }
        return writeLooseObject(state.workspace.repository.gitDir, format, "tree", body)
      },
    })
    const trees: ProjectedTree[] = []
    for (const tree of input.trees) trees.push(await projector.project(tree))
    return {
      trees,
      repository: state.workspace?.repository ?? input.repository,
      env: state.workspace?.env,
      objects: state.workspace ? path.join(state.workspace.repository.gitDir, "objects") : undefined,
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  } finally {
    await reader.close()
  }
}

export * as SnapshotGitObjects from "./git-objects"
