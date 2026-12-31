import { open } from "node:fs/promises"
import path from "node:path"

/**
 * Leaves entries out of a tar without writing another copy of it: databases are large, and the tar
 * is already on disk. Reads headers only, and answers with the byte ranges that stay.
 *
 * Reads what the images' own tars write: ustar, GNU long names and pax records. A header it cannot
 * read throws, so a tar whose names are not all known is never taken for a filtered one.
 */

const BLOCK = 512
/** Far above any real path: a name record this large is not one. */
const MAX_NAME_BYTES = 1024 * 1024

export interface FilteredTar {
  /** Half-open byte ranges of the file, in order. Together they are a complete tar. */
  readonly ranges: readonly { readonly start: number; readonly end: number }[]
  readonly size: number
  /** Files and links left out. A folder is not counted. */
  readonly excluded: number
}

function text(block: Buffer, start: number, length: number) {
  const field = block.subarray(start, start + length)
  const end = field.indexOf(0)
  return (end < 0 ? field : field.subarray(0, end)).toString("utf8")
}

function sizeOf(block: Buffer) {
  // GNU's base-256 form, for sizes past 8 GiB.
  if (block[124]! & 0x80) {
    let value = BigInt(block[124]! & 0x7f)
    for (const byte of block.subarray(125, 136)) value = (value << 8n) | BigInt(byte)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("A tar entry has an invalid size")
    return Number(value)
  }
  const digits = text(block, 124, 12).trim()
  if (!/^[0-7]*$/.test(digits)) throw new Error("A tar entry has an invalid size")
  return digits ? Number.parseInt(digits, 8) : 0
}

function checksumMatches(block: Buffer) {
  let sum = 0
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : block[index]!
  return Number.parseInt(text(block, 148, 8).trim(), 8) === sum
}

function paxRecords(data: Buffer) {
  const records = new Map<string, string>()
  for (let offset = 0; offset < data.length; ) {
    const space = data.indexOf(0x20, offset)
    const length = space < 0 ? Number.NaN : Number(data.subarray(offset, space).toString("latin1"))
    if (!Number.isInteger(length) || length <= space - offset || offset + length > data.length) throw new Error("A tar entry has an invalid pax record")
    const record = data.subarray(space + 1, offset + length - 1)
    const equals = record.indexOf(0x3d)
    if (equals < 0) throw new Error("A tar entry has an invalid pax record")
    records.set(record.subarray(0, equals).toString("utf8"), record.subarray(equals + 1).toString("utf8"))
    offset += length
  }
  return records
}

/** An entry's path relative to the tar's root; empty for the root itself. */
function relative(name: string) {
  const normal = path.posix.normalize(name).replace(/\/+$/, "").replace(/^\/+/, "")
  if (normal === ".." || normal.startsWith("../")) throw new Error("A tar entry leaves its folder")
  return normal === "." ? "" : normal
}

/** The ranges of the tar at `file` that hold no entry `excluded` names, by path relative to its root. */
export async function filterTar(file: string, excluded: (relativePath: string) => boolean): Promise<FilteredTar> {
  const handle = await open(file, "r")
  try {
    const total = (await handle.stat()).size
    const read = async (start: number, length: number) => {
      const buffer = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
        if (!bytesRead) throw new Error("A tar ends inside an entry")
        filled += bytesRead
      }
      return buffer
    }
    const ranges: { start: number; end: number }[] = []
    const keep = (start: number, end: number) => {
      const last = ranges.at(-1)
      if (last?.end === start) last.end = end
      else ranges.push({ start, end })
    }
    const left = new Set<string>()
    let count = 0
    let offset = 0
    /** Where the entry begins, its name and pax records included. */
    let start = 0
    let longName: string | undefined
    let longLink: string | undefined
    let pax = new Map<string, string>()
    while (offset < total) {
      const block = await read(offset, BLOCK)
      if (block.every((byte) => byte === 0)) {
        // The end marker, with whatever padding the tar wrote after it.
        keep(offset, total)
        break
      }
      if (!checksumMatches(block)) throw new Error("A tar entry has an invalid header")
      const type = String.fromCharCode(block[156]!)
      const size = type !== "x" && type !== "g" && pax.has("size") ? Number(pax.get("size")) : sizeOf(block)
      // Links, folders and devices hold no data, whatever size their header names.
      const data = /[1-6]/.test(type) ? 0 : size
      if (!Number.isSafeInteger(data) || data < 0) throw new Error("A tar entry has an invalid size")
      const end = offset + BLOCK + Math.ceil(data / BLOCK) * BLOCK
      if (end > total) throw new Error("A tar ends inside an entry")
      if (type === "x" || type === "L" || type === "K") {
        if (data > MAX_NAME_BYTES) throw new Error("A tar entry has an invalid name")
        const content = await read(offset + BLOCK, data)
        if (type === "x") pax = new Map([...pax, ...paxRecords(content)])
        else if (type === "L") longName = text(content, 0, content.length)
        else longLink = text(content, 0, content.length)
        offset = end
        continue
      }
      // A global header could rename every later entry, and a GNU sparse one is longer than it says.
      if (!/[\0]|[0-7]/.test(type)) throw new Error("A tar holds an entry of an unknown kind")
      const prefix = text(block, 257, 6) === "ustar" ? text(block, 345, 155) : ""
      const plain = text(block, 0, 100)
      const name = relative(pax.get("GNU.sparse.name") ?? pax.get("path") ?? longName ?? (prefix ? `${prefix}/${plain}` : plain))
      // A hard link to a file left out is that file under another name, and would not extract.
      const target = type === "1" ? relative(pax.get("linkpath") ?? longLink ?? text(block, 157, 100)) : undefined
      if (name && (excluded(name) || (target !== undefined && left.has(target)))) {
        left.add(name)
        if (type !== "5") count++
      } else keep(start, end)
      offset = end
      start = end
      longName = undefined
      longLink = undefined
      pax = new Map()
    }
    return { ranges, size: ranges.reduce((sum, range) => sum + range.end - range.start, 0), excluded: count }
  } finally {
    await handle.close()
  }
}
