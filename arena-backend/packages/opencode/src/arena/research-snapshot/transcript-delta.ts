import { createHash } from "node:crypto"
import { gunzipSync, gzipSync } from "node:zlib"

const limit = 64 * 1024 * 1024
const block = 32
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")

export function transcriptDelta(parentGzip: Buffer, currentGzip: Uint8Array) {
  const parent = gunzipSync(parentGzip, { maxOutputLength: limit })
  const current = gunzipSync(currentGzip, { maxOutputLength: limit })
  // Index aligned blocks in the winner, then scan this transcript at every offset. Forked
  // sessions may change IDs and insert messages before otherwise identical text.
  const offsets = new Map<bigint, number>()
  for (let pos = 0; pos + block <= parent.length; pos += block) offsets.set(parent.readBigUInt64LE(pos), pos)
  const operations: (string | [number, number])[] = []
  let literal = 0
  for (let pos = 0; pos + block <= current.length;) {
    const match = offsets.get(current.readBigUInt64LE(pos))
    if (match === undefined || !current.subarray(pos, pos + block).equals(parent.subarray(match, match + block))) {
      pos++
      continue
    }
    let start = pos, source = match, end = pos + block
    while (start > literal && source > 0 && current[start - 1] === parent[source - 1]) { start--; source-- }
    while (end < current.length && match + end - pos < parent.length && current[end] === parent[match + end - pos]) end++
    if (start > literal) operations.push(current.toString("base64", literal, start))
    operations.push([source, end - start])
    pos = literal = end
  }
  if (literal < current.length) operations.push(current.toString("base64", literal))
  const data = gzipSync(JSON.stringify(operations))
  return { data, compression: "round-delta-v1", contentHash: hash(data), storedSize: data.length,
    roundTranscript: { parentHash: hash(parent), resultHash: hash(current), bytes: current.length } }
}
