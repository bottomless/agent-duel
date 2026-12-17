import { createHash } from "node:crypto"
import { pipeline } from "node:stream/promises"
import { setImmediate as yieldToEngine } from "node:timers/promises"
import { promisify } from "node:util"
import { createGzip, gunzip } from "node:zlib"

const decompress = promisify(gunzip)
const limit = 64 * 1024 * 1024
const block = 32
const batchBytes = 64 * 1024
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")

function* literals(current: Buffer, start: number, end: number) {
  for (let i = start; i < end; i += batchBytes)
    yield '"' + current.toString("base64", i, Math.min(end, i + batchBytes)) + '"'
}

async function* operations(parent: Buffer, current: Buffer) {
  // Forks can insert messages before shared text. Verify the whole block before emitting a copy.
  const offsets = new Map<number, number>()
  for (let pos = 0; pos + block <= parent.length; pos += block) {
    if (pos % batchBytes === 0) await yieldToEngine()
    const key = parent.readUIntLE(pos, 6)
    if (!offsets.has(key)) offsets.set(key, pos)
  }
  let literal = 0, nextYield = 0
  for (let pos = 0; pos + block <= current.length;) {
    if (pos >= nextYield) {
      await yieldToEngine()
      nextYield = pos + batchBytes
    }
    const match = offsets.get(current.readUIntLE(pos, 6))
    if (match === undefined || !current.subarray(pos, pos + block).equals(parent.subarray(match, match + block))) {
      pos++
      continue
    }
    let start = pos, source = match, end = pos + block
    while (start > literal && source > 0 && current[start - 1] === parent[source - 1]) {
      start--; source--
      if (start % batchBytes === 0) await yieldToEngine()
    }
    while (end < current.length && match + end - pos < parent.length && current[end] === parent[match + end - pos]) {
      if (++end % batchBytes === 0) await yieldToEngine()
    }
    yield* literals(current, literal, start)
    yield JSON.stringify([source, end - start])
    pos = literal = end
  }
  yield* literals(current, literal, current.length)
}

async function* recipe(parent: Buffer, current: Buffer) {
  let batch = "[", first = true
  for await (const operation of operations(parent, current)) {
    batch += (first ? "" : ",") + operation
    first = false
    if (batch.length >= batchBytes) {
      yield batch
      batch = ""
    }
  }
  yield batch + "]"
}

export async function transcriptDelta(parentGzip: Buffer, currentGzip: Uint8Array) {
  const [parent, current] = await Promise.all([
    decompress(parentGzip, { maxOutputLength: limit }), decompress(currentGzip, { maxOutputLength: limit }),
  ])
  const chunks: Buffer[] = []
  await pipeline(recipe(parent, current), createGzip(), async compressed => {
    for await (const chunk of compressed) chunks.push(chunk as Buffer)
  })
  const data = Buffer.concat(chunks)
  return { data, compression: "round-delta-v1", contentHash: hash(data), storedSize: data.length,
    roundTranscript: { parentHash: hash(parent), resultHash: hash(current), bytes: current.length } }
}
