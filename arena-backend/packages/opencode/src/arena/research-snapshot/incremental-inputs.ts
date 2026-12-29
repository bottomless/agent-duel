import { createHash, randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { StringDecoder } from "node:string_decoder"
import { z } from "zod"
import { header, padding, paxEntry, paxRecord, zstdCompressor } from "./archive"
import {
  FROZEN_TREE_DIRNAME,
  INPUTS_DIGEST_NAME,
  INPUTS_META_NAME,
  metaEntry,
  READS_BLOBS_DIRNAME,
  READS_META_NAME,
  readArchive,
  safeRelativePath,
  sizeRecords,
  writeArchive,
  zstdChunks,
  type ArchiveEntry,
  type SupplementalEncoder,
  type SupplementalLayout,
} from "./inputs-archive"
import type { SnapshotJob } from "./jobs"
import { deniedPathMatcher, withLocalDeniedPaths, type EffectiveLimits } from "./policy"
import type { IncrementalCandidate } from "./transfer"

/**
 * Incremental transport for the staged inputs and the external reads. The logical artifact stays
 * format 1 (`inputs-archive.ts`); this module only decides how its bytes travel. A delta holds the
 * artifact's metadata and layout in full and, of its file contents, only the ones no earlier object
 * in the same account, desktop source, project and chat already holds. The control plane rebuilds the format 1 archive from the delta
 * and the objects it names.
 *
 * Inputs delta, format 1: the same container as the artifacts (pax tar, zstd). Its entries, in order:
 *
 * - `agent-duel-inputs-delta.json`: the kind, the dependencies (`id`, `kind`, `sha256`, `depth`) and
 *   what the logical archive must be (`metaSha256`, `contentDigest` for staged inputs, counts).
 * - `logical/meta`: the logical archive's first entry, byte for byte.
 * - `logical/trailer`: staged inputs only, the logical archive's content digest entry, byte for byte.
 * - `entries/<000000…>`: the logical archive's entries in order, one line each, cut into chunks of
 *   whole lines. `d <mode> <JSON path>`, `l <mode> <JSON [path, target]>` or
 *   `f <sha256> <size> <mode> <JSON path>`. Paths are archive paths (`ignored/…`, `blobs/…`). A path
 *   that is gone since an earlier capture is not listed; nothing else marks a deletion.
 * - `sources/<000000…>`: one line per distinct content taken from a dependency,
 *   `<sha256> <dependency index> <JSON path of a file entry in that dependency's archive>`. The token `@sha256` requests lookup by digest.
 * - `objects/<sha256>`: every other distinct non-empty content, once, in the order first used.
 *
 * Content is matched by SHA-256 alone, so a renamed file, a file read by both sides and a blob that
 * was a staged file before all travel once. Modes, link targets and the metadata's timestamps are
 * the logical archive's own.
 *
 * The local catalog under `<cacheDirectory>/inputs/<scope>` remembers what each uploaded object
 * holds: `objects/<object ID>.json` points at `indexes/<SHA-256 of the full archive>.idx`, the
 * archive's entry lines. The scope is a digest of the job's partition, account and control plane,
 * so nothing here is ever matched against another account's objects. The catalog is a cache: any
 * part of it may be missing, and then the full archive is sent.
 */
export const INPUTS_DELTA_FORMAT_VERSION = 1
export const INPUTS_DELTA_META_NAME = "agent-duel-inputs-delta.json"
/** The most object IDs `knownInputs` offers, which is the most the control plane takes. */
export const MAX_KNOWN_INPUTS = 128
export const CONTENT_INDEX_PAGE_SIZE = 256
/** The most earlier objects one delta names. */
export const MAX_DELTA_DEPENDENCIES = 8

const LOGICAL_META_NAME = "logical/meta"
const LOGICAL_TRAILER_NAME = "logical/trailer"
const ENTRIES_PREFIX = "entries/"
const SOURCES_PREFIX = "sources/"
const OBJECTS_PREFIX = "objects/"
const INPUTS_PREFIX = `${FROZEN_TREE_DIRNAME}/`
const BLOBS_PREFIX = `${READS_BLOBS_DIRNAME}/`
const SHA256_HEX = /^[0-9a-f]{64}$/
const FILE_LINE = 0x66
/** The control plane refuses an object deeper than this; a delta is one deeper than its deepest dependency. */
const MAX_RESULT_DEPTH = 16
/** Above these the archive is sent whole. The control plane's reader has the same ceilings. */
const MAX_INDEX_ENTRIES = 500_000
const MAX_LOGICAL_BYTES = 64 * 1024 ** 3
const MAX_TRAILER_BYTES = 64 * 1024
const TABLE_CHUNK_BYTES = 1024 * 1024
/** A delta must be this much smaller than the full archive, and a dependency must carry this much. */
const LOGICAL_INDEX_TAG = "frozen-inputs-index-v1\0"
const STRAY_FILE_MS = 60 * 60_000

/** What bounds the catalog on disk. */
export interface CatalogBounds {
  /** Remembered objects. No more than `knownInputs` can offer. */
  readonly maxObjects: number
  /** Bytes of all index files together. */
  readonly maxIndexBytes: number
  /** A remembered object older than this is dropped, used or not. */
  readonly maxAgeMs: number
  /** How long the index of an archive that was scanned and never remembered is kept. */
  readonly scanTtlMs: number
  readonly maxScans: number
}

export const DEFAULT_CATALOG_BOUNDS: CatalogBounds = {
  maxObjects: MAX_KNOWN_INPUTS,
  maxIndexBytes: 128 * 1024 * 1024,
  maxAgeMs: 30 * 24 * 60 * 60_000,
  scanTtlMs: 7 * 24 * 60 * 60_000,
  maxScans: 4,
}

type SupplementalKind = "inputs" | "reads"

const sha256Schema = z.string().regex(SHA256_HEX)
const kindSchema = z.enum(["inputs", "reads"])

/** What `indexes/<sha256>.json` says about the archive `indexes/<sha256>.idx` lists. */
const indexHeaderSchema = z.object({
  format: z.literal("agent-duel-inputs-index"),
  version: z.literal(1),
  kind: kindSchema,
  /** The SHA-256 and size of the full format 1 archive. */
  sha256: sha256Schema,
  bytes: z.number().int().nonnegative(),
  metaSha256: sha256Schema,
  metaBytes: z.number().int().nonnegative(),
  /** Staged inputs: the content digest entry, base64. */
  trailer: z.string().nullable(),
  contentDigest: sha256Schema.nullable(),
  entries: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  /** The sizes of all file entries together. */
  contentBytes: z.number().int().nonnegative(),
})
type IndexHeader = z.infer<typeof indexHeaderSchema>

const recordSchema = z.object({
  version: z.literal(1),
  scope: z.string(),
  objectID: sha256Schema,
  kind: kindSchema,
  turnID: z.string(),
  chatID: z.string(),
  side: z.enum(["a", "b"]).nullable(),
  /** The index of the object's logical content: the SHA-256 of its full archive. */
  index: sha256Schema,
  /** The SHA-256 of the bytes the control plane stores for the object: a delta's when one was sent. */
  storedSha256: sha256Schema.nullable(),
  contentBytes: z.number().int().nonnegative(),
  rememberedAt: z.number(),
  usedAt: z.number(),
})
type CatalogRecord = z.infer<typeof recordSchema>

/** The archive cannot travel as a delta, or cannot be indexed. Never a reason to fail its job. */
class NotIndexable extends Error {}

function supplemental(job: Pick<SnapshotJob, "kind">): SupplementalKind | undefined {
  return job.kind === "inputs" || job.kind === "reads" ? job.kind : undefined
}

interface Catalog {
  readonly scope: string
  readonly objects: string
  readonly indexes: string
  readonly bounds: CatalogBounds
  readonly now: number
}

function catalogOf(input: {
  readonly job: Pick<SnapshotJob, "partition" | "accountID" | "destination">
  readonly cacheDirectory: string
  readonly bounds?: Partial<CatalogBounds> | undefined
  readonly now?: (() => number) | undefined
}): Catalog {
  const { partition, accountID, destination } = input.job
  const scope = createHash("sha256").update(JSON.stringify([partition, accountID, destination])).digest("hex").slice(0, 32)
  const root = path.join(input.cacheDirectory, "inputs", scope)
  return {
    scope,
    objects: path.join(root, "objects"),
    indexes: path.join(root, "indexes"),
    bounds: { ...DEFAULT_CATALOG_BOUNDS, ...input.bounds },
    now: (input.now ?? Date.now)(),
  }
}

function report(what: string, error: unknown) {
  console.warn(`[arena-research-snapshot] Incremental inputs: ${what}`, error instanceof Error ? error.message : error)
}

async function readJSON(file: string): Promise<unknown> {
  const text = await readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function writeJSON(file: string, value: unknown) {
  const partial = `${file}.${randomUUID()}.partial`
  try {
    await writeFile(partial, `${JSON.stringify(value)}\n`, { flag: "wx" })
    await rename(partial, file)
  } finally {
    await rm(partial, { force: true })
  }
}

async function fileIdentity(file: string) {
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of createReadStream(file)) {
    const piece = chunk as Buffer
    hash.update(piece)
    bytes += piece.length
  }
  return { sha256: hash.digest("hex"), bytes }
}

/** The text of a path or link target, which this format holds only as UTF-8. */
function textOf(bytes: Buffer) {
  const text = bytes.toString("utf8")
  if (text.includes("�") || !Buffer.from(text, "utf8").equals(bytes)) throw new NotIndexable("a path or a link target is not UTF-8")
  return text
}

function modeLetter(mode: string | undefined) {
  if (!mode || !/^[0-7]{5,6}$/.test(mode)) return undefined
  const type = Number.parseInt(mode, 8) & 0o170000
  if (type === 0o040000) return "d"
  if (type === 0o120000) return "l"
  return type === 0o100000 ? "f" : undefined
}

async function hashBody(entry: ArchiveEntry) {
  const hash = createHash("sha256")
  let bytes = 0
  for await (const chunk of entry.body) {
    hash.update(chunk)
    bytes += chunk.length
  }
  if (bytes !== entry.size) throw new NotIndexable("the archive is truncated")
  return hash.digest("hex")
}

function fileLine(line: string) {
  const sizeEnd = line.indexOf(" ", 67)
  const modeEnd = line.indexOf(" ", sizeEnd + 1)
  return {
    sha256: line.slice(2, 66),
    size: Number(line.slice(67, sizeEnd)),
    mode: line.slice(sizeEnd + 1, modeEnd),
    path: JSON.parse(line.slice(modeEnd + 1)) as string,
  }
}

async function* indexLines(indexes: string, sha256: string): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8")
  let tail = ""
  for await (const chunk of zstdChunks(path.join(indexes, `${sha256}.idx`))) {
    const parts = (tail + decoder.write(chunk)).split("\n")
    tail = parts.pop() ?? ""
    yield* parts
  }
  if (tail + decoder.end()) throw new Error("An input index ends inside a line")
}

async function readHeader(indexes: string, sha256: string) {
  const parsed = indexHeaderSchema.safeParse(await readJSON(path.join(indexes, `${sha256}.json`)))
  if (!parsed.success || parsed.data.sha256 !== sha256) return undefined
  const listed = await stat(path.join(indexes, `${sha256}.idx`)).then(
    (info) => info.isFile(),
    () => false,
  )
  return listed ? parsed.data : undefined
}

/**
 * Reads the full archive once and writes its index. Every check the control plane's reader makes of
 * a format 1 archive that can be made here is made: the staged inputs' content digest is recomputed,
 * and every blob of the external reads is hashed against its name. An archive that fails one, holds
 * a path this format cannot name, or is too large to index throws `NotIndexable`.
 */
async function buildIndex(kind: SupplementalKind, fullPath: string, identity: { sha256: string; bytes: number }, indexes: string) {
  await mkdir(indexes, { recursive: true })
  const target = path.join(indexes, `${identity.sha256}.idx`)
  const partial = `${target}.${randomUUID()}.partial`
  const totals = { metaSha256: "", metaBytes: 0, trailer: null as string | null, contentDigest: null as string | null, entries: 0, files: 0, contentBytes: 0 }
  async function* lines(): AsyncGenerator<Buffer> {
    const digest = createHash("sha256")
    const blobs = new Set<string>()
    let batch = ""
    let state: "meta" | "entries" | "closed" = "meta"
    for await (const entry of readArchive(fullPath)) {
      const name = textOf(entry.path)
      if (state === "meta") {
        if (name !== (kind === "inputs" ? INPUTS_META_NAME : READS_META_NAME) || entry.type !== "0") {
          throw new NotIndexable("the archive does not start with its metadata")
        }
        totals.metaSha256 = await hashBody(entry)
        totals.metaBytes = entry.size
        state = "entries"
        continue
      }
      if (state === "closed") throw new NotIndexable("an entry follows the content digest")
      if (kind === "inputs" && name === INPUTS_DIGEST_NAME) {
        if (entry.size > MAX_TRAILER_BYTES) throw new NotIndexable("the content digest entry is too large")
        const parts: Buffer[] = []
        for await (const chunk of entry.body) parts.push(chunk)
        const body = Buffer.concat(parts)
        const computed = digest.digest("hex")
        const recorded = z.object({ contentDigest: z.string() }).safeParse(await Promise.resolve(body.toString("utf8")).then(JSON.parse, () => undefined))
        if (!recorded.success || recorded.data.contentDigest !== computed) throw new NotIndexable("the staged inputs do not match their content digest")
        totals.trailer = body.toString("base64")
        totals.contentDigest = computed
        state = "closed"
        continue
      }
      totals.entries++
      if (totals.entries > MAX_INDEX_ENTRIES) throw new NotIndexable("the archive has too many entries to index")
      const letter = modeLetter(entry.mode)
      const typed = entry.type === "5" ? "d" : entry.type === "2" ? "l" : entry.type === "0" ? "f" : undefined
      if (!letter || letter !== typed) throw new NotIndexable("an entry's type does not match its mode")
      const mode = entry.mode ?? ""
      if (kind === "reads") {
        const sha256 = name.startsWith(BLOBS_PREFIX) ? name.slice(BLOBS_PREFIX.length) : ""
        if (letter !== "f" || !SHA256_HEX.test(sha256) || blobs.has(sha256)) throw new NotIndexable("the external reads hold an unexpected entry")
        if ((await hashBody(entry)) !== sha256) throw new NotIndexable("a recorded input does not match its version")
        blobs.add(sha256)
        totals.files++
        totals.contentBytes += entry.size
        batch += `f ${sha256} ${entry.size} ${mode} ${JSON.stringify(name)}\n`
      } else {
        const relative = name.startsWith(INPUTS_PREFIX) ? name.slice(INPUTS_PREFIX.length) : ""
        if (!safeRelativePath(relative)) throw new NotIndexable("the staged inputs hold an unsafe path")
        // The content digest's line for the entry, as `exportInputsArchive` writes it.
        const digested = (content: string) =>
          digest.update(Buffer.concat([Buffer.from(`${letter} ${mode} ${relative}`), Buffer.from([0]), Buffer.from(`${content}\n`)]))
        if (letter === "d") {
          digested("")
          batch += `d ${mode} ${JSON.stringify(name)}\n`
        } else if (letter === "l") {
          if (!entry.link) throw new NotIndexable("a symlink has no target")
          digested(createHash("sha256").update(entry.link).digest("hex"))
          batch += `l ${mode} ${JSON.stringify([name, textOf(entry.link)])}\n`
        } else {
          const sha256 = await hashBody(entry)
          digested(sha256)
          totals.files++
          totals.contentBytes += entry.size
          batch += `f ${sha256} ${entry.size} ${mode} ${JSON.stringify(name)}\n`
        }
      }
      if (batch.length >= 64 * 1024) {
        yield Buffer.from(batch)
        batch = ""
      }
    }
    if (state === "meta" || (kind === "inputs" && state !== "closed")) throw new NotIndexable("the archive is incomplete")
    if (batch) yield Buffer.from(batch)
  }
  try {
    await rm(partial, { force: true })
    await pipeline(lines(), zstdCompressor(), createWriteStream(partial, { flags: "wx" }))
    await rename(partial, target)
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    throw error
  }
  const built: IndexHeader = { format: "agent-duel-inputs-index", version: 1, kind, sha256: identity.sha256, bytes: identity.bytes, ...totals }
  // The header is written last: an index without one is not complete.
  await writeJSON(path.join(indexes, `${identity.sha256}.json`), built)
  return built
}

/** The index of the archive at `fullPath`, keyed by the SHA-256 of its bytes; built when the catalog has none. */
async function scanOf(catalog: Catalog, kind: SupplementalKind, fullPath: string) {
  const identity = await fileIdentity(fullPath)
  const known = await readHeader(catalog.indexes, identity.sha256)
  if (known && known.kind === kind && known.bytes === identity.bytes) return known
  return buildIndex(kind, fullPath, identity, catalog.indexes)
}

/** Every distinct non-empty file content of the archive, with its size. */
async function distinctContents(indexes: string, scan: IndexHeader) {
  const needed = new Map<string, number>()
  if (scan.files === 0) return needed
  for await (const line of indexLines(indexes, scan.sha256)) {
    if (line.charCodeAt(0) !== FILE_LINE) continue
    const size = Number(line.slice(67, line.indexOf(" ", 67)))
    if (size > 0) needed.set(line.slice(2, 66), size)
  }
  return needed
}

/** The bytes of `needed` that the remembered object holds. */
async function coverage(indexes: string, record: CatalogRecord, scan: IndexHeader, needed: ReadonlyMap<string, number>, total: number) {
  if (record.index === scan.sha256) return total
  if (record.contentBytes === 0) return 0
  const counted = new Set<string>()
  let covered = 0
  for await (const line of indexLines(indexes, record.index)) {
    if (line.charCodeAt(0) !== FILE_LINE) continue
    const sha256 = line.slice(2, 66)
    const size = needed.get(sha256)
    if (size === undefined || counted.has(sha256)) continue
    counted.add(sha256)
    covered += size
  }
  return covered
}

async function readRecord(file: string, scope: string) {
  const parsed = recordSchema.safeParse(await readJSON(file))
  return parsed.success && parsed.data.scope === scope ? parsed.data : undefined
}

function ownSlot(job: Pick<SnapshotJob, "turnID" | "kind" | "side">, other: { readonly turnID: string; readonly kind: string; readonly side?: "a" | "b" | null | undefined }) {
  return other.turnID === job.turnID && other.kind === job.kind && (other.side ?? null) === job.side
}

/**
 * Brings the catalog within its bounds and returns the records it keeps, most recently used first.
 * A record goes when it is too old, when its index is gone, or when the catalog holds too many or
 * too many bytes: the least recently used first. An index no record names is a scan; the newest few
 * stay while they are fresh and fit.
 */
async function sweep(catalog: Catalog) {
  const { bounds, now } = catalog
  const stored = new Map<string, { bytes: number; parts: number; modified: number }>()
  const strays: string[] = []
  for (const name of await readdir(catalog.indexes).catch(() => [] as string[])) {
    const file = path.join(catalog.indexes, name)
    const info = await stat(file).catch(() => undefined)
    if (!info) continue
    const match = /^([0-9a-f]{64})\.(?:idx|json)$/.exec(name)
    if (!match) {
      if (now - info.mtimeMs > STRAY_FILE_MS) strays.push(file)
      continue
    }
    const seen = stored.get(match[1]!) ?? { bytes: 0, parts: 0, modified: 0 }
    stored.set(match[1]!, { bytes: seen.bytes + info.size, parts: seen.parts + 1, modified: Math.max(seen.modified, info.mtimeMs) })
  }
  const records: CatalogRecord[] = []
  for (const name of await readdir(catalog.objects).catch(() => [] as string[])) {
    const file = path.join(catalog.objects, name)
    if (!name.endsWith(".json")) {
      const info = await stat(file).catch(() => undefined)
      if (info && now - info.mtimeMs > STRAY_FILE_MS) strays.push(file)
      continue
    }
    const record = await readRecord(file, catalog.scope)
    const usable = record && `${record.objectID}.json` === name && stored.get(record.index)?.parts === 2 && now - record.rememberedAt <= bounds.maxAgeMs
    if (record && usable) records.push(record)
    else strays.push(file)
  }
  records.sort((left, right) => right.usedAt - left.usedAt || right.rememberedAt - left.rememberedAt)
  const kept: CatalogRecord[] = []
  const referenced = new Set<string>()
  let budget = bounds.maxIndexBytes
  for (const record of records) {
    const cost = referenced.has(record.index) ? 0 : (stored.get(record.index)?.bytes ?? 0)
    if (kept.length >= bounds.maxObjects || cost > budget) {
      strays.push(path.join(catalog.objects, `${record.objectID}.json`))
      continue
    }
    budget -= cost
    referenced.add(record.index)
    kept.push(record)
  }
  const scans = [...stored].filter(([sha256]) => !referenced.has(sha256)).sort((left, right) => right[1].modified - left[1].modified)
  let scansKept = 0
  for (const [sha256, index] of scans) {
    const fresh = now - index.modified <= bounds.scanTtlMs
    if (index.parts === 2 && fresh && scansKept < bounds.maxScans && index.bytes <= budget) {
      scansKept++
      budget -= index.bytes
      continue
    }
    // An index with one file is being written or was abandoned; only an old one is abandoned.
    if (index.parts < 2 && now - index.modified <= STRAY_FILE_MS) continue
    strays.push(path.join(catalog.indexes, `${sha256}.idx`), path.join(catalog.indexes, `${sha256}.json`))
  }
  for (const file of strays) await rm(file, { recursive: true, force: true }).catch(() => undefined)
  return kept
}

/**
 * The IDs of remembered objects that hold some of this archive's file contents, the ones that hold
 * the most first, at most 128. The collector asks the control plane which of them it may still
 * depend on. Only objects of the job's own account and control plane are ever listed. Never throws:
 * with no usable catalog it returns none.
 */
export async function knownInputs(input: {
  readonly job: SnapshotJob
  readonly fullPath: string
  readonly cacheDirectory: string
  readonly bounds?: Partial<CatalogBounds>
  readonly now?: () => number
}): Promise<string[]> {
  const kind = supplemental(input.job)
  if (!kind) return []
  try {
    const catalog = catalogOf(input)
    const records = (await sweep(catalog)).filter((record) => !ownSlot(input.job, record))
    if (records.length === 0) return []
    const scan = await scanOf(catalog, kind, input.fullPath)
    const needed = await distinctContents(catalog.indexes, scan)
    const total = [...needed.values()].reduce((sum, size) => sum + size, 0)
    if (total === 0) return []
    const ranked: { readonly record: CatalogRecord; readonly covered: number }[] = []
    for (const record of records) {
      const covered = await coverage(catalog.indexes, record, scan, needed, total).catch(() => 0)
      if (covered > 0) ranked.push({ record, covered })
    }
    ranked.sort((left, right) => right.covered - left.covered || right.record.rememberedAt - left.record.rememberedAt)
    return ranked.slice(0, MAX_KNOWN_INPUTS).map(({ record }) => record.objectID)
  } catch (error) {
    report("no earlier object is offered", error)
    return []
  }
}

interface Donor {
  readonly candidate: IncrementalCandidate
  readonly record: CatalogRecord
}

/** The candidates the control plane confirmed that the catalog can vouch for. */
async function usableDonors(catalog: Catalog, job: SnapshotJob, candidates: readonly IncrementalCandidate[]) {
  const donors: Donor[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.kind !== "inputs" && candidate.kind !== "reads") continue
    if (!SHA256_HEX.test(candidate.id) || seen.has(candidate.id) || candidate.depth >= MAX_RESULT_DEPTH) continue
    seen.add(candidate.id)
    // The control plane lists the job's own slot so a retry finds its object. This upload replaces it; it is no parent.
    if (ownSlot(job, candidate)) continue
    const record = await readRecord(path.join(catalog.objects, `${candidate.id}.json`), catalog.scope)
    if (!record || record.objectID !== candidate.id) continue
    // The ID alone is not trusted: the object must be the capture, and the bytes, this machine remembered.
    if (record.kind !== candidate.kind || record.turnID !== candidate.turnID || record.chatID !== candidate.chatID) continue
    if (record.side !== (candidate.side ?? null)) continue
    if (record.storedSha256 !== null && record.storedSha256 !== candidate.sha256) continue
    if (!(await readHeader(catalog.indexes, record.index))) continue
    donors.push({ candidate, record })
  }
  return donors
}

/** The collector's own record of the archive agrees with what was read from it. */
function agrees(kind: SupplementalKind, scan: IndexHeader, fullMeta: Record<string, unknown>) {
  if (kind === "inputs") return typeof fullMeta.contentDigest !== "string" || fullMeta.contentDigest === scan.contentDigest
  return typeof fullMeta.blobs !== "number" || fullMeta.blobs === scan.entries
}

async function* table(prefix: string, lines: AsyncIterable<string> | Iterable<string>): AsyncGenerator<Buffer> {
  let batch: string[] = []
  let size = 0
  let sequence = 0
  const chunk = () => {
    const body = Buffer.from(batch.join(""))
    const name = Buffer.from(`${prefix}${String(sequence++).padStart(6, "0")}`)
    batch = []
    size = 0
    return [header({ name, mode: 0o644, size: body.length, type: "0" }), body, padding(body.length)]
  }
  for await (const line of lines) {
    batch.push(`${line}\n`)
    size += line.length + 1
    if (size >= TABLE_CHUNK_BYTES) yield* chunk()
  }
  if (batch.length > 0) yield* chunk()
}

async function writeDelta(input: {
  readonly archive: AsyncGenerator<ArchiveEntry>
  readonly scan: IndexHeader
  readonly indexes: string
  readonly manifest: Record<string, unknown>
  readonly sources: ReadonlyMap<string, { readonly dependency: number; readonly path: string }>
  /** The contents no dependency holds. */
  readonly objects: ReadonlySet<string>
  readonly output: string
  readonly limit: number
}) {
  const { scan, archive } = input
  const changed = () => new NotIndexable("the staged archive changed while its delta was written")
  async function* tar(): AsyncGenerator<Buffer> {
    yield* metaEntry(INPUTS_DELTA_META_NAME, input.manifest)
    const first = await archive.next()
    if (first.done || first.value.size !== scan.metaBytes) throw changed()
    yield header({ name: Buffer.from(LOGICAL_META_NAME), mode: 0o644, size: scan.metaBytes, type: "0" })
    const metaHash = createHash("sha256")
    for await (const chunk of first.value.body) {
      metaHash.update(chunk)
      yield chunk
    }
    if (metaHash.digest("hex") !== scan.metaSha256) throw changed()
    yield padding(scan.metaBytes)
    if (scan.trailer !== null) {
      const body = Buffer.from(scan.trailer, "base64")
      yield header({ name: Buffer.from(LOGICAL_TRAILER_NAME), mode: 0o644, size: body.length, type: "0" })
      yield body
      yield padding(body.length)
    }
    yield* table(ENTRIES_PREFIX, indexLines(input.indexes, scan.sha256))
    yield* table(
      SOURCES_PREFIX,
      [...input.sources].map(([sha256, source]) => `${sha256} ${source.dependency} ${JSON.stringify(source.path)}`),
    )
    // The archive's entries after its metadata are the index's lines, in the same order.
    const left = new Set(input.objects)
    const lines = indexLines(input.indexes, scan.sha256)
    try {
      while (left.size > 0) {
        const next = await archive.next()
        const line = await lines.next()
        if (next.done || line.done) throw changed()
        if (line.value.charCodeAt(0) !== FILE_LINE) continue
        const sha256 = line.value.slice(2, 66)
        if (!left.has(sha256)) continue
        const entry = next.value
        const expected = fileLine(line.value)
        if (entry.path.toString("utf8") !== expected.path || entry.size !== expected.size) throw changed()
        left.delete(sha256)
        const name = Buffer.from(`${OBJECTS_PREFIX}${sha256}`)
        if (sizeRecords(entry.size).length > 0) yield* paxEntry([paxRecord("path", name), ...sizeRecords(entry.size)])
        yield header({ name, mode: 0o644, size: entry.size, type: "0" })
        const hash = createHash("sha256")
        let read = 0
        for await (const chunk of entry.body) {
          hash.update(chunk)
          read += chunk.length
          yield chunk
        }
        if (read !== entry.size || hash.digest("hex") !== sha256) throw changed()
        yield padding(entry.size)
      }
    } finally {
      await lines.return(undefined)
    }
    yield Buffer.alloc(1024)
  }
  try {
    return await writeArchive(tar(), input.output, input.limit)
  } finally {
    await archive.return(undefined)
  }
}

/**
 * Writes the staged full archive at `fullPath` as a delta against earlier objects, to `output`.
 * `candidates` are the objects the control plane confirmed; one is used only when the catalog
 * remembers it as the same capture with the same stored bytes, and only for a content whose path in
 * that object the current policy still allows. Returns the dependencies in the delta's order, with
 * the delta's size and SHA-256, or undefined when the full archive should be sent: nothing to
 * reuse, a saving too small, or any failure. `output` exists only when a delta is returned.
 */
export async function makeInputsDelta(input: {
  readonly job: SnapshotJob
  /** The job's staged metadata: the diagnostics the full archive was recorded with. */
  readonly fullMeta: Record<string, unknown>
  readonly output: string
  readonly donorScope?: SnapshotJob
  readonly candidates: readonly IncrementalCandidate[]
  readonly findContents?: (hashes: string[]) => Promise<{ matches: { sha256: string; candidate: IncrementalCandidate }[] }>
  readonly limits: EffectiveLimits
  readonly cacheDirectory: string
  readonly bounds?: Partial<CatalogBounds>
  readonly now?: () => number
} & (
  | { fullPath: string; frozen?: undefined }
  | { frozen: { layout: SupplementalLayout; scan: IndexHeader; verifyHints?: () => Promise<boolean> }; fullPath?: undefined }
)): Promise<{ dependencies: string[]; bytes: number; sha256: string } | undefined> {
  const kind = supplemental(input.job)
  if (!kind) return undefined
  try {
    await rm(input.output, { force: true })
    const catalog = catalogOf(input.donorScope ? { ...input, job: input.donorScope } : input)
    const donors = await usableDonors(catalog, input.job, input.candidates)
    if (donors.length === 0 && !input.findContents) return undefined
    const scan = input.frozen ? input.frozen.scan : await scanOf(catalog, kind, input.fullPath)
    if (scan.contentBytes > MAX_LOGICAL_BYTES || !agrees(kind, scan, input.fullMeta)) return undefined
    const needed = await distinctContents(catalog.indexes, scan)
    const total = [...needed.values()].reduce((sum, size) => sum + size, 0)
    if (total === 0 && !input.donorScope) return undefined

    const ranked: (Donor & { readonly covered: number })[] = []
    for (const donor of donors) {
      const covered = await coverage(catalog.indexes, donor.record, scan, needed, total).catch(() => 0)
      if (covered > 0) ranked.push({ ...donor, covered })
    }
    ranked.sort(
      (left, right) =>
        right.covered - left.covered || left.candidate.depth - right.candidate.depth || right.record.rememberedAt - left.record.rememberedAt,
    )
    // A content is taken from an earlier object only under a path the current policy allows there,
    // so nothing the policy has excluded since is reached through a parent.
    const denied = deniedPathMatcher(withLocalDeniedPaths(input.limits).deniedPaths)
    const sources = new Map<string, { readonly dependency: number; readonly path: string }>()
    const chosen: Donor[] = []
    let reusedBytes = 0
    for (const donor of ranked) {
      if (chosen.length >= MAX_DELTA_DEPENDENCIES || sources.size === needed.size) break
      const claims = new Map<string, string>()
      let gain = 0
      for await (const line of indexLines(catalog.indexes, donor.record.index)) {
        if (line.charCodeAt(0) !== FILE_LINE) continue
        const sha256 = line.slice(2, 66)
        const size = needed.get(sha256)
        if (size === undefined || sources.has(sha256) || claims.has(sha256)) continue
        const file = fileLine(line)
        if (file.size !== size) continue
        if (donor.record.kind === "inputs" && denied(file.path.slice(INPUTS_PREFIX.length)) !== undefined) continue
        claims.set(sha256, file.path)
        gain += size
      }
      if (!gain) continue
      const dependency = chosen.push(donor) - 1
      for (const [sha256, source] of claims) sources.set(sha256, { dependency, path: source })
      reusedBytes += gain
    }
    if (input.donorScope && !chosen.length && donors[0]) chosen.push(donors[0])
    const dependencies = chosen.map(({ candidate, record }) => ({ id: candidate.id, kind: record.kind, sha256: candidate.sha256, depth: candidate.depth }))
    const policyDigest = input.fullMeta.policyDigest
    if (input.findContents && typeof policyDigest === "string" && SHA256_HEX.test(policyDigest)) {
      const missing = [...needed.keys()].filter(hash => !sources.has(hash))
      const remote = new Map<string, { candidate: IncrementalCandidate; hashes: string[]; bytes: number }>()
      for (let offset = 0; dependencies.length < MAX_DELTA_DEPENDENCIES && offset < missing.length; offset += CONTENT_INDEX_PAGE_SIZE) {
        const hashes = missing.slice(offset, offset + CONTENT_INDEX_PAGE_SIZE)
        const requested = new Set(hashes)
        // An older or temporarily unavailable control plane can still use the local catalog.
        const answer = await input.findContents(hashes).catch(() => undefined)
        if (!answer) break
        for (const { sha256, candidate } of answer.matches) {
          if (candidate.kind !== "inputs" && candidate.kind !== "reads") continue
          if (candidate.policyDigest !== policyDigest || ownSlot(input.job, candidate) || candidate.depth >= MAX_RESULT_DEPTH) continue
          if (!requested.delete(sha256)) continue
          const donor = remote.get(candidate.id) ?? { candidate, hashes: [], bytes: 0 }
          donor.hashes.push(sha256)
          donor.bytes += needed.get(sha256)!
          remote.set(candidate.id, donor)
        }
      }
      for (const { candidate, hashes, bytes } of [...remote.values()].sort((a, b) => b.bytes - a.bytes)) {
        let dependency = dependencies.findIndex(d => d.id === candidate.id)
        if (dependency === -1) {
          if (dependencies.length >= MAX_DELTA_DEPENDENCIES || (candidate.kind !== "inputs" && candidate.kind !== "reads")) continue
          dependency = dependencies.push({ id: candidate.id, kind: candidate.kind, sha256: candidate.sha256, depth: candidate.depth }) - 1
        }
        for (const hash of hashes) sources.set(hash, { dependency, path: "@sha256" })
        reusedBytes += bytes
      }
    }
    if (dependencies.length === 0) return undefined
    if (input.frozen?.verifyHints && !(await input.frozen.verifyHints())) return undefined

    const objects = new Set<string>()
    let objectBytes = 0
    for (const [sha256, size] of needed) {
      if (sources.has(sha256)) continue
      objects.add(sha256)
      objectBytes += size
    }
    const written = await writeDelta({
      archive: input.frozen ? frozenEntries(input.frozen.layout) : readArchive(input.fullPath),
      scan,
      indexes: catalog.indexes,
      manifest: {
        format: "agent-duel-inputs-delta",
        formatVersion: INPUTS_DELTA_FORMAT_VERSION,
        kind,
        logical: {
          ...(input.frozen ? {} : { sha256: scan.sha256, bytes: scan.bytes }),
          metaSha256: scan.metaSha256,
          metaBytes: scan.metaBytes,
          ...(scan.contentDigest === null ? {} : { contentDigest: scan.contentDigest }),
          entries: scan.entries,
          files: scan.files,
          contentBytes: scan.contentBytes,
        },
        dependencies,
        objects: objects.size,
        objectBytes,
        reused: { contents: sources.size, bytes: reusedBytes },
      },
      sources,
      objects,
      output: input.output,
      // A delta as large as the full archive is of no use; stop writing as soon as it is.
      limit: input.frozen ? input.limits.maxArchiveBytes : Math.min(input.limits.maxArchiveBytes, scan.bytes),
    })
    if (!input.frozen && written.bytes >= scan.bytes) {
      await rm(input.output, { force: true })
      return undefined
    }
    for (const { record } of chosen) {
      await writeJSON(path.join(catalog.objects, `${record.objectID}.json`), { ...record, usedAt: catalog.now } satisfies CatalogRecord).catch(
        () => undefined,
      )
    }
    return { dependencies: dependencies.map(({ id }) => id), bytes: written.bytes, sha256: written.sha256 }
  } catch (error) {
    await rm(input.output, { force: true }).catch(() => undefined)
    report("the full archive is sent", error)
    return undefined
  }
}

/** A lazy entry body is opened only if its bytes must be sent inline in the recipe. */
async function* frozenEntries(layout: SupplementalLayout): AsyncGenerator<ArchiveEntry> {
  const meta = Buffer.from(JSON.stringify(layout.meta) + "\n")
  yield {
    path: Buffer.from(layout.kind === "inputs" ? INPUTS_META_NAME : READS_META_NAME),
    type: "0",
    size: meta.length,
    body: (async function* () {
      yield meta
    })(),
  }
  const prefix = layout.kind === "inputs" ? INPUTS_PREFIX : BLOBS_PREFIX
  for (const entry of layout.entries) {
    async function* body(): AsyncGenerator<Buffer> {
      if (entry.kind === "file" && entry.size) yield* createReadStream(entry.absolute)
    }
    yield {
      path: Buffer.from(prefix + entry.path),
      type: entry.kind === "file" ? "0" : entry.kind === "symlink" ? "2" : "5",
      size: entry.size,
      mode: entry.mode,
      ...(entry.link ? { link: entry.link } : {}),
      body: body(),
    }
  }
}

/** Index the actual retained layout. For full artifacts the tar writer supplies hashes as it
 * streams the files, so their archive does not have to be decompressed again after publication. */
async function indexLayout(catalog: Catalog, layout: SupplementalLayout, full?: { sha256: string; bytes: number }) {
  if (layout.entries.length > MAX_INDEX_ENTRIES || Number(layout.meta.bytes) > MAX_LOGICAL_BYTES) return
  const meta = Buffer.from(JSON.stringify(layout.meta) + "\n")
  const metaSha256 = createHash("sha256").update(meta).digest("hex")
  const logical = createHash("sha256").update(LOGICAL_INDEX_TAG).update(metaSha256)
  const digest = createHash("sha256")
  const lines: string[] = []
  const prefix = layout.kind === "inputs" ? INPUTS_PREFIX : BLOBS_PREFIX
  let files = 0
  let contentBytes = 0
  for (const entry of layout.entries) {
    const name = prefix + entry.path
    const letter = entry.kind === "file" ? "f" : entry.kind === "symlink" ? "l" : "d"
    let hash = ""
    let line: string
    if (entry.kind === "file") {
      files++
      contentBytes += entry.size
      if (contentBytes > MAX_LOGICAL_BYTES) return
      const recorded = layout.hashes.get(entry.path) ?? layout.historicalHints?.get(entry.path)
      if (recorded) hash = recorded
      else {
        const observed = await fileIdentity(entry.absolute)
        if (observed.bytes !== entry.size) throw new NotIndexable("a frozen file changed size")
        hash = observed.sha256
        layout.hashes.set(entry.path, hash)
      }
      line = `f ${hash} ${entry.size} ${entry.mode} ${JSON.stringify(name)}\n`
    } else if (entry.kind === "symlink") {
      hash = createHash("sha256").update(entry.link!).digest("hex")
      line = `l ${entry.mode} ${JSON.stringify([name, textOf(entry.link!)])}\n`
    } else {
      line = `d ${entry.mode} ${JSON.stringify(name)}\n`
    }
    if (layout.kind === "inputs") digest.update(`${letter} ${entry.mode} ${entry.path}\0${hash}\n`)
    logical.update(line)
    lines.push(line)
  }
  const contentDigest = layout.kind === "inputs" ? digest.digest("hex") : null
  const trailer = contentDigest
    ? Buffer.from(JSON.stringify({ contentDigest, entries: lines.length, bytes: contentBytes }) + "\n").toString(
        "base64",
      )
    : null
  const scan: IndexHeader = {
    format: "agent-duel-inputs-index",
    version: 1,
    kind: layout.kind,
    sha256: full?.sha256 ?? logical.digest("hex"),
    bytes: full?.bytes ?? 0,
    metaSha256,
    metaBytes: meta.length,
    trailer,
    contentDigest,
    entries: lines.length,
    files,
    contentBytes,
  }
  await mkdir(catalog.indexes, { recursive: true })
  const target = path.join(catalog.indexes, scan.sha256 + ".idx")
  const partial = target + "." + randomUUID() + ".partial"
  async function* blocks() {
    let block = ""
    for (const line of lines) {
      block += line
      if (block.length > 64 * 1024) {
        yield Buffer.from(block)
        block = ""
      }
    }
    if (block) yield Buffer.from(block)
  }
  try {
    await pipeline(blocks(), zstdCompressor(), createWriteStream(partial, { flags: "wx" }))
    await rename(partial, target)
    await writeJSON(path.join(catalog.indexes, scan.sha256 + ".json"), scan)
  } finally {
    await rm(partial, { force: true })
  }
  return scan
}

export async function knownSupplementalObjects(input: { job: SnapshotJob; cacheDirectory: string }) {
  const records = await sweep(catalogOf(input))
  return records.filter((record) => !ownSlot(input.job, record)).map((record) => record.objectID)
}

export function supplementalEncoder(input: {
  indexProject?: boolean | undefined
  donorScope?: SnapshotJob
  job: SnapshotJob
  output: string
  cacheDirectory: string
  limits: EffectiveLimits
  policyDigest: string
  candidates: readonly IncrementalCandidate[]
  hasContentCatalog?: boolean | undefined
  findContents: NonNullable<Parameters<typeof makeInputsDelta>[0]["findContents"]>
}): SupplementalEncoder {
  const catalog = catalogOf(input.donorScope ? { ...input, job: input.donorScope } : input)
  return {
    requireDelta: !!input.donorScope,
    ...(input.indexProject ? { indexProject: async (layout: SupplementalLayout) => (await indexLayout(catalog, layout).catch(() => undefined))?.sha256 } : {}),
    async delta(layout) {
      if (!input.candidates.length && input.hasContentCatalog === false) return
      let scan = await indexLayout(catalog, layout).catch(() => undefined)
      if (!scan) return
      let stale = false
      // Older frozen directories recorded copy-time digests without a frozen inode identity.
      // Probe those digests first. If there are no donors, the capped full writer is the only
      // consumer of file bytes. Before emitting a recipe verify every unresolved file.
      const verifyHints = async () => {
        for (const entry of layout.entries) {
          if (entry.kind !== "file" || layout.hashes.has(entry.path)) continue
          const observed = await fileIdentity(entry.absolute)
          if (observed.bytes !== entry.size) throw new NotIndexable("a frozen file changed size")
          layout.hashes.set(entry.path, observed.sha256)
          if (observed.sha256 !== layout.historicalHints?.get(entry.path)) stale = true
        }
        return !stale
      }
      const options = { ...input, fullMeta: { policyDigest: input.policyDigest } }
      let encoded = await makeInputsDelta({ ...options, frozen: { layout, scan, verifyHints } })
      if (stale) {
        scan = await indexLayout(catalog, layout).catch(() => undefined)
        if (!scan) return
        encoded = await makeInputsDelta({ ...options, frozen: { layout, scan } })
      }
      if (!encoded) return
      return {
        ...encoded,
        transport: { inputsIndex: scan.sha256 },
        ...(scan.contentDigest ? { contentDigest: scan.contentDigest } : {}),
      }
    },
    async indexFull(layout, stored) {
      await indexLayout(catalog, layout, stored).catch((error) => report("the local index could not be saved", error))
    },
  }
}

/** A staged recipe outlives cache eviction and contains the exact entry table to publish. */
async function readRecipeIndex(catalog: Catalog, job: SnapshotJob, key: string, kind: SupplementalKind) {
  if (!job.stagedPath) return
  const entries = readArchive(job.stagedPath)
  const target = path.join(catalog.indexes, key + ".idx")
  const partial = target + "." + randomUUID() + ".partial"
  await mkdir(catalog.indexes, { recursive: true })
  try {
    const first = await entries.next()
    if (first.done || textOf(first.value.path) !== INPUTS_DELTA_META_NAME || first.value.size > 64 * 1024) return
    const chunks: Buffer[] = []
    for await (const chunk of first.value.body) chunks.push(chunk)
    const manifest = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (manifest.kind !== kind || manifest.format !== "agent-duel-inputs-delta") return
    const scan = indexHeaderSchema.parse({
      ...manifest.logical,
      format: "agent-duel-inputs-index",
      version: 1,
      kind,
      sha256: key,
      bytes: 0,
      trailer: null,
      contentDigest: manifest.logical?.contentDigest ?? null,
    })
    const meta = await entries.next()
    if (
      meta.done ||
      textOf(meta.value.path) !== LOGICAL_META_NAME ||
      meta.value.size !== scan.metaBytes ||
      (await hashBody(meta.value)) !== scan.metaSha256
    )
      return
    const logical = createHash("sha256").update(LOGICAL_INDEX_TAG).update(scan.metaSha256)
    if (kind === "inputs") {
      const trailer = await entries.next()
      if (trailer.done || textOf(trailer.value.path) !== LOGICAL_TRAILER_NAME || trailer.value.size > MAX_TRAILER_BYTES)
        return
      const chunks: Buffer[] = []
      for await (const chunk of trailer.value.body) chunks.push(chunk)
      scan.trailer = Buffer.concat(chunks).toString("base64")
    }
    async function* lines() {
      for await (const entry of entries) {
        if (!textOf(entry.path).startsWith(ENTRIES_PREFIX)) break
        for await (const chunk of entry.body) {
          logical.update(chunk)
          yield chunk
        }
      }
    }
    await pipeline(lines(), zstdCompressor(), createWriteStream(partial, { flags: "wx" }))
    if (logical.digest("hex") !== key) return
    await rename(partial, target)
    await writeJSON(path.join(catalog.indexes, key + ".json"), scan)
    return scan
  } finally {
    await entries.return(undefined)
    await rm(partial, { force: true })
  }
}

/** What the job says it uploaded: the stored bytes, and the full archive they stand for. */
function uploadedPayload(job: SnapshotJob, fullPath: string) {
  const stored = job.stagedSha256 && SHA256_HEX.test(job.stagedSha256) ? job.stagedSha256 : null
  if (!job.stagedPath || !stored) return { stored: null, logical: null, lazy: false }
  const linkedIndex = z.object({ roundInputsIndex: sha256Schema }).safeParse(parseStagedMetadata(job.stagedMeta))
  if (linkedIndex.success) return { stored, logical: linkedIndex.data.roundInputsIndex, lazy: true }
  if (path.resolve(job.stagedPath) === path.resolve(fullPath)) return { stored, logical: stored, lazy: false }
  // A delta was uploaded; the job's metadata names the full archive it was made from.
  const meta = z
    .object({ transport: z.object({ inputsIndex: sha256Schema.optional(), fullSha256: sha256Schema.optional() }) })
    .safeParse(parseStagedMetadata(job.stagedMeta))
  return {
    stored,
    lazy: meta.success && !!meta.data.transport.inputsIndex,
    logical: meta.success ? (meta.data.transport.inputsIndex ?? meta.data.transport.fullSha256 ?? null) : null,
  }
}

async function uploadedIndex(
  catalog: Catalog,
  job: SnapshotJob,
  fullPath: string,
  kind: SupplementalKind,
  uploaded: ReturnType<typeof uploadedPayload>,
) {
  if (uploaded.logical) {
    const cached = await readHeader(catalog.indexes, uploaded.logical)
    if (cached?.kind === kind) return cached
    if (uploaded.lazy) return readRecipeIndex(catalog, job, uploaded.logical, kind)
  }
  const scan = await scanOf(catalog, kind, fullPath)
  if (uploaded.logical && uploaded.logical !== scan.sha256)
    throw new NotIndexable("the staged archive is not the one the job recorded")
  return scan
}

function parseStagedMetadata(text: string | null): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Remembers what the object `objectID` holds, after its upload succeeded: the logical content of
 * the job's full archive, whether the full archive or a delta of it was sent. The next capture can
 * then reuse its contents. When the job uploaded a delta and the full archive is already gone, the
 * index `knownInputs` or `makeInputsDelta` wrote for it is used. An archive that is not the one
 * the job recorded is not remembered. Never throws.
 */
export async function rememberInputs(input: {
  readonly job: SnapshotJob
  readonly fullPath: string
  readonly objectID: string
  readonly cacheDirectory: string
  readonly bounds?: Partial<CatalogBounds>
  readonly now?: () => number
}): Promise<void> {
  const kind = supplemental(input.job)
  if (!kind || !SHA256_HEX.test(input.objectID)) return
  try {
    const catalog = catalogOf(input)
    const uploaded = uploadedPayload(input.job, input.fullPath)
    const scan = await uploadedIndex(catalog, input.job, input.fullPath, kind, uploaded)
    if (!scan) return
    await mkdir(catalog.objects, { recursive: true })
    await writeJSON(path.join(catalog.objects, `${input.objectID}.json`), {
      version: 1,
      scope: catalog.scope,
      objectID: input.objectID,
      kind,
      turnID: input.job.turnID,
      chatID: input.job.chatID,
      side: input.job.side,
      index: scan.sha256,
      storedSha256: uploaded.stored,
      contentBytes: scan.contentBytes,
      rememberedAt: catalog.now,
      usedAt: catalog.now,
    } satisfies CatalogRecord)
    await sweep(catalog)
  } catch (error) {
    report("the uploaded object is not remembered", error)
  }
}

/** Sorted, distinct nonempty file digests for stable, restartable catalog pages. */
export async function uploadedContentHashes(input: { job: SnapshotJob; fullPath: string; cacheDirectory: string }) {
  const kind = supplemental(input.job)
  const uploaded = uploadedPayload(input.job, input.fullPath)
  if (!kind || !uploaded.logical) return []
  const catalog = catalogOf(input)
  const scan = await uploadedIndex(catalog, input.job, input.fullPath, kind, uploaded)
  if (!scan) return []
  return [...(await distinctContents(catalog.indexes, scan)).keys()].sort()
}

/**
 * Drops remembered objects, for the IDs the control plane no longer confirms. Without it a stale
 * object is offered until it is the least recently used or too old. Never throws.
 */
export async function forgetInputs(input: { readonly job: SnapshotJob; readonly objectIDs: readonly string[]; readonly cacheDirectory: string }): Promise<void> {
  if (!supplemental(input.job)) return
  const catalog = catalogOf(input)
  for (const objectID of input.objectIDs) {
    if (SHA256_HEX.test(objectID)) await rm(path.join(catalog.objects, `${objectID}.json`), { force: true }).catch(() => undefined)
  }
}

export * as SnapshotIncrementalInputs from "./incremental-inputs"
