import { restoreCommandValid } from "./restore-validation"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, readdir, readFile, readlink, rename, rm } from "node:fs/promises"
import path from "node:path"
import type { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import * as zlib from "node:zlib"
import { asciiName, header, Meter, padding, paxEntry, paxRecord, SnapshotSkip, syncFile, zstdCompressor } from "./archive"
import {
  buildInventory,
  BaseTreeDirectories,
  ClassificationDeferred,
  CLASSIFIER_MODEL,
  CLASSIFIER_OMISSION_REASON,
  decide,
  inspectAndClassify,
  restorationOf,
  type Decision,
  type Inventory,
  type LocalInventory,
} from "./classification"
import type { SnapshotRepository } from "./git-objects"
import { deniedPathMatcher, withLocalDeniedPaths, type EffectiveLimits } from "./policy"

/**
 * The two artifacts that extend a turn's base tree and side patches to everything a contestant
 * started with and was handed while it ran.
 *
 * Staged inputs, format 1 (`inputs`, one per turn): a pax tar, zstd compressed. The first entry is
 * `agent-duel-inputs.json`. Every frozen ignored root follows under `ignored/`, depth first, each
 * directory's entries in byte order of their names. An entry carries pax records with its path and
 * link target and `AGENTDUEL.mode`: `100<perm>` for a file, `40<perm>` for a directory, `120000`
 * for a symlink, with the permission bits the frozen copy holds. A root's parent directories are
 * not entries: they are tracked directories of the base tree. The last entry,
 * `agent-duel-inputs-digest.json`, holds the content digest: SHA-256 over one line per entry,
 * `<d|f|l> <mode> <path>\0<SHA-256 of the file bytes or link target, empty for a directory>\n`,
 * in archive order. A reader recomputes it from the entries alone.
 *
 * The metadata's `classification` says which roots the classifier left out (`classification.ts`),
 * what each held, the project files it cited, and what a reader cannot assume about getting the
 * root back. Each also appears in `omitted` with the reason `regenerable_by_classifier`.
 *
 * External reads, format 1 (`reads`, one per side): the same container. The first entry is
 * `agent-duel-reads.json` with the side's recorded events in order; `blobs/<sha256>` entries follow,
 * one per distinct payload, in the order the events first name them. An event without `sha256`
 * kept no bytes and says why in `gap`.
 *
 * Both are built from a local copy taken when the input was staged or read. Packaging never opens
 * the checkout or a contestant worktree.
 */
export const INPUTS_FORMAT_VERSION = 1
export const READS_FORMAT_VERSION = 1
export const INPUTS_META_NAME = "agent-duel-inputs.json"
export const INPUTS_DIGEST_NAME = "agent-duel-inputs-digest.json"
export const READS_META_NAME = "agent-duel-reads.json"
export const FROZEN_RECORD_NAME = "frozen.json"
export const FROZEN_TREE_DIRNAME = "ignored"
export const READS_LOG_NAME = "log.jsonl"
export const READS_BLOBS_DIRNAME = "blobs"
/** Beside a side's log when the record was recovered after the battle (`historical-inputs.ts`). */
export const RECOVERY_RECORD_NAME = "recovery.json"

/**
 * Marks a source that was put together after its battle, from what the machine still held. Nothing
 * under it was taken at the battle's start, so both archives repeat it and say `recovered`.
 */
export interface RecoveryRecord {
  readonly kind: "historical"
  readonly verification: "unverified"
  readonly collectedAt: string
  readonly [detail: string]: unknown
}

function recoveryRecord(value: unknown): RecoveryRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const candidate = value as Partial<RecoveryRecord>
  if (candidate.kind !== "historical" || typeof candidate.collectedAt !== "string") return undefined
  return { ...candidate, kind: "historical", verification: "unverified", collectedAt: candidate.collectedAt }
}

/** The most omissions an archive lists one by one; the counts by reason are always complete. */
const MAX_LISTED_OMISSIONS = 5_000

/**
 * What the staged inputs do not hold, said in the archive so a reader never takes the artifact for
 * more than it is.
 */
export const INPUTS_UNSUPPORTED = [
  "host_repository: Git config, hooks, the index, reflogs, the stash and unreachable objects are not captured; history and refs are the `repo` artifact",
  "main_checkout: the live checkout a contestant can read is captured only as the frozen tree and these roots",
  "outside_project: toolchains, caches and files outside the project are captured only when a contestant reads them from an authorized input root",
  "environment: process environment variables are not captured",
] as const

/** What the external reads do not record. None of these is ever inferred from a permission check or a command line. */
export const READS_UNSUPPORTED = [
  "shell: files opened by shell commands and the processes they start are not recorded",
  "search: files matched or scanned by the glob and grep tools are not recorded",
  "programs: file access from code run by other tools is not recorded",
  "network: web fetches, web searches and MCP tool results are not recorded here",
  "other_locations: a read outside the turn's uploads and the project's authorized input roots, the main checkout included, is counted without its path or bytes",
  "partial_file: the bytes kept are the ones the read tool took from the file; a paged read of a large file keeps them from the file's start (`complete` false), not the whole file",
] as const

export interface InputOmission {
  readonly path: string
  readonly reason: string
  readonly bytes?: number
}

/** Written beside the frozen roots when a turn's staged inputs were frozen. */
export interface FrozenRecord {
  readonly format: "agent-duel-frozen-inputs"
  readonly formatVersion: 1
  readonly frozenAt: string
  readonly committedHead?: string | undefined
  /** The staged roots that were frozen, by their path in the project, and how each was copied. */
  readonly roots: readonly { readonly path: string; readonly type: "file" | "directory" | "symlink"; readonly method: string }[]
  /** Roots the contestants were staged with that the freeze left out, and why. */
  readonly omitted: readonly InputOmission[]
  /** Ignored roots the contestants were not staged with, as the copy manifest recorded them. */
  readonly notStaged: readonly InputOmission[]
  /** Present when the roots were recovered after the battle; `frozenAt` is then when they were collected. */
  readonly recovery?: RecoveryRecord
}

/** One line of a side's external input log. */
export interface RecordedInput {
  readonly at: string
  /**
   * `bound`: recording began for the side in this process. `read`: the read tool returned content.
   * `attachment`: a payload the user's message carried. `offered`: an upload the message named,
   * which is recorded as read only when the side opens it. `unrecorded`: a read that kept nothing.
   * `recovered`: an input found after the battle from the side's stored transcript; its bytes, when
   * kept, are the file as it stood when collected, not as the side read it. `outcome`: a file the
   * transcript shows the side created or changed, named without bytes so it is never taken for an input.
   */
  readonly event: "bound" | "read" | "attachment" | "offered" | "unrecorded" | "recovered" | "outcome"
  readonly tool?: string
  /** `authorized`: one of the project's input roots, named in `path` as `input-<n>/…` by its place in the settings. */
  /**
   * `checkout` and `other` appear on `unrecorded` events: seen, with no path and no bytes. A
   * `recovered` or `outcome` event names a project path under `checkout`, also without bytes.
   */
  readonly root?: "checkout" | "upload" | "authorized" | "attachment" | "other"
  /** Relative to its root. Never absolute. */
  readonly path?: string
  readonly kind?: "file" | "directory" | "payload"
  readonly mime?: string
  /** The version: the SHA-256 of the bytes kept, which the read tool took from the file's own handle. */
  readonly sha256?: string
  readonly bytes?: number
  /** The file's size when it was read. */
  readonly fileBytes?: number
  /** True when the bytes kept are the whole file. False for a paged read, which keeps the file from its start as far as the tool read. */
  readonly complete?: boolean
  /** The lines the tool was asked for. */
  readonly window?: { readonly offset?: number; readonly limit?: number }
  readonly gap?: string
  /** On an `outcome` event. */
  readonly change?: "created" | "changed"
  /** On a `recovered` or `outcome` event: where it comes from and what the file looked like when collected. */
  readonly recovery?: Readonly<Record<string, unknown>>
}

export function turnKey(turnID: string) {
  return createHash("sha256").update(turnID).digest("hex").slice(0, 32)
}

/** `<snapshot directory>/sources`: the local copies the two artifacts are packaged from. */
export function sourcesDirectory(root: string) {
  return path.join(root, "sources")
}

export function inputsSource(root: string, turnID: string) {
  return path.join(sourcesDirectory(root), turnKey(turnID), "inputs")
}

export function readsSource(root: string, turnID: string, side: "a" | "b") {
  return path.join(sourcesDirectory(root), turnKey(turnID), `reads-${side}`)
}

/** Holds the turn's history bundle and its record, written once when the turn's refs were frozen. */
export function repoSource(root: string, turnID: string) {
  return path.join(sourcesDirectory(root), turnKey(turnID), "repo")
}

export interface StagedInputs {
  readonly delta?: SupplementalDelta
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly diagnostics: {
    readonly roots: number
    readonly entries: number
    readonly files: number
    readonly directories: number
    readonly symlinks: number
    readonly totalBytes: number
    readonly omitted: number
    readonly omittedByReason: Readonly<Record<string, number>>
    readonly notStaged: number
    readonly contentDigest: string
    readonly frozenAt: string
    readonly classification: {
      readonly status: Decision["status"] | "not_requested"
      readonly reason?: string
      readonly model?: string
      readonly inventoryDigest?: string
      readonly offered: number
      readonly omittedRoots: number
      readonly omittedFiles: number
      readonly omittedBytes: number
    }
    /** True when the roots were recovered after the battle and are not its verified starting state. */
    readonly recovered?: boolean
  }
  readonly exportMs: number
}

/** How the packager asks which frozen roots a project can build again. */
export interface InputsClassifier {
  /** Where the pinned base tree's objects are read from. */
  readonly repository: SnapshotRepository
  /** Original admission commit for a frozen record written before committedHead was stored. */
  readonly recoverCommittedHead?: () => Promise<string | undefined>
  /** Sends the inventory to the control plane and returns its answer. Rejects when none came. */
  readonly request: (inventory: Inventory) => Promise<unknown>
  readonly maxCandidates?: number | undefined
  readonly maxMarkers?: number | undefined
}

export interface StagedReads {
  readonly delta?: SupplementalDelta
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly diagnostics: {
    /** False when no log exists: nothing in this process bound a recorder to the side. */
    readonly recorded: boolean
    readonly events: number
    readonly reads: number
    readonly attachments: number
    readonly blobs: number
    readonly totalBytes: number
    readonly gaps: number
    readonly gapsByReason: Readonly<Record<string, number>>
    /** True when the record was recovered after the battle from the side's stored transcript. */
    readonly recovered?: boolean
    readonly recoveredInputs?: number
    readonly outcomes?: number
  }
  readonly exportMs: number
}

/** Each path is relative to ignored/ (workspace) or blobs/ (external reads). */
export interface ScannedEntry {
  readonly path: string
  readonly absolute: string
  readonly kind: "directory" | "file" | "symlink"
  readonly mode: string
  readonly size: number
  readonly link?: Buffer
  readonly identity?: { dev: string; ino: string; size: number; mtimeNs: string; ctimeNs: string }
}

export interface SupplementalLayout {
  kind: "inputs" | "reads"
  meta: Record<string, unknown>
  entries: readonly ScannedEntry[]
  hashes: Map<string, string>
  historicalHints?: ReadonlyMap<string, string>
}

export interface SupplementalDelta {
  bytes: number
  sha256: string
  dependencies: string[]
  transport: { inputsIndex: string }
  contentDigest?: string
}

export interface SupplementalEncoder {
  delta(layout: SupplementalLayout): Promise<SupplementalDelta | undefined>
  indexFull(layout: SupplementalLayout, stored: { bytes: number; sha256: string }): Promise<void>
}

function byBytes(left: string, right: string) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

/** A link target that names a place on this machine rather than a place beside the link. */
function absoluteTarget(target: string) {
  return path.posix.isAbsolute(target) || path.win32.isAbsolute(target) || target.startsWith("~")
}

/** A relative path that stays inside its root and names no Git directory. */
export function safeRelativePath(relative: string) {
  if (!relative || relative.includes("\0") || relative.includes("�") || relative.includes("\\")) return false
  if (path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative)) return false
  return relative.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
}

function countBy(reasons: readonly string[]) {
  const counts: Record<string, number> = {}
  for (const reason of reasons) counts[reason] = (counts[reason] ?? 0) + 1
  return counts
}

/**
 * Lists one frozen root. Stops and reports `refused` as soon as the root cannot fit what is left of
 * the file or byte budget, so a dependency tree far over the limit is not walked to its end.
 */
async function scanRoot(input: {
  readonly base: string
  readonly root: string
  readonly denied: (file: string) => string | undefined
  readonly limits: EffectiveLimits
  readonly remainingFiles: number
  readonly captureIdentity?: boolean
}) {
  const entries: ScannedEntry[] = []
  const omitted: InputOmission[] = []
  let files = 0
  let bytes = 0
  let refused: "too_many_files" | undefined
  const visit = async (relative: string): Promise<void> => {
    if (refused) return
    const absolute = path.join(input.base, ...relative.split("/"))
    const stats = await lstat(absolute, { bigint: true })
    const permissions = Number(stats.mode) & 0o777
    if (stats.isSymbolicLink()) {
      const target = await readlink(absolute)
      if (target.includes("�")) {
        omitted.push({ path: relative, reason: "non_utf8_path" })
        return
      }
      // An absolute target names a directory of this machine, the home directory's name included.
      if (absoluteTarget(target)) {
        omitted.push({ path: relative, reason: "absolute_symlink" })
        return
      }
      files++
      if (files > input.remainingFiles) refused = "too_many_files"
      else entries.push({ path: relative, absolute, kind: "symlink", mode: "120000", size: 0, link: Buffer.from(target) })
      return
    }
    if (stats.isDirectory()) {
      entries.push({ path: relative, absolute, kind: "directory", mode: (0o040000 | permissions).toString(8), size: 0 })
      for (const name of (await readdir(absolute)).sort(byBytes)) {
        if (refused) return
        const child = `${relative}/${name}`
        if (name.includes("�") || name.includes("\\")) {
          omitted.push({ path: relative, reason: "non_utf8_path" })
          continue
        }
        if (name.toLowerCase() === ".git") {
          omitted.push({ path: child, reason: "git_admin" })
          continue
        }
        if (input.denied(child)) {
          omitted.push({ path: child, reason: "denied_path" })
          continue
        }
        await visit(child)
      }
      return
    }
    if (!stats.isFile()) {
      omitted.push({ path: relative, reason: "special_file" })
      return
    }
    const size = Number(stats.size)
    files++
    bytes += size
    if (files > input.remainingFiles) refused = "too_many_files"
    else entries.push({ path: relative, absolute, kind: "file", mode: (0o100000 | permissions).toString(8), size,
      ...(input.captureIdentity ? { identity: { dev: String(stats.dev), ino: String(stats.ino), size, mtimeNs: String(stats.mtimeNs), ctimeNs: String(stats.ctimeNs) } } : {}),
    })
  }
  await visit(input.root)
  return { entries, omitted, files, bytes, refused }
}

/** V3 restore fingerprint. Both readers use unsigned UTF-8 path order and the same
 * NUL-framed row; paths and link targets are never serialized into the recipe. */
async function omittedTreeDigest(root: string, entries: readonly ScannedEntry[]) {
  const rows = entries.filter(entry => entry.path !== root).sort((a,b) => byBytes(a.path,b.path))
  const tree = createHash("sha256")
  for (const entry of rows) {
    let kind = "d"
    let payload = ""
    if (entry.kind === "file") {
      kind = (Number.parseInt(entry.mode,8) & 0o111) ? "x" : "f"
      const hash = createHash("sha256")
      for await (const chunk of createReadStream(entry.absolute)) hash.update(chunk)
      payload = hash.digest("hex")
    } else if (entry.kind === "symlink") {
      kind = "l"
      payload = createHash("sha256").update(entry.link!).digest("hex")
    }
    tree.update(kind+"\0"+entry.path.slice(root.length+1)+"\0"+payload+"\n")
  }
  return tree.digest("hex")
}

export function metaEntry(name: string, value: unknown) {
  const body = Buffer.from(`${JSON.stringify(value)}\n`)
  return [header({ name: Buffer.from(name), mode: 0o644, size: body.length, type: "0" }), body, padding(body.length)]
}

function modeRecord(mode: string) {
  return paxRecord("AGENTDUEL.mode", Buffer.from(mode, "latin1"))
}

export function sizeRecords(size: number) {
  return size >= 0o77777777777 ? [paxRecord("size", Buffer.from(String(size)))] : []
}

/** Compresses `entries` to `destination` through a size meter, leaving no partial file on failure. */
export async function writeArchive(entries: AsyncGenerator<Buffer>, destination: string, limit: number) {
  const partial = `${destination}.partial`
  try {
    const meter = new Meter(limit)
    await rm(partial, { force: true })
    await pipeline(entries, zstdCompressor(), meter, createWriteStream(partial, { flags: "wx" }))
    await syncFile(partial)
    await rename(partial, destination)
    return { bytes: meter.bytes, sha256: meter.hash.digest("hex") }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Once there is a recipe, comparing a small full checkpoint is cheap and avoids storing a
 * manifest and a dependency when a few compressed bytes cost less. Large reused files stay cold. */
async function stageSupplemental(
  input: { encoder?: SupplementalEncoder | undefined; destination: string; limits: EffectiveLimits },
  layout: SupplementalLayout,
  tar: () => AsyncGenerator<Buffer>,
): Promise<{ path: string; bytes: number; sha256: string; delta?: SupplementalDelta }> {
  const delta = await input.encoder?.delta(layout)
  if (!delta || Number(layout.meta.bytes) <= 64 * 1024) {
    const limit = Math.min(input.limits.maxArchiveBytes, delta?.bytes ?? Infinity)
    try {
      const full = await writeArchive(tar(), input.destination, limit)
      await input.encoder?.indexFull(layout, full)
      if (delta) await rm(input.destination + ".delta", { force: true })
      return { path: input.destination, ...full }
    } catch (error) {
      if (!delta || !(error instanceof SnapshotSkip) || error.reason !== "archive_too_large") throw error
    }
  }
  return { path: input.destination + ".delta", bytes: delta.bytes, sha256: delta.sha256, delta }
}

/** One entry of an archive in this container, as `readArchive` yields it. */
export interface ArchiveEntry {
  readonly path: Buffer
  /** The tar type: `0` for a file, `5` for a directory, `2` for a symlink. */
  readonly type: string
  readonly size: number
  /** `AGENTDUEL.mode`. The metadata entries carry none. */
  readonly mode?: string
  readonly link?: Buffer
  /** The entry's bytes. What a consumer leaves unread is skipped before the next entry. */
  readonly body: AsyncIterable<Buffer>
}

const MAX_PAX_BYTES = 1024 * 1024
const MAX_ENTRY_PATH_BYTES = 4096

/** The decompressed bytes of a zstd file. Both streams are closed when the consumer stops, early or not. */
export async function* zstdChunks(file: string): AsyncGenerator<Buffer> {
  const create = (zlib as { createZstdDecompress?: () => Transform }).createZstdDecompress
  if (!create) {
    const whole = (zlib as { zstdDecompressSync?: (bytes: Buffer) => Buffer }).zstdDecompressSync
    if (!whole) throw new SnapshotSkip("zstd_unavailable", "this runtime has no zstd decompressor")
    yield whole(await readFile(file))
    return
  }
  const source = createReadStream(file)
  const decoder = create()
  // The iteration below reports a failure; these keep a late one from being an unhandled event.
  decoder.on("error", () => undefined)
  source.on("error", (error) => decoder.destroy(error))
  source.pipe(decoder)
  try {
    for await (const chunk of decoder) yield chunk as Buffer
  } finally {
    source.destroy()
    decoder.destroy()
  }
}

function tarNumber(block: Buffer, start: number, length: number) {
  const text = block
    .subarray(start, start + length)
    .toString("latin1")
    .replace(/\0[\s\S]*$/, "")
    .trim()
  if (!/^[0-7]*$/.test(text)) throw new Error("The archive holds a number this reader does not support")
  return text ? Number.parseInt(text, 8) : 0
}

function paxRecords(data: Buffer) {
  const records = new Map<string, Buffer>()
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    const length = space < 0 ? Number.NaN : Number(data.subarray(offset, space).toString("latin1"))
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length) {
      throw new Error("The archive holds a malformed pax record")
    }
    const record = data.subarray(space + 1, offset + length - 1)
    const equals = record.indexOf(0x3d)
    if (equals < 0) throw new Error("The archive holds a malformed pax record")
    records.set(record.subarray(0, equals).toString("latin1"), Buffer.from(record.subarray(equals + 1)))
    offset += length
  }
  return records
}

/**
 * Reads back an archive this module wrote (`inputs` or `reads`, format 1), one entry at a time and
 * in order, holding no more than one chunk of a body. For the incremental codec, which compares a
 * staged archive's files with earlier ones; it checks the container, not what the entries mean.
 */
export async function* readArchive(file: string): AsyncGenerator<ArchiveEntry> {
  const chunks = zstdChunks(file)
  let held: Buffer = Buffer.alloc(0)
  let ended = false
  /** Makes `count` bytes available in `held`, or answers false when the archive ends first. */
  const want = async (count: number) => {
    const parts = held.length > 0 ? [held] : []
    let have = held.length
    while (have < count && !ended) {
      const next = await chunks.next()
      if (next.done) ended = true
      else if (next.value.length > 0) {
        parts.push(next.value)
        have += next.value.length
      }
    }
    if (parts.length > 1) held = Buffer.concat(parts)
    else if (parts.length === 1) held = parts[0]!
    return have >= count
  }
  const cut = (count: number) => {
    const head = held.subarray(0, count)
    held = held.subarray(count)
    return head
  }
  try {
    let pax = new Map<string, Buffer>()
    for (;;) {
      if (!(await want(512))) throw new Error("The archive ends without its trailer")
      const block = cut(512)
      if (block.every((byte) => byte === 0)) return
      let sum = 0
      for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : block[index]!
      if (sum !== tarNumber(block, 148, 8)) throw new Error("The archive holds a damaged header")
      const type = String.fromCharCode(block[156] || 0x30)
      const recorded = tarNumber(block, 124, 12)
      if (type === "x") {
        const padded = Math.ceil(recorded / 512) * 512
        if (recorded > MAX_PAX_BYTES) throw new Error("The archive holds an oversized pax header")
        if (!(await want(padded))) throw new Error("The archive is truncated")
        pax = paxRecords(cut(padded).subarray(0, recorded))
        continue
      }
      const sized = pax.get("size")
      const size = sized ? Number(sized.toString("latin1")) : recorded
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("The archive holds an entry without a size")
      const name = block.subarray(0, 100)
      const end = name.indexOf(0)
      const entryPath = pax.get("path") ?? Buffer.from(name.subarray(0, end < 0 ? 100 : end))
      if (entryPath.length === 0 || entryPath.length > MAX_ENTRY_PATH_BYTES) throw new Error("The archive holds an entry without a usable path")
      const link = pax.get("linkpath")
      const mode = pax.get("AGENTDUEL.mode")?.toString("latin1")
      pax = new Map()
      let left = size
      const body = (async function* () {
        while (left > 0) {
          if (held.length === 0 && !(await want(1))) throw new Error("The archive is truncated")
          const piece = cut(Math.min(left, held.length))
          left -= piece.length
          yield piece
        }
      })()
      yield { path: entryPath, type, size, ...(mode ? { mode } : {}), ...(link ? { link } : {}), body }
      while (left > 0) {
        if (held.length === 0 && !(await want(1))) throw new Error("The archive is truncated")
        left -= cut(Math.min(left, held.length)).length
      }
      const rest = (512 - (size % 512)) % 512
      if (rest > 0) {
        if (!(await want(rest))) throw new Error("The archive is truncated")
        cut(rest)
      }
    }
  } finally {
    await chunks.return(undefined)
  }
}

export async function readFrozenRecord(source: string) {
  const text = await readFile(path.join(source, FROZEN_RECORD_NAME), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text) as FrozenRecord
    if (parsed.format !== "agent-duel-frozen-inputs" || !Array.isArray(parsed.roots)) return undefined
    // A recovery marker that does not read as one still marks the source: it is never dropped to "frozen".
    if (parsed.recovery !== undefined) {
      return { ...parsed, recovery: recoveryRecord(parsed.recovery) ?? { kind: "historical", verification: "unverified", collectedAt: parsed.frozenAt } }
    }
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Packages a turn's frozen ignored roots. Policy applies per path: a denied path, a Git directory,
 * an oversized or special file and an absolute link are left out and listed, and a root that does
 * not fit the file or byte budget is left out whole, so every root in the archive is complete apart
 * from the omissions it names. Throws `SnapshotSkip` when nothing was frozen.
 *
 * With `classifier`, a root the classifier names as regenerable is left out whole and described in
 * the metadata. Every failure on that path keeps the root. The frozen copy is only read.
 */
export async function exportInputsArchive(input: {
  /** The directory `inputsSource` names, holding `frozen.json` and the frozen roots. */
  readonly source: string
  readonly baseTree: string
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
  readonly classifier?: InputsClassifier | undefined
  readonly encoder?: SupplementalEncoder | undefined
}): Promise<StagedInputs> {
  const started = performance.now()
  const record = await readFrozenRecord(input.source)
  if (!record) throw new SnapshotSkip("inputs_not_frozen", "the turn's staged inputs were not frozen")
  const limits = withLocalDeniedPaths(input.limits)
  const denied = deniedPathMatcher(limits.deniedPaths)
  const base = path.join(input.source, FROZEN_TREE_DIRNAME)
  const omitted: InputOmission[] = [...record.omitted]
  type Scanned = Awaited<ReturnType<typeof scanRoot>>
  const fitting: { readonly root: FrozenRecord["roots"][number]; readonly scanned: Scanned }[] = []
  for (const root of [...record.roots].sort((left, right) => byBytes(left.path, right.path))) {
    if (!safeRelativePath(root.path)) {
      omitted.push({ path: "", reason: "unsafe_path" })
      continue
    }
    if (denied(root.path)) {
      omitted.push({ path: root.path, reason: "denied_path" })
      continue
    }
    // Each root is measured against the whole budget, so what the classifier leaves out below
    // frees its share for the roots that stay.
    const scanned = await scanRoot({
      base,
      root: root.path,
      denied,
      limits,
      remainingFiles: limits.maxFiles,
      captureIdentity: Boolean(input.encoder && record.recovery),
    })
    if (scanned.refused) {
      omitted.push({ path: root.path, reason: scanned.refused })
      continue
    }
    fitting.push({ root, scanned })
  }
  const partial = new Set<string>()
  {
    for (const omission of record.omitted) {
      if (!safeRelativePath(omission.path)) continue
      for (let directory = omission.path; directory !== "." && !partial.has(directory); directory = path.posix.dirname(directory)) {
        partial.add(directory)
      }
    }
  }
  const classified = await classifyRoots(input, fitting, denied, partial, record.committedHead)
  const left = new Map(classified.decision.omit.map((omission) => [omission.path, omission]))
  // A cited manifest or lockfile that is itself an ignored file is taken first, so the budget
  // cannot drop the evidence an omission stands on.
  const evidence = new Set(
    classified.decision.omit.flatMap((omission) => omission.evidence.filter((marker) => marker.source === "staged_inputs").map((marker) => marker.path)),
  )
  const accepted: { readonly root: FrozenRecord["roots"][number]; readonly entries: readonly ScannedEntry[] }[] = []
  const leftOut: Record<string, unknown>[] = []
  let files = 0
  let totalBytes = 0
  let omittedFiles = 0
  let omittedBytes = 0
  for (const { root, scanned } of [...fitting].sort((a, b) => Number(evidence.has(b.root.path)) - Number(evidence.has(a.root.path)))) {
    const omission = left.get(root.path)
    if (omission) {
      const directories = scanned.entries.filter((entry) => entry.kind === "directory").length
      const symlinks = scanned.entries.filter((entry) => entry.kind === "symlink").length
      omitted.push({ path: root.path, reason: CLASSIFIER_OMISSION_REASON, bytes: scanned.bytes })
      leftOut.push({
        path: root.path,
        category: omission.category,
        entries: scanned.entries.length,
        files: scanned.entries.length - directories - symlinks,
        directories,
        symlinks,
        bytes: scanned.bytes,
        restoration: {...restorationOf(omission),treeSha256: await omittedTreeDigest(root.path,scanned.entries)},
      })
      omittedFiles += scanned.files
      omittedBytes += scanned.bytes
      continue
    }
    if (files + scanned.files > limits.maxFiles) {
      omitted.push({ path: root.path, reason: "too_many_files" })
      continue
    }
    files += scanned.files
    totalBytes += scanned.bytes
    omitted.push(...scanned.omitted)
    accepted.push({ root, entries: scanned.entries })
  }
  accepted.sort((a, b) => byBytes(a.root.path, b.root.path))
  leftOut.sort((a, b) => byBytes(String(a.path), String(b.path)))
  const summary: StagedInputs["diagnostics"]["classification"] = {
    status: classified.status,
    ...(classified.decision.reason ? { reason: classified.decision.reason } : {}),
    ...(classified.local ? { model: CLASSIFIER_MODEL, inventoryDigest: classified.local.digest } : {}),
    offered: classified.local?.inventory.candidates.length ?? 0,
    omittedRoots: leftOut.length,
    omittedFiles,
    omittedBytes,
  }
  const entries = accepted.flatMap((root) => root.entries)
  const directories = entries.filter((entry) => entry.kind === "directory").length
  const symlinks = entries.filter((entry) => entry.kind === "symlink").length
  const omittedByReason = countBy(omitted.map((omission) => omission.reason))
  let recovery = record.recovery
  if (recovery && Array.isArray(recovery.files)) {
    const retained = new Set(entries.filter((entry) => entry.kind === "file").map((entry) => entry.path))
    recovery = {
      ...recovery,
      files: recovery.files.filter((file) => file && typeof file.path === "string" && retained.has(file.path)),
    }
  }
  const meta = {
    format: "agent-duel-staged-inputs",
    formatVersion: INPUTS_FORMAT_VERSION,
    baseTree: input.baseTree,
    frozenAt: record.frozenAt,
    roots: accepted.map(({ root }) => root),
    entries: entries.length,
    files: entries.length - directories - symlinks,
    directories,
    symlinks,
    bytes: totalBytes,
    omitted: omitted.slice(0, MAX_LISTED_OMISSIONS),
    omittedTotal: omitted.length,
    omittedByReason,
    notStaged: record.notStaged.slice(0, MAX_LISTED_OMISSIONS),
    notStagedTotal: record.notStaged.length,
    classification: {
      recipeVersion: 3,
      ...summary,
      // Roots that were never offered to the classifier, and offered roots that stayed, with the reason.
      protected: (classified.local?.protected ?? []).slice(0, MAX_LISTED_OMISSIONS),
      kept: classified.decision.kept.slice(0, MAX_LISTED_OMISSIONS),
      omitted: leftOut,
    },
    unsupported: INPUTS_UNSUPPORTED,
    engine: input.engine,
    // Said in the archive itself: these roots are what the machine held later, not the battle's start.
    ...(recovery ? { recovered: true, recovery } : {}),
  }
  const hashes = new Map<string, string>()
  const historicalHints = new Map<string, string>()
  if (input.encoder && record.recovery) {
    if (Array.isArray(recovery?.files)) {
      for (const file of recovery.files) {
        if (typeof file?.sha256 === "string" && SHA256_HEX.test(file.sha256))
          historicalHints.set(file.path, file.sha256)
      }
    }
    // The materializer hashed its copy before publishing the frozen directory. Reuse that work
    // only for the exact frozen inode it recorded. Source/worktree timestamps cannot prove this.
    const saved = await readFile(path.join(input.source, "frozen-hashes.json"), "utf8")
      .then(JSON.parse)
      .catch(() => undefined)
    for (const entry of entries) {
      const prior = saved?.[entry.path]
      const actual = entry.identity
      if (
        actual &&
        prior &&
        prior.dev === actual.dev &&
        prior.ino === actual.ino &&
        prior.size === actual.size &&
        prior.mtimeNs === actual.mtimeNs &&
        prior.ctimeNs === actual.ctimeNs &&
        typeof prior.sha256 === "string" &&
        SHA256_HEX.test(prior.sha256)
      ) {
        hashes.set(entry.path, prior.sha256)
      }
    }
  }
  const layout: SupplementalLayout = { kind: "inputs", meta, entries, hashes, historicalHints }
  const digest = createHash("sha256")
  let contentDigest = ""
  const prefix = `${FROZEN_TREE_DIRNAME}/`
  async function* tar(): AsyncGenerator<Buffer> {
    yield* metaEntry(INPUTS_META_NAME, meta)
    for (const entry of entries) {
      const archived = Buffer.from(prefix + entry.path)
      const line = (letter: string, content: string) =>
        digest.update(
          Buffer.concat([Buffer.from(`${letter} ${entry.mode} ${entry.path}`), Buffer.from([0]), Buffer.from(`${content}\n`)]),
        )
      if (entry.kind === "directory") {
        yield* paxEntry([paxRecord("path", archived), modeRecord(entry.mode)])
        yield header({ name: asciiName(archived), mode: Number.parseInt(entry.mode, 8) & 0o777, size: 0, type: "5" })
        line("d", "")
        continue
      }
      if (entry.kind === "symlink") {
        const target = entry.link!
        yield* paxEntry([paxRecord("path", archived), paxRecord("linkpath", target), modeRecord(entry.mode)])
        yield header({ name: asciiName(archived), mode: 0o777, size: 0, type: "2", linkname: asciiName(target) })
        line("l", createHash("sha256").update(target).digest("hex"))
        continue
      }
      yield* paxEntry([paxRecord("path", archived), ...sizeRecords(entry.size), modeRecord(entry.mode)])
      yield header({ name: asciiName(archived), mode: Number.parseInt(entry.mode, 8) & 0o777, size: entry.size, type: "0" })
      const hash = createHash("sha256")
      let read = 0
      if (entry.size > 0) {
        for await (const chunk of createReadStream(entry.absolute)) {
          const bytes = chunk as Buffer
          read += bytes.length
          hash.update(bytes)
          yield bytes
        }
      }
      // The frozen copy is written once and never edited; a size that moved means it is not that copy.
      if (read !== entry.size) throw new Error("A frozen input changed size while it was packaged")
      yield padding(entry.size)
      const sha256 = hash.digest("hex")
      if (input.encoder) hashes.set(entry.path, sha256)
      line("f", sha256)
    }
    contentDigest = digest.digest("hex")
    yield* metaEntry(INPUTS_DIGEST_NAME, { contentDigest, entries: entries.length, bytes: totalBytes })
    yield Buffer.alloc(1024)
  }
  const staged = await stageSupplemental(input, layout, tar)
  if (staged.delta) contentDigest = staged.delta.contentDigest!
  return {
    ...staged,
    diagnostics: {
      roots: accepted.length,
      entries: entries.length,
      files: meta.files,
      directories,
      symlinks,
      totalBytes,
      omitted: omitted.length,
      omittedByReason,
      notStaged: record.notStaged.length,
      contentDigest,
      frozenAt: record.frozenAt,
      classification: summary,
      ...(record.recovery ? { recovered: true } : {}),
    },
    exportMs: Math.round(performance.now() - started),
  }
}

/**
 * Asks the classifier about the roots that fit the archive. Only a deferred request rejects, so
 * the job is tried again later; every other failure returns a decision that keeps every root.
 */
async function classifyRoots(
  input: { readonly source: string; readonly baseTree: string; readonly classifier?: InputsClassifier | undefined },
  fitting: readonly {
    readonly root: FrozenRecord["roots"][number]
    readonly scanned: { readonly entries: readonly ScannedEntry[]; readonly omitted: readonly InputOmission[] }
  }[],
  denied: (path: string) => string | undefined,
  partial: ReadonlySet<string>,
  committedHead: string | undefined,
): Promise<{ readonly status: Decision["status"] | "not_requested"; readonly decision: Decision; readonly local?: LocalInventory }> {
  const none = (status: Decision["status"] | "not_requested", reason?: string) => ({
    status,
    decision: { status: "unavailable" as const, ...(reason ? { reason } : {}), omit: [], kept: [] },
  })
  const classifier = input.classifier
  if (!classifier) return none("not_requested")
  let local: LocalInventory
  try {
    local = await buildInventory({
      roots: fitting.map(({ root, scanned }) => ({
        path: root.path,
        type: root.type,
        partialRecovery: partial.has(root.path),
        incomplete: scanned.omitted.length > 0,
        // Real virtualenvs embed their creation path in pyvenv.cfg and entry-point
        // shebangs. Reinstalling them in another directory cannot reproduce those bytes.
        locationDependentVenv: scanned.entries.some(entry => entry.path === root.path + "/pyvenv.cfg"),
        holdsRepository: scanned.omitted.some((omission) => omission.reason === "git_admin"),
        holdsNotebookCheckpoints: scanned.entries.some(
          (entry) => entry.kind === "directory" && path.posix.basename(entry.path).toLowerCase() === ".ipynb_checkpoints",
        ),
      })),
      repository: classifier.repository,
      baseTree: input.baseTree,
      denied,
      ...(classifier.maxCandidates === undefined ? {} : { maxCandidates: classifier.maxCandidates }),
      ...(classifier.maxMarkers === undefined ? {} : { maxMarkers: classifier.maxMarkers }),
    })
  } catch {
    return none("unavailable", "inventory_failed")
  }
  const capturedMarker = (marker: {readonly path:string},source:"base_tree"|"staged_inputs") => source === "base_tree" && !denied(marker.path)
  if (local.inventory.candidates.length === 0) {
    const decision = decide({ local, capturedMarker })
    return { status: decision.status, decision, local }
  }
  let answer: { response?: import("./classification").ClassificationResponse | undefined; failure?: string | undefined }
  try {
    const inspected = await inspectAndClassify({
      source:input.source, initial:local, request:classifier.request, repository:classifier.repository,
      baseTree:input.baseTree, denied, committedHead: committedHead ?? await classifier.recoverCommittedHead?.(),
    })
    local = inspected.local
    answer = inspected
  } catch (error) {
    if (error instanceof ClassificationDeferred) throw error.original
    answer = { failure: "classifier_error" }
  }
  const decision = decide({ local, response: answer.response, failure: answer.failure, capturedMarker })
  // Parse the model's shell without executing it. An invalid fragment cannot justify an omission.
  const omit: typeof decision.omit[number][] = []
  const kept = [...decision.kept]
  const tree = new BaseTreeDirectories(classifier.repository,input.baseTree)
  try {
    for (const entry of decision.omit) {
      let valid = false
      try {
        const child = Bun.spawn(["sh","-n"],{stdin:Buffer.from(entry.script),stdout:"ignore",stderr:"ignore",env:{PATH:"/usr/bin:/bin"}})
        valid = await child.exited === 0 && await restoreCommandValid(entry,local.nodeLocks?.get(entry.path) ?? [], async file => (await tree.text(file))?.bytes?.toString("utf8"), dir => tree.list(dir))
      } catch { /* A platform without a POSIX parser keeps the original bytes. */ }
      if (valid) omit.push(entry)
      else kept.push({path:entry.path,reason:"invalid_restore_script"})
    }
  } finally {
    await tree.close()
  }
  return {status:decision.status, decision:{...decision,omit,kept},local}
}

const EVENTS: readonly RecordedInput["event"][] = ["bound", "read", "attachment", "offered", "unrecorded", "recovered", "outcome"]
const SHA256_HEX = /^[0-9a-f]{64}$/

/** A log line as this module wrote it, or undefined for anything else. */
function parseLogLine(line: string): RecordedInput | undefined {
  try {
    const value = JSON.parse(line) as RecordedInput
    if (typeof value !== "object" || value === null || !EVENTS.includes(value.event)) return undefined
    if (value.path !== undefined && (typeof value.path !== "string" || !safeRelativePath(value.path))) return undefined
    if (value.sha256 !== undefined && (typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256))) return undefined
    return value
  } catch {
    return undefined
  }
}

/**
 * Packages one side's recorded external inputs. The log already holds only what was read through
 * the read tool or carried by a message; this applies the control plane's policy to it again, so a
 * path denied since the read keeps its event and loses its bytes. A side with no log at all yields
 * an archive that says nothing was recorded, which is not the same as nothing was read.
 */
export async function exportReadsArchive(input: {
  /** The directory `readsSource` names, holding `log.jsonl` and `blobs/`. */
  readonly source: string
  readonly side: "a" | "b"
  readonly limits: EffectiveLimits
  readonly destination: string
  readonly engine: Record<string, unknown>
  readonly encoder?: SupplementalEncoder | undefined
}): Promise<StagedReads> {
  const started = performance.now()
  const limits = withLocalDeniedPaths(input.limits)
  const denied = deniedPathMatcher(limits.deniedPaths)
  const log = await readFile(path.join(input.source, READS_LOG_NAME), "utf8").catch(() => undefined)
  const recorded = log !== undefined
  const recovery = await readFile(path.join(input.source, RECOVERY_RECORD_NAME), "utf8").then(
    (text) => {
      try {
        // A marker that cannot be read still marks the record as recovered.
        return recoveryRecord(JSON.parse(text)) ?? { kind: "historical" as const, verification: "unverified" as const, collectedAt: "" }
      } catch {
        return { kind: "historical" as const, verification: "unverified" as const, collectedAt: "" }
      }
    },
    () => undefined,
  )
  const lines = (log ?? "").split("\n").filter(Boolean)
  const events: (RecordedInput & { readonly seq: number })[] = []
  const blobs = new Map<string, number>()
  let totalBytes = 0
  let unreadable = 0
  for (const line of lines) {
    const parsed = parseLogLine(line)
    if (!parsed) {
      unreadable++
      continue
    }
    const seq = events.length + 1
    const { sha256, bytes, ...rest } = parsed
    const withoutBytes = (gap: string) => events.push({ ...rest, seq, ...(bytes === undefined ? {} : { bytes }), gap })
    if (!sha256) {
      events.push({ ...parsed, seq })
      continue
    }
    if (parsed.path && denied(parsed.path)) {
      withoutBytes("denied_path")
      continue
    }
    const known = blobs.get(sha256)
    if (known !== undefined) {
      events.push({ ...parsed, seq, bytes: known })
      continue
    }
    const size = await lstat(path.join(input.source, READS_BLOBS_DIRNAME, sha256)).then(
      (stats) => (stats.isFile() ? Number(stats.size) : undefined),
      () => undefined,
    )
    if (size === undefined) {
      withoutBytes("bytes_missing")
      continue
    }
    if (blobs.size >= limits.maxFiles) {
      withoutBytes("too_many_files")
      continue
    }
    blobs.set(sha256, size)
    totalBytes += size
    events.push({ ...parsed, seq, bytes: size })
  }
  const gaps = events.flatMap((event) => (event.gap ? [event.gap] : []))
  const meta = {
    format: "agent-duel-external-reads",
    formatVersion: READS_FORMAT_VERSION,
    side: input.side,
    recorded,
    events,
    unreadableLines: unreadable,
    blobs: blobs.size,
    bytes: totalBytes,
    gapsByReason: countBy(gaps),
    unsupported: READS_UNSUPPORTED,
    engine: input.engine,
    ...(recovery ? { recovered: true, recovery } : {}),
  }
  async function* tar(): AsyncGenerator<Buffer> {
    yield* metaEntry(READS_META_NAME, meta)
    for (const [sha256, size] of blobs) {
      const archived = Buffer.from(`${READS_BLOBS_DIRNAME}/${sha256}`)
      yield* paxEntry([paxRecord("path", archived), ...sizeRecords(size), modeRecord("100644")])
      yield header({ name: asciiName(archived), mode: 0o644, size, type: "0" })
      const hash = createHash("sha256")
      let read = 0
      if (size > 0) {
        for await (const chunk of createReadStream(path.join(input.source, READS_BLOBS_DIRNAME, sha256))) {
          const bytes = chunk as Buffer
          read += bytes.length
          hash.update(bytes)
          yield bytes
        }
      }
      // A blob is named by its content; other bytes under that name are not what the side read.
      if (read !== size || hash.digest("hex") !== sha256) throw new Error("A recorded input does not match its version")
      yield padding(size)
    }
    yield Buffer.alloc(1024)
  }
  const layout: SupplementalLayout = {
    kind: "reads", meta,
    entries: [...blobs].map(([sha256, size]) => ({ path: sha256, absolute: path.join(input.source, READS_BLOBS_DIRNAME, sha256), mode: "100644", kind: "file", size })),
    hashes: new Map([...blobs.keys()].map(sha256 => [sha256, sha256])),
  }
  const staged = await stageSupplemental(input, layout, tar)
  return {
    ...staged,
    diagnostics: {
      recorded,
      events: events.length,
      reads: events.filter((event) => event.event === "read").length,
      attachments: events.filter((event) => event.event === "attachment").length,
      blobs: blobs.size,
      totalBytes,
      gaps: gaps.length,
      gapsByReason: meta.gapsByReason,
      ...(recovery
        ? {
            recovered: true,
            recoveredInputs: events.filter((event) => event.event === "recovered").length,
            outcomes: events.filter((event) => event.event === "outcome").length,
          }
        : {}),
    },
    exportMs: Math.round(performance.now() - started),
  }
}

export * as SnapshotInputsArchive from "./inputs-archive"
