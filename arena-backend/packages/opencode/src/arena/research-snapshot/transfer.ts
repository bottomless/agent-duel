import { setTimeout as delay } from "node:timers/promises"
import { createHash } from "node:crypto"
import { open, type FileHandle } from "node:fs/promises"
import { z } from "zod"
import { collectionPolicySchema } from "./policy"

/**
 * The hosted control plane's research snapshot route, `POST /api/research/snapshots`. Every call
 * names an `action`. The desktop holds no storage credential: it sends each part's SHA-256 (base64)
 * and gets one presigned URL per multipart part that binds the part's exact size and SHA-256, so
 * storage refuses any other bytes. The route checks the stored parts and decides whether the
 * capture is ready. The `captureID` from `begin` names one upload attempt; a replaced attempt gets
 * `superseded`.
 */

export class SnapshotTransferError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = "SnapshotTransferError"
  }
}

/** A SHA-256 digest in canonical padded base64, as `x-amz-checksum-sha256` carries it. */
const SHA256_BASE64 = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/

export function isChecksumSHA256(value: unknown): value is string {
  return typeof value === "string" && SHA256_BASE64.test(value) && Buffer.from(value, "base64").toString("base64") === value
}

const partSchema = z.object({
  partNumber: z.number().int().positive(),
  etag: z.string().min(1),
  /** Known for parts this desktop uploaded; a resumed upload's parts may come without it. */
  checksumSHA256: z.string().refine(isChecksumSHA256).optional(),
})
export type UploadedPart = z.infer<typeof partSchema>

/** One part to sign: its number and the SHA-256 of its bytes, in base64. */
export interface PartChecksum {
  readonly partNumber: number
  readonly checksumSHA256: string
}

const objectID = z.string().regex(/^[a-f0-9]{64}$/)
const candidateSchema = z.object({
  id: objectID,
  kind: z.enum(["base", "side", "repo", "inputs", "reads"]),
  turnID: z.string(),
  chatID: z.string(),
  side: z.enum(["a", "b"]).optional(),
  tree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
  sha256: objectID,
  depth: z.number().int().nonnegative(),
  policyDigest: objectID.optional(),
})
export type IncrementalCandidate = z.infer<typeof candidateSchema>

const beginSchema = z.object({
  objectID: objectID.optional(),
  captureID: z.string().min(1),
  status: z.enum(["uploading", "ready"]),
  partBytes: z.number().int().positive(),
  parts: z.array(partSchema),
})

const signSchema = z.object({
  urls: z.array(z.object({ partNumber: z.number().int().positive(), url: z.string().url(), bytes: z.number().int().positive() })),
})

/** Reads `length` bytes at `start`, failing if the file is shorter. */
async function readPart(handle: FileHandle, start: number, length: number) {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
    if (bytesRead === 0) throw new Error("Staged snapshot file is shorter than recorded")
    offset += bytesRead
  }
  return buffer
}

function checksumOf(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("base64")
}

const completeSchema = z.object({
  objectID: objectID.optional(),
  status: z.literal("ready"),
  reconstructible: z.boolean().optional(),
})

const slotSchema = z.object({
  status: z.string(), skipReason: z.string().optional(), epoch: z.number().int().positive().optional(),
  baseTree: z.string().optional(),
})
const sidesSchema = z.object({ a: slotSchema, b: slotSchema })
const backfillStatusSchema = z.object({ turns: z.array(z.object({
  turnID: z.string(), state: z.enum(["not_eligible", "deleted", "expired", "missing", "skipped", "partial", "complete"]),
  reason: z.string().optional(), captures: z.object({
    base: slotSchema, repo: slotSchema, inputs: slotSchema, sides: sidesSchema, reads: sidesSchema,
  }).optional(),
})).length(1) })

export interface BackfillStatus {
  readonly status: "eligible" | "deleted" | "expired" | "not_eligible"
  readonly reason?: string | undefined
  readonly captures: readonly (z.infer<typeof slotSchema> & { kind: CaptureIdentity["kind"]; side?: "a" | "b" })[]
}

export interface CaptureIdentity {
  readonly sourceID: string
  readonly turnID: string
  readonly chatID: string
  readonly projectID: string
  /**
   * `inputs`, `environment`, `services` (per turn) and `reads` (per side) go only to a control plane
   * whose policy names their format.
   */
  readonly kind: "base" | "side" | "inputs" | "reads" | "repo" | "environment" | "services"
  readonly side?: "a" | "b"
  readonly formatVersion: number
  readonly baseTree: string
  readonly endTree?: string
  /** The local job's epoch: a side finalized again after a reply sends a higher one. */
  readonly epoch: number
}

export interface TransferOptions {
  readonly url: string
  readonly token: string
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** LocalStack origin for a loopback dev control plane; defaults to `RESEARCH_SNAPSHOT_S3_ENDPOINT`. */
  readonly uploadOrigin?: string
  /** Direct PUTs share the storage slot with daemon transfers that survive an engine restart. */
  readonly storage?: import("./migration-workers").MigrationWorkers
  readonly timeoutMs?: number
  /** The pacer's clock, for tests; defaults to `performance.now`. */
  readonly now?: () => number
  /**
   * Signs each request with the key of the battle it names, for the jobs of a signed-out account.
   * Such a transfer sends its parts itself: the daemon's detached upload needs a session.
   */
  readonly battle?: {
    sign(body: string, turnID: string | undefined, captureID: string | undefined): Record<string, string> | undefined
    observeServerTime(serverTime: unknown): void
  }
}

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"]

/**
 * A bucket's regional virtual-hosted S3 endpoint in the commercial or GovCloud partition, such as
 * `agent-duel-research.s3.us-east-1.amazonaws.com`. Global, dual-stack, FIPS, accelerate and
 * website endpoints, and any other host, do not match.
 */
const REGIONAL_S3_HOST = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.s3\.(?!cn-)(?!.*-iso[a-z]*-)[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.amazonaws\.com$/

function loopback(url: URL) {
  return ["http:", "https:"].includes(url.protocol) && LOOPBACK.includes(url.hostname) && !url.username && !url.password
}

/** A presigned SigV4 URL on a regional AWS S3 bucket endpoint, over HTTPS on the default port. */
function regionalS3Upload(target: URL) {
  return target.protocol === "https:" && target.port === "" && !target.username && !target.password && !target.hash &&
    REGIONAL_S3_HOST.test(target.hostname) && target.pathname.length > 1 &&
    target.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" && target.searchParams.has("X-Amz-Signature")
}

/**
 * Whether the desktop may send file bytes to a URL the control plane signed. The desktop holds no
 * storage setting: by default only a presigned HTTPS URL on a regional AWS S3 bucket endpoint is
 * accepted. When a LocalStack origin (`RESEARCH_SNAPSHOT_S3_ENDPOINT`) is set beside a loopback
 * development control plane, only that exact origin, port included, is accepted instead. A hosted
 * control plane never gets the LocalStack exception.
 */
export function allowedUploadURL(value: string, options: { readonly controlPlane: string; readonly endpoint?: string }) {
  try {
    const target = new URL(value)
    const endpoint = options.endpoint ?? process.env.RESEARCH_SNAPSHOT_S3_ENDPOINT
    if (!endpoint || !loopback(new URL(options.controlPlane))) return regionalS3Upload(target)
    const local = new URL(endpoint)
    return loopback(local) && !target.username && !target.password && target.origin === local.origin
  } catch {
    return false
  }
}

/** Bound the body supplied to the network in small chunks, including the first and final partial chunk. */
export function pacedBody(bytes: Uint8Array, bytesPerMs: number, signal: AbortSignal) {
  let offset = 0
  let next = performance.now()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset === bytes.length) return controller.close()
      const end = Math.min(bytes.length, offset + Math.min(64 * 1024, Math.max(1, Math.ceil(bytesPerMs * 50))))
      next = Math.max(performance.now(), next) + (end - offset) / bytesPerMs
      await delay(Math.max(1, Math.ceil(next - performance.now())), undefined, { signal })
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
    },
  })
}

/** The share of observed link throughput a background part may use. */
export const BACKGROUND_SHARE = 0.35
/** About 2 Mbit/s: the background pace before any part has measured the link. */
export const INITIAL_BACKGROUND_BYTES_PER_MS = 256
/** A link sample older than this may predate a network change; probing then resumes from it. */
export const CAPACITY_TTL_MS = 5 * 60_000
const MIN_SAMPLE_BYTES = 64 * 1024

/** A paced transfer can reveal a slowdown. Only a foreground transfer can measure extra headroom. */
export class UploadPacer {
  private capacity = 0
  private measuredAt = -Infinity
  constructor(private readonly now: () => number = () => performance.now()) {}

  rate() {
    if (!this.capacity) return INITIAL_BACKGROUND_BYTES_PER_MS
    const share = this.capacity * BACKGROUND_SHARE
    return this.now() - this.measuredAt < CAPACITY_TTL_MS ? share : Math.min(share, INITIAL_BACKGROUND_BYTES_PER_MS)
  }

  observe(bytes: number, elapsedMs: number, paced: number) {
    if (bytes < MIN_SAMPLE_BYTES) return
    if (paced && elapsedMs <= (bytes / paced) * 1.25 + 1000) return
    this.capacity = bytes / Math.max(1, elapsedMs)
    this.measuredAt = this.now()
  }
}

export class SnapshotTransfer {
  readonly pacer: UploadPacer
  constructor(private readonly options: TransferOptions) {
    this.pacer = new UploadPacer(options.now)
  }

  /** The battle of each capture this transfer opened, for a battle-signed transfer. */
  private readonly captureTurns = new Map<string, string>()

  private async call<T>(action: string, body: Record<string, unknown>, schema: z.ZodType<T>) {
    const text = JSON.stringify({ action, ...body })
    const battle = this.options.battle
    const captureID = typeof body.captureID === "string" ? body.captureID : undefined
    const turnID = typeof body.turnID === "string" ? body.turnID : captureID && this.captureTurns.get(captureID)
    const signature = battle?.sign(text, turnID || undefined, captureID)
    // No live key: wait as for the network. The owner's session sends the job otherwise.
    if (battle && !signature) throw new SnapshotTransferError(0, "battle_key_missing", "No live battle key")
    const response = await (this.options.fetch ?? fetch)(
      `${this.options.url.replace(/\/$/, "")}/api/research/snapshots`,
      {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json", ...signature },
        body: text,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 120_000),
      },
    )
    const payload = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
    if (!response.ok) {
      const code = typeof payload?.code === "string" ? payload.code : undefined
      const error = typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`
      // A refused battle key ends nothing: the job waits, and its owner can still send it.
      if (battle && response.status === 403 && code?.startsWith("battle_")) {
        if (code === "battle_clock_skew") battle.observeServerTime(payload?.serverTime)
        throw new SnapshotTransferError(0, code, error)
      }
      const seconds = Number(response.headers.get("retry-after"))
      const retryAfterMs = response.status === 429 && Number.isSafeInteger(seconds) && seconds > 0
        ? Math.min(seconds, 86400) * 1000 : undefined
      throw new SnapshotTransferError(response.status, code, error, retryAfterMs)
    }
    if (battle && action === "begin" && turnID && typeof payload?.captureID === "string") this.captureTurns.set(payload.captureID, turnID)
    return schema.parse(payload)
  }

  async policy() {
    const policy = await this.call("policy", {}, collectionPolicySchema)
    if (!this.options.battle) return policy
    const { finishWhenStored: _detached, ...direct } = policy
    return direct
  }

  /** Whether this account may still send a battle from before collection, and what of it is stored. */
  async backfillStatus(input: {
    readonly sourceID: string
    readonly turnID: string
    readonly chatID: string
    readonly projectID: string
  }) {
    const { sourceID, ...turn } = input
    const response = await this.call("backfillStatus", { sourceID, turns: [turn] }, backfillStatusSchema)
    const answer = response.turns[0]
    if (!answer || answer.turnID !== turn.turnID) throw new Error("Mismatched historical battle response")
    const { captures, state } = answer
    if (state === "deleted" || state === "expired" || state === "not_eligible") {
      return { status: state, reason: answer.reason, captures: [] } satisfies BackfillStatus
    }
    if (!captures) throw new Error("Missing historical capture slots")
    return { status: "eligible", captures: [
      { kind: "base", ...captures.base }, { kind: "inputs", ...captures.inputs }, { kind: "repo", ...captures.repo },
      ...(["a", "b"] as const).flatMap((side) => [
        { kind: "side" as const, side, ...captures.sides[side] }, { kind: "reads" as const, side, ...captures.reads[side] },
      ]),
    ] } satisfies BackfillStatus
  }

  backfillEvidence(input: Record<string, unknown>) {
    return this.call("backfillEvidence", input, z.unknown())
  }

  incrementalCandidates(identity: CaptureIdentity, ids: string[]) {
    return this.call("incrementalCandidates", { ...identity, ids }, z.object({
      candidates: z.array(candidateSchema).max(256),
      hasContentCatalog: z.boolean().optional(),
      maxPayloadBytes: z.number().int().nonnegative().optional(),
    }))
  }

  indexContents(identity: CaptureIdentity, input: { objectID: string; page: number; hashes: string[] }) {
    return this.call("indexContents", { ...identity, ...input }, z.object({ indexed: z.boolean() }))
  }

  findContents(identity: CaptureIdentity, input: { policyDigest: string; hashes: string[] }) {
    return this.call("findContents", { ...identity, ...input }, z.object({
      matches: z.array(z.object({ sha256: objectID, candidate: candidateSchema })).max(256),
    }))
  }

  async begin(input: Omit<CaptureIdentity, "kind"> & {
    readonly kind: CaptureIdentity["kind"] | "inventory" | "sideInventory" | "readsInventory" | "inputsInventory" | "repoInventory"
    readonly battleReceiptHash?: string
    readonly previousBattle?: { accountID: string; turnID: string; receipt: string }
    readonly roundParentID?: string
    readonly inventoryVersion?: 1
    readonly lookupGitUnit?: true
    readonly gitFrame?: string
    readonly projectUnit?: string
    readonly inventoryGeneration?: number
    readonly inventorySha256?: string
    readonly incremental?: { readonly version: 1; readonly dependencies: string[] }
    readonly objectFormat: string
    readonly bytes: number
    readonly sha256: string
    readonly engine: Record<string, unknown>
    readonly diagnostics: Record<string, unknown>
    /** Sent with an empty patch, which has no object to upload and completes at once. */
    readonly verification?: { readonly applied: boolean; readonly resultTree: string }
  }) {
    return this.call("begin", input, beginSchema)
  }

  skip(input: CaptureIdentity & { readonly reason: string; readonly detail?: string; readonly diagnostics?: object }) {
    return this.call("skip", { ...input }, z.object({ status: z.string() }))
  }

  /** Registers the battle's public key while its owner is signed in. */
  registerBattleKey(input: { readonly sourceID: string; readonly turnID: string; readonly chatID: string; readonly key: string }) {
    return this.call("registerBattleKey", input, z.object({ registered: z.literal(true), expiresAt: z.string() }))
  }

  recoverBattleKey(input: { accountID: string; sourceID: string; turnID: string; chatID: string; key: string; proof: string }) {
    return this.call("recoverBattleKey", input, z.object({ registered: z.literal(true), expiresAt: z.string() }))
  }

  abort(captureID: string) {
    return this.call("abort", { captureID }, z.object({ status: z.string() }))
  }

  complete(input: {
    readonly captureID: string
    readonly parts: readonly UploadedPart[]
    readonly verification?: { readonly applied: boolean; readonly resultTree: string }
  }) {
    return this.call("complete", { ...input }, completeSchema)
  }

  /** Asks for one presigned URL per part, each bound to the part's SHA-256 and exact size. */
  async sign(captureID: string, parts: readonly PartChecksum[]) {
    for (const part of parts) {
      if (!isChecksumSHA256(part.checksumSHA256)) {
        throw new SnapshotTransferError(0, "invalid_checksum", `Part ${part.partNumber} has no canonical SHA-256`)
      }
    }
    const signed = await this.call(
      "sign",
      { captureID, parts: parts.map((part) => ({ partNumber: part.partNumber, checksumSHA256: part.checksumSHA256 })) },
      signSchema,
    )
    const asked = new Set(parts.map((part) => part.partNumber))
    const answered = new Set(signed.urls.map((entry) => entry.partNumber))
    if (signed.urls.length !== asked.size || answered.size !== asked.size || [...asked].some((part) => !answered.has(part))) {
      throw new SnapshotTransferError(0, "sign_mismatch", "The control plane signed other parts than were asked for")
    }
    for (const entry of signed.urls) {
      const allowed = allowedUploadURL(entry.url, {
        controlPlane: this.options.url,
        ...(this.options.uploadOrigin === undefined ? {} : { endpoint: this.options.uploadOrigin }),
      })
      if (!allowed) {
        throw new SnapshotTransferError(0, "upload_destination_refused", "The upload URL is not an allowed storage destination")
      }
    }
    return signed.urls
  }

  /**
   * Uploads the parts the control plane does not have yet, reading each from `file`. Each part's
   * SHA-256 is computed before signing, and the part is read and hashed again just before its PUT,
   * so bytes that changed after signing are never sent. Calls `onPart` after every acknowledged part
   * so the caller can persist progress.
   */
  async uploadParts(input: {
    readonly finishWhenStored?: boolean
    readonly verification?: { applied: boolean; resultTree: string }
    readonly captureID: string
    readonly file: string
    readonly bytes: number
    readonly partBytes: number
    readonly done: readonly UploadedPart[]
    readonly background?: boolean
    readonly yieldAfterPart?: () => boolean
    readonly onPart: (parts: readonly UploadedPart[]) => void
    readonly signal?: AbortSignal
  }) {
    if (input.finishWhenStored && new URL(this.options.url).pathname.endsWith("/api/arena-runtime")) {
      const count = Math.max(1, Math.ceil(input.bytes / input.partBytes))
      const received = new Set(input.done.map(part => part.partNumber))
      const endpoint = this.options.url.replace(/\/$/, "") + "/snapshot-storage-transfer"
      for (;;) {
        const rate = input.background ? this.pacer.rate() : 0
        const started = performance.now()
        const response = await (this.options.fetch ?? fetch)(endpoint, {
          method: "POST",
          redirect: "error",
          signal: input.signal,
          headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ captureID: input.captureID, file: input.file, verification: input.verification, rate }),
        })
        if (!response.ok) {
          const payload = await response.json().catch(() => null)
          const code = z.object({ code: z.string().regex(/^[a-z][a-z_]{0,47}$/) }).safeParse(payload)
          throw new SnapshotTransferError(response.status, code.success ? code.data.code : "storage_transfer_failed", "Daemon storage transfer did not finish")
        }
        const parts = z.array(partSchema).parse(await response.json())
        let added = 0
        for (const { partNumber } of parts) {
          if (!received.has(partNumber)) {
            added += Math.min(input.partBytes, input.bytes - (partNumber - 1) * input.partBytes)
            received.add(partNumber)
          }
        }
        this.pacer.observe(added, performance.now() - started, rate)
        input.onPart(parts)
        if (parts.length === count || input.yieldAfterPart?.()) return parts
        if (!added) throw new SnapshotTransferError(502, "no_upload_progress", "Daemon did not acknowledge a part")
      }
    }
    const count = Math.max(1, Math.ceil(input.bytes / input.partBytes))
    const parts = new Map(input.done.map((part) => [part.partNumber, part]))
    const missing = Array.from({ length: count }, (_, index) => index + 1).filter((number) => !parts.has(number))
    const layout = (partNumber: number) => {
      const start = (partNumber - 1) * input.partBytes
      return { start, length: Math.min(input.partBytes, input.bytes - start) }
    }
    const handle = await open(input.file, "r")
    try {
      for (let offset = 0; offset < missing.length; offset += 16) {
        const batch = missing.slice(offset, offset + 16)
        input.signal?.throwIfAborted()
        // Hash first, holding one part at a time, so the signed URLs can bind each part's SHA-256.
        const checksums = new Map<number, string>()
        for (const partNumber of batch) {
          input.signal?.throwIfAborted()
          const { start, length } = layout(partNumber)
          checksums.set(partNumber, checksumOf(await readPart(handle, start, length)))
        }
        const urls = await this.sign(
          input.captureID,
          batch.map((partNumber) => ({ partNumber, checksumSHA256: checksums.get(partNumber)! })),
        )
        for (const { partNumber, bytes } of urls) {
          const { length } = layout(partNumber)
          if (bytes !== length) {
            throw new SnapshotTransferError(0, "sign_mismatch", `Part ${partNumber} was signed for ${bytes} bytes, not ${length}`)
          }
        }
        for (const { partNumber, url } of urls) {
          input.signal?.throwIfAborted()
          const { start, length } = layout(partNumber)
          const buffer = await readPart(handle, start, length)
          const checksumSHA256 = checksums.get(partNumber)!
          if (checksumOf(buffer) !== checksumSHA256) {
            throw new SnapshotTransferError(0, "staged_file_changed", `Part ${partNumber} changed after it was signed`)
          }
          const rate = input.background ? this.pacer.rate() : 0
          const started = performance.now()
          const signal = AbortSignal.any([AbortSignal.timeout(Math.min(2147483647, (this.options.timeoutMs ?? 120_000) + (rate ? Math.ceil(length / rate) : 0))), ...(input.signal ? [input.signal] : [])])
          const put = () => (this.options.fetch ?? fetch)(url, {
            method: "PUT",
            redirect: "error",
            body: rate ? pacedBody(buffer, rate, signal) : buffer,
            duplex: "half",
            // Both headers are signed into the URL: storage refuses other values or other bytes.
            headers: { "Content-Length": String(length), "x-amz-checksum-sha256": checksumSHA256 },
            signal,
          } as RequestInit)
          const response = this.options.storage ? await this.options.storage.exclusive(put, "storage") : await put()
          if (!response) throw new SnapshotTransferError(0, "storage_busy", "Another desktop transfer is finishing a part")
          await response.body?.cancel()
          const etag = response.headers.get("etag")
          const echoed = response.headers.get("x-amz-checksum-sha256")
          if (!response.ok || !etag || (echoed !== null && echoed !== checksumSHA256)) {
            // Storage's 400 (such as BadDigest) is not the control plane refusing the capture, so it
            // is reported as a gateway failure and retried rather than treated as a final refusal.
            throw new SnapshotTransferError(
              response.ok || response.status === 400 ? 502 : response.status,
              "part_upload_failed",
              `Part ${partNumber} upload failed (HTTP ${response.status})`,
            )
          }
          this.pacer.observe(length, performance.now() - started, rate)
          parts.set(partNumber, { partNumber, etag, checksumSHA256 })
          input.onPart([...parts.values()].sort((left, right) => left.partNumber - right.partNumber))
          if (parts.size < count && input.yieldAfterPart?.()) return [...parts.values()]
        }
      }
    } finally {
      await handle.close()
    }
    return [...parts.values()].sort((left, right) => left.partNumber - right.partNumber)
  }
}

export * as SnapshotTransferClient from "./transfer"
