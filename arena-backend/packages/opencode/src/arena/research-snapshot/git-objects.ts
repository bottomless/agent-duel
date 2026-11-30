import { createHash } from "node:crypto"

/**
 * Raw object access for research snapshots. Everything here reads objects as Git stores them:
 * no attributes, filters, textconv or replace refs apply, and a partial clone's missing object
 * is an error rather than a fetch, so the collector never contacts a remote.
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
  private readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private bufferedChunks: Buffer[] = []
  private buffered = 0
  private done = false

  constructor(repository: SnapshotRepository) {
    this.child = Bun.spawn(["git", ...repositoryArgs(repository), "cat-file", "--batch-command"], {
      env: repositoryEnvironment(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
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
    if (hash.digest("hex") !== oid) throw new Error(`Git object ${oid} does not match its ID`)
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

export * as SnapshotGitObjects from "./git-objects"
