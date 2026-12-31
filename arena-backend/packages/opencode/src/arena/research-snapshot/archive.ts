import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { open, rename, rm } from "node:fs/promises"
import { Transform, type TransformCallback } from "node:stream"
import { pipeline } from "node:stream/promises"
import * as zlib from "node:zlib"
import {
  entryKind,
  objectFormatOf,
  objectHash,
  ObjectReader,
  parseTree,
  projectTrees,
  type EntryKind,
  type ObjectFormat,
  type SnapshotRepository,
} from "./git-objects"
import { deniedBytesMatcher, deniedPathMatcher, LOCAL_DENIED_PATHS, unsafeName, type EffectiveLimits } from "./policy"

/**
 * Archive format 1: a POSIX pax tar, zstd compressed. The first entry is
 * `agent-duel-snapshot.json`; every tree entry follows under `tree/`, in the order the tree objects
 * list them, depth first. Each entry carries pax records with the raw path and link target bytes
 * (`hdrcharset=BINARY` when they are not UTF-8), `AGENTDUEL.mode` with the mode exactly as the tree
 * object spells it, and `AGENTDUEL.oid`. A gitlink is an empty directory entry with mode `160000`,
 * which is what a checkout without the submodule leaves. Re-serializing every directory's entries
 * in archive order reproduces each tree object, so a reader can check the root tree ID from the
 * archive alone. Attributes such as `export-ignore`, `export-subst` and filters do not apply.
 */
export const ARCHIVE_FORMAT_VERSION = 1
export const ARCHIVE_META_NAME = "agent-duel-snapshot.json"

export type SkipReason =
  | "denied_path"
  | "unsafe_path"
  | "file_too_large"
  | "total_too_large"
  | "too_many_files"
  | "archive_too_large"
  | "patch_too_large"
  | "missing_object"
  | "zstd_unavailable"
  | "base_skipped"
  | "inputs_not_frozen"
  | "environment_not_captured"
  | "services_not_captured"
  | "repo_not_frozen"
  | "repo_shallow"
  | "repo_changed"
  | "repo_invalid_bundle"
  | "repo_unsupported_ref"
  | "battle_budget_exceeded"

export class SnapshotSkip extends Error {
  constructor(
    readonly reason: SkipReason,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`)
    this.name = "SnapshotSkip"
  }
}

interface ListedEntry {
  readonly path: Buffer
  readonly mode: string
  readonly oid: string
  readonly kind: EntryKind
}

/** The most left-out paths a capture names; `omittedByPolicy` counts them all. */
const MAX_OMITTED_PATHS = 50

/** What the tree holds beyond plain files, so a restore can name what it cannot rebuild. */
export interface TreeDiagnostics {
  readonly retainedBaseTree?: string
  readonly omittedByPolicy?: number
  /** The first of those paths. One only the user's or the control plane's own rules name is counted, not named. */
  readonly omittedPaths?: readonly string[]
  readonly files: number
  readonly directories: number
  readonly symlinks: number
  readonly executables: number
  readonly gitlinks: number
  readonly totalBytes: number
  readonly largestFileBytes: number
  readonly lfsPointers: number
  readonly checkoutFilters: boolean
  readonly exportAttributes: boolean
  readonly hasGitmodules: boolean
  readonly caseCollisions: number
  readonly nonUtf8Paths: number
}

export interface StagedArchive {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly objectFormat: ObjectFormat
  readonly diagnostics: TreeDiagnostics
  readonly exportMs: number
}

const LFS_POINTER = Buffer.from("version https://git-lfs.github.com/spec/")
const decoder = new TextDecoder("utf-8", { fatal: true })

export function isUtf8(bytes: Buffer) {
  try {
    decoder.decode(bytes)
    return true
  } catch {
    return false
  }
}

function joinPath(parent: Buffer, name: Buffer) {
  return parent.length === 0 ? name : Buffer.concat([parent, Buffer.from("/"), name])
}

function pathText(file: Buffer) {
  return file.toString("utf8")
}

/** Lists every entry under `tree` from the raw tree objects, depth first in stored order. */
async function listTree(reader: ObjectReader, tree: string) {
  const format = objectFormatOf(tree)
  const entries: ListedEntry[] = []
  const visit = async (oid: string, parent: Buffer) => {
    const body = await reader.read(oid, "tree")
    for (const entry of parseTree(body, format)) {
      if (unsafeName(entry.name)) {
        throw new SnapshotSkip("unsafe_path", pathText(joinPath(parent, entry.name)))
      }
      const listed = { path: joinPath(parent, entry.name), mode: entry.mode, oid: entry.oid, kind: entryKind(entry.mode) }
      entries.push(listed)
      if (listed.kind === "tree") await visit(entry.oid, listed.path)
    }
  }
  await visit(tree, Buffer.alloc(0))
  return entries
}

interface PolicyCheckInput {
  readonly reader: ObjectReader
  readonly entries: readonly ListedEntry[]
  readonly limits: EffectiveLimits
}

async function checkPolicy(input: PolicyCheckInput) {
  const denied = deniedPathMatcher(input.limits.deniedPaths)
  const sizes = new Map<string, number>()
  let files = 0
  let directories = 0
  let symlinks = 0
  let executables = 0
  let gitlinks = 0
  let totalBytes = 0
  let largestFileBytes = 0
  let checkoutFilters = false
  let exportAttributes = false
  let hasGitmodules = false
  let nonUtf8Paths = 0
  const folded = new Map<string, number>()
  for (const entry of input.entries) {
    const file = pathText(entry.path)
    if (!isUtf8(entry.path)) nonUtf8Paths++
    const key = file.normalize("NFC").toLowerCase()
    folded.set(key, (folded.get(key) ?? 0) + 1)
    if (entry.kind === "tree") {
      directories++
      continue
    }
    const rule = denied(file)
    if (rule) throw new SnapshotSkip("denied_path", file)
    if (entry.kind === "gitlink") {
      gitlinks++
      continue
    }
    files++
    if (files > input.limits.maxFiles) throw new SnapshotSkip("too_many_files", `more than ${input.limits.maxFiles}`)
    if (entry.kind === "symlink") symlinks++
    if (entry.kind === "file" && (Number.parseInt(entry.mode, 8) & 0o111) !== 0) executables++
    let size = sizes.get(entry.oid)
    if (size === undefined) {
      size = (await input.reader.info(entry.oid)).size
      sizes.set(entry.oid, size)
    }
    totalBytes += size
    largestFileBytes = Math.max(largestFileBytes, size)
    const base = file.slice(file.lastIndexOf("/") + 1)
    if (base === ".gitmodules") hasGitmodules = true
    if (base === ".gitattributes") {
      let tail = ""
      for await (const data of input.reader.chunks(entry.oid, "blob")) {
        const text = tail + data.toString("latin1")
        if (/(^|\s)filter=/m.test(text)) checkoutFilters = true
        if (/(^|\s)export-(ignore|subst)\b/m.test(text)) exportAttributes = true
        tail = text.slice(-16)
      }
    }
  }
  const caseCollisions = [...folded.values()].filter((count) => count > 1).length
  return {
    files,
    directories,
    symlinks,
    executables,
    gitlinks,
    totalBytes,
    largestFileBytes,
    lfsPointers: 0,
    checkoutFilters,
    exportAttributes,
    hasGitmodules,
    caseCollisions,
    nonUtf8Paths,
  } satisfies TreeDiagnostics
}

function octal(value: number, width: number) {
  return Buffer.from(`${value.toString(8).padStart(width - 1, "0")}\0`, "latin1")
}

export function paxRecord(key: string, value: Buffer) {
  const body = Buffer.concat([Buffer.from(` ${key}=`, "latin1"), value, Buffer.from("\n")])
  let length = body.length + 1
  while (String(length).length + body.length !== length) length = String(length).length + body.length
  return Buffer.concat([Buffer.from(String(length), "latin1"), body])
}

export function header(input: { name: Buffer; mode: number; size: number; type: string; linkname?: Buffer }) {
  const block = Buffer.alloc(512)
  input.name.copy(block, 0, 0, Math.min(100, input.name.length))
  octal(input.mode, 8).copy(block, 100)
  octal(0, 8).copy(block, 108)
  octal(0, 8).copy(block, 116)
  // The size field holds at most 8 GiB; a larger size lives in the pax `size` record.
  octal(input.size < 0o77777777777 ? input.size : 0, 12).copy(block, 124)
  octal(0, 12).copy(block, 136)
  block.fill(0x20, 148, 156)
  block.write(input.type, 156, "latin1")
  input.linkname?.copy(block, 157, 0, Math.min(100, input.linkname.length))
  block.write("ustar\u000000", 257, "latin1")
  let sum = 0
  for (const byte of block) sum += byte
  Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "latin1").copy(block, 148)
  return block
}

export function padding(size: number) {
  const remainder = size % 512
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder)
}

export function asciiName(file: Buffer) {
  return file.length <= 100 && /^[\x20-\x7e]*$/.test(file.toString("latin1")) ? file : Buffer.from("agent-duel-entry")
}

export function paxEntry(records: Buffer[]) {
  const data = Buffer.concat(records)
  return [header({ name: Buffer.from("PaxHeader"), mode: 0o644, size: data.length, type: "x" }), data, padding(data.length)]
}

function entryRecords(input: { path: Buffer; mode: string; oid: string; size?: number; link?: Buffer }) {
  const records = [paxRecord("path", input.path)]
  if (input.link) records.push(paxRecord("linkpath", input.link))
  if (input.size !== undefined && input.size >= 0o77777777777) records.push(paxRecord("size", Buffer.from(String(input.size))))
  if (!isUtf8(input.path) || (input.link && !isUtf8(input.link))) records.unshift(paxRecord("hdrcharset", Buffer.from("BINARY")))
  records.push(paxRecord("AGENTDUEL.mode", Buffer.from(input.mode, "latin1")))
  records.push(paxRecord("AGENTDUEL.oid", Buffer.from(input.oid, "latin1")))
  return records
}

async function* tarEntries(input: {
  readonly reader: ObjectReader
  readonly tree: string
  readonly entries: readonly ListedEntry[]
  readonly meta: Record<string, unknown>
  readonly onLfsPointer: () => void
}): AsyncGenerator<Buffer> {
  const meta = Buffer.from(`${JSON.stringify(input.meta)}\n`)
  yield header({ name: Buffer.from(ARCHIVE_META_NAME), mode: 0o644, size: meta.length, type: "0" })
  yield meta
  yield padding(meta.length)
  const prefix = Buffer.from("tree/")
  for (const entry of input.entries) {
    const archived = Buffer.concat([prefix, entry.path])
    if (entry.kind === "tree" || entry.kind === "gitlink") {
      yield* paxEntry(entryRecords({ path: archived, mode: entry.mode, oid: entry.oid }))
      yield header({ name: asciiName(archived), mode: 0o755, size: 0, type: "5" })
      continue
    }
    if (entry.kind === "symlink") {
      const target = await input.reader.read(entry.oid, "blob")
      yield* paxEntry(entryRecords({ path: archived, mode: entry.mode, oid: entry.oid, link: target }))
      yield header({ name: asciiName(archived), mode: 0o777, size: 0, type: "2", linkname: asciiName(target) })
      continue
    }
    const { size } = await input.reader.info(entry.oid)
    yield* paxEntry(entryRecords({ path: archived, mode: entry.mode, oid: entry.oid, size }))
    yield header({ name: asciiName(archived), mode: Number.parseInt(entry.mode, 8) & 0o777, size, type: "0" })
    let first = true
    for await (const chunk of input.reader.chunks(entry.oid, "blob")) {
      if (first && size < 1024 && chunk.subarray(0, LFS_POINTER.length).equals(LFS_POINTER)) input.onLfsPointer()
      first = false
      yield chunk
    }
    yield padding(size)
  }
  yield Buffer.alloc(1024)
}

export class Meter extends Transform {
  readonly hash = createHash("sha256")
  bytes = 0
  constructor(private readonly limit: number) {
    super()
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    this.bytes += chunk.length
    if (this.bytes > this.limit) {
      callback(new SnapshotSkip("archive_too_large", `more than ${this.limit} compressed bytes`))
      return
    }
    this.hash.update(chunk)
    callback(null, chunk)
  }
}

export async function syncFile(file: string) {
  const handle = await open(file, "r+")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export function zstdCompressor() {
  const create = (zlib as { createZstdCompress?: (options?: object) => Transform }).createZstdCompress
  if (!create) throw new SnapshotSkip("zstd_unavailable", "this runtime has no zstd compressor")
  const constants = zlib.constants as unknown as Record<string, number>
  const level = constants.ZSTD_c_compressionLevel
  return create(level === undefined ? {} : { params: { [level]: 6 } })
}

/**
 * Checks the tree against the policy, then writes the archive to `destination`. A policy breach
 * throws `SnapshotSkip` before any file exists, except the compressed size, which is known only
 * while writing; that partial file is removed.
 */
export async function exportTreeArchive(input: {
  readonly repository: SnapshotRepository
  readonly tree: string
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
}): Promise<StagedArchive> {
  const started = performance.now()
  const denied = deniedBytesMatcher(input.limits.deniedPaths)
  const nameable = deniedPathMatcher(LOCAL_DENIED_PATHS)
  const omittedPaths: string[] = []
  const projection = await projectTrees({
    repository: input.repository,
    trees: [input.tree],
    drop: (file) => {
      if (!denied(file)) return false
      const name = file.toString("utf8")
      if (omittedPaths.length < MAX_OMITTED_PATHS && nameable(name)) omittedPaths.push(name)
      return true
    },
  })
  const retained = projection.trees[0]!
  const reader = new ObjectReader(projection.repository)
  const partial = `${input.destination}.partial`
  try {
    const entries = await listTree(reader, retained.oid)
    const diagnostics = await checkPolicy({ reader, entries, limits: input.limits })
    let lfsPointers = 0
    const meter = new Meter(input.limits.maxArchiveBytes)
    const objectFormat = objectFormatOf(input.tree)
    await rm(partial, { force: true })
    await pipeline(
      tarEntries({
        reader,
        tree: retained.oid,
        entries,
        meta: {
          format: "agent-duel-tree-archive",
          formatVersion: ARCHIVE_FORMAT_VERSION,
          objectFormat,
          tree: retained.oid,
          entries: entries.length,
          engine: input.engine,
        },
        onLfsPointer: () => {
          lfsPointers++
        },
      }),
      zstdCompressor(),
      meter,
      createWriteStream(partial, { flags: "wx" }),
    )
    await syncFile(partial)
    await rename(partial, input.destination)
    return {
      path: input.destination,
      bytes: meter.bytes,
      sha256: meter.hash.digest("hex"),
      objectFormat,
      diagnostics: { ...diagnostics, lfsPointers, retainedBaseTree: retained.oid, omittedByPolicy: retained.removed,
        ...(omittedPaths.length ? { omittedPaths } : {}) },
      exportMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  } finally {
    await reader.close().finally(() => projection.dispose())
  }
}

/** The tree ID of a tree object body, for tests that rebuild trees from raw entries. */
export function treeID(format: ObjectFormat, body: Buffer) {
  return objectHash(format, "tree", body.length).update(body).digest("hex")
}

export * as SnapshotArchive from "./archive"
