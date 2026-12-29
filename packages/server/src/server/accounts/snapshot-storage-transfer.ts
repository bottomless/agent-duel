import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const part = z.object({ partNumber: z.number().int().positive(), etag: z.string() });
const reply = z.object({
  status: z.literal("uploading"),
  captureID: z.string().regex(/^[a-f0-9]{64}$/),
  partBytes: z.number().int().positive(),
  parts: z.array(part),
});
const declaration = z.object({
  action: z.literal("begin"),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const dispatch = z.object({
  file: z.string(),
  captureID: z.string(),
  rate: z.number().nonnegative(),
  verification: z.object({ applied: z.boolean(), resultTree: z.string() }).optional(),
});
const signed = z.object({
  expiresAt: z.string().datetime().optional(),
  urls: z.array(
    z.object({
      partNumber: z.number().int().positive(),
      bytes: z.number().int().positive(),
      url: z.string(),
    }),
  ),
});
type Part = z.infer<typeof part> & { checksumSHA256?: string };
const sha256Base64 = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
/**
 * What a restarted daemon needs to finish an attempt the original account committed. The key can
 * only renew URLs for these exact part checksums, and the cloud stops honoring it at renewUntil.
 */
const resumeRecord = z.object({
  version: z.literal(1),
  captureID: z.string().regex(/^[a-f0-9]{64}$/),
  origin: z.string().url(),
  file: z.string(),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  partBytes: z.number().int().positive(),
  checksums: z.array(sha256Base64).min(1),
  stored: z.array(z.number().int().positive()),
  rate: z.number().nonnegative(),
  renewUntil: z.string().datetime(),
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
});
type ResumeRecord = z.infer<typeof resumeRecord>;
interface PartRequest {
  partNumber: number;
  checksumSHA256: string;
  start: number;
  bytes: number;
}
type Grant = z.infer<typeof reply> &
  z.infer<typeof declaration> & {
    runtime: string;
    rate?: number;
    expires: number;
    worker?: AsyncGenerator<Part[], Part[]>;
    pending?: Promise<Part[]>;
    watch?: NodeJS.Timeout;
  };
type CallOwner = (body: Record<string, unknown>) => Promise<unknown>;

function allowedDestination(url: URL, controlPlane: string, endpoint?: string) {
  const loopback = (value: URL) =>
    ["127.0.0.1", "localhost", "[::1]"].includes(value.hostname) &&
    ["http:", "https:"].includes(value.protocol);
  if (url.username || url.password || url.hash) return false;
  if (endpoint && loopback(new URL(controlPlane))) {
    const local = new URL(endpoint);
    return loopback(local) && url.origin === local.origin;
  }
  return (
    url.protocol === "https:" &&
    !url.port &&
    url.pathname.length > 1 &&
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.s3\.(?!cn-)(?!.*-iso[a-z]*-)[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.amazonaws\.com$/.test(
      url.hostname,
    ) &&
    url.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" &&
    url.searchParams.has("X-Amz-Signature")
  );
}

async function readPart(file: FileHandle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("Incomplete staged file");
    offset += bytesRead;
  }
  return buffer;
}

async function* paced(data: Buffer, rate: number, signal: AbortSignal) {
  const start = performance.now();
  for (let offset = 0; offset < data.length; offset += 65536) {
    const end = Math.min(offset + 65536, data.length);
    await delay(Math.max(0, start + end / rate - performance.now()), undefined, { signal });
    yield data.subarray(offset, end);
  }
}

class RetryWithNewUrl extends Error {}
class TemporaryStorageError extends Error {}

function temporaryStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

async function storageFetch(execute: typeof fetch, url: string, init: RequestInit) {
  let response: Response;
  try {
    response = await execute(url, init);
  } catch {
    throw new TemporaryStorageError("Storage connection interrupted");
  }
  if (temporaryStatus(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new TemporaryStorageError("Storage temporarily unavailable");
  }
  return response;
}

async function putPart(
  execute: typeof fetch,
  handle: FileHandle,
  request: {
    partNumber: number;
    checksumSHA256: string;
    start: number;
    bytes: number;
    url: string;
  },
  rate: number,
) {
  const data = await readPart(handle, request.start, request.bytes);
  if (createHash("sha256").update(data).digest("base64") !== request.checksumSHA256)
    throw new Error("Staged file changed");
  const signal = AbortSignal.timeout(120_000 + (rate ? Math.ceil(data.length / rate) : 0));
  const response = await storageFetch(execute, request.url, {
    redirect: "error",
    method: "PUT",
    signal,
    body: rate ? paced(data, rate, signal) : data,
    headers: {
      "Content-Length": String(data.length),
      "x-amz-checksum-sha256": request.checksumSHA256,
    },
    duplex: "half",
  } as RequestInit);
  await response.body?.cancel();
  if ([400, 401, 403].includes(response.status)) throw new RetryWithNewUrl();
  const etag = response.headers.get("etag");
  const echo = response.headers.get("x-amz-checksum-sha256");
  if (!response.ok || !etag || (echo !== null && echo !== request.checksumSHA256))
    throw new Error("Storage rejected part");
  return { partNumber: request.partNumber, checksumSHA256: request.checksumSHA256, etag };
}

interface StorageUrl {
  url: string;
  expires: number;
}

function completionLease(receipt: unknown, ownerPresent: () => boolean) {
  const timing = z
    .object({
      accepted: z.literal(true),
      serverTime: z.string().datetime().optional(),
      renewUntil: z.string().datetime().optional(),
    })
    .parse(receipt);
  let sampled = performance.now();
  let serverTime = timing.serverTime ? Date.parse(timing.serverTime) : undefined;
  const now = () =>
    serverTime === undefined ? Date.now() : Math.floor(serverTime + performance.now() - sampled);
  // A laptop can suspend its monotonic clock during sleep. Re-anchor to the cloud on renewal.
  function synchronize(time: string) {
    serverTime = Date.parse(time);
    sampled = performance.now();
  }
  // Older clouds supply no lease deadline. Keep their original bounded retry window.
  const deadline = timing.renewUntil ? Date.parse(timing.renewUntil) : Infinity;
  return {
    now,
    synchronize,
    deadline,
    ownerPresent: timing.renewUntil ? ownerPresent : () => true,
  };
}

async function uploadWithRetries(
  initial: StorageUrl,
  upload: (url: string) => Promise<Part>,
  renew: () => Promise<StorageUrl>,
  lease: ReturnType<typeof completionLease>,
) {
  let target = initial;
  for (let attempt = 0; ; attempt++) {
    try {
      if (lease.now() >= lease.deadline) throw new Error("Upload renewal lease expired");
      if (target.expires <= lease.now()) target = await renew();
      return await upload(target.url);
    } catch (error) {
      if (
        (attempt >= 6 && lease.ownerPresent()) ||
        lease.now() >= lease.deadline ||
        !(error instanceof RetryWithNewUrl || error instanceof TemporaryStorageError)
      )
        throw error;
      if (error instanceof RetryWithNewUrl) target = { ...target, expires: 0 };
      await delay(Math.min(5000, lease.deadline - lease.now(), 100 * 2 ** Math.min(attempt, 6)));
    }
  }
}

/** A verified begin authorizes this engine generation to hand one immutable staged file to the daemon. */
export class SnapshotStorageTransfers {
  private readonly grants = new Map<string, Grant>();
  /** Attempts a previous daemon left unfinished, keyed by capture ID. */
  private readonly resumed = new Map<string, AbortController>();
  constructor(
    private readonly directory: string,
    private readonly execute: typeof fetch,
    private readonly endpoint?: string,
    private readonly onInterrupted?: (captureID: string) => void,
  ) {}

  // The desktop scheduler can restart while this daemon is finishing a committed part.
  // Share the same crash-released slot as MigrationWorkers.exclusive(..., "storage").
  private async storePart(
    handle: FileHandle,
    request: PartRequest & { url: string },
    rate: number,
    lease: ReturnType<typeof completionLease>,
    signal?: AbortSignal,
  ) {
    // The daemon runs on Node 22, while the server workspace still targets Node 20 types.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void };
    };
    const lock = new DatabaseSync(path.join(this.directory, "storage-lock.sqlite"));
    try {
      lock.exec("PRAGMA busy_timeout = 0");
      for (;;) {
        signal?.throwIfAborted();
        if (lease.now() >= lease.deadline) throw new Error("Upload renewal lease expired");
        try {
          lock.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
          await delay(100, undefined, { signal });
        }
      }
      return await putPart(this.execute, handle, request, rate);
    } finally {
      lock.close();
    }
  }

  private get resumeDirectory() {
    return path.join(this.directory, "detached-uploads");
  }

  private resumePath(record: Pick<ResumeRecord, "captureID" | "publicKey">) {
    // One file per key: a newer attempt on the same capture never removes the older file's
    // successor, and the cloud refuses the replaced key.
    const key = createHash("sha256").update(record.publicKey).digest("hex").slice(0, 16);
    return path.join(this.resumeDirectory, `${record.captureID}-${key}.json`);
  }

  private async saveResume(record: ResumeRecord) {
    await mkdir(this.resumeDirectory, { recursive: true, mode: 0o700 });
    const target = this.resumePath(record);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await rename(temporary, target);
  }

  private async dropResume(record: Pick<ResumeRecord, "captureID" | "publicKey">) {
    await rm(this.resumePath(record), { force: true }).catch(() => {});
  }

  /**
   * Continues the attempts a previous daemon committed but did not finish, for example after the
   * app quit while another account was signed in. No session is needed: each saved key renews
   * only its own declared parts.
   */
  async resumeStored() {
    const names = await readdir(this.resumeDirectory).catch(() => [] as string[]);
    for (const name of names) {
      const file = path.join(this.resumeDirectory, name);
      if (!name.endsWith(".json")) {
        await rm(file, { force: true }).catch(() => {});
        continue;
      }
      const parsed = resumeRecord.safeParse(
        await readFile(file, "utf8")
          .then((text) => JSON.parse(text) as unknown)
          .catch(() => null),
      );
      if (!parsed.success || file !== this.resumePath(parsed.data)) {
        await rm(file, { force: true }).catch(() => {});
        continue;
      }
      const record = parsed.data;
      if (this.grants.get(record.captureID)?.worker || this.resumed.has(record.captureID)) continue;
      const controller = new AbortController();
      this.resumed.set(record.captureID, controller);
      void this.finishResumed(record, controller.signal)
        .then(
          () => this.dropResume(record),
          async () => {
            if (controller.signal.aborted) return;
            await this.dropResume(record);
            this.onInterrupted?.(record.captureID);
          },
        )
        .finally(() => {
          if (this.resumed.get(record.captureID) === controller)
            this.resumed.delete(record.captureID);
        });
    }
  }

  private async finishResumed(record: ResumeRecord, signal: AbortSignal) {
    const handle = await this.openStaged(record.file, record.bytes);
    try {
      const { requests, checksums } = await this.planParts(handle, record, record.stored);
      if (checksums.join() !== record.checksums.join()) throw new Error("Staged file changed");
      const lease = completionLease({ accepted: true, renewUntil: record.renewUntil }, () => false);
      const privateKey = createPrivateKey({
        key: Buffer.from(record.privateKey, "base64"),
        format: "der",
        type: "pkcs8",
      });
      const stored = [...record.stored];
      for (const request of requests) {
        if (signal.aborted) return;
        await uploadWithRetries(
          { url: "", expires: 0 },
          (url) => this.storePart(handle, { ...request, url }, record.rate, lease, signal),
          () =>
            this.renewPartUrl(
              record.origin,
              record.captureID,
              request,
              record.publicKey,
              privateKey,
              lease,
            ),
          lease,
        );
        stored.push(request.partNumber);
        if (!signal.aborted) await this.saveResume({ ...record, stored });
      }
    } finally {
      await handle.close();
    }
  }

  /** Opens the staged file read-only, only inside the engine's own staging folders. */
  private async openStaged(staged: string, bytes: number) {
    const base = await realpath(this.directory);
    const file = await realpath(staged);
    const rel = path.relative(base, file).split(path.sep);
    if (rel[0] !== "staging" && !(rel[0] === "sources" && rel[2] === "inventories"))
      throw new Error("Unexpected staging directory");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== bytes) throw new Error("Staged file changed");
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Hashes every part once, and lists the parts storage does not hold yet. */
  private async planParts(
    handle: FileHandle,
    layout: { bytes: number; partBytes: number; sha256: string },
    stored: readonly number[],
  ) {
    const full = createHash("sha256");
    const composite = createHash("sha256");
    const checksums: string[] = [];
    const requests: PartRequest[] = [];
    const count = Math.ceil(layout.bytes / layout.partBytes);
    const held = new Set(stored);
    for (let n = 1; n <= count; n++) {
      const start = (n - 1) * layout.partBytes;
      const bytes = Math.min(layout.bytes - start, layout.partBytes);
      const data = await readPart(handle, start, bytes);
      full.update(data);
      const digest = createHash("sha256").update(data).digest();
      composite.update(digest);
      checksums.push(digest.toString("base64"));
      if (!held.has(n))
        requests.push({ partNumber: n, checksumSHA256: digest.toString("base64"), start, bytes });
    }
    if (full.digest("hex") !== layout.sha256) throw new Error("Staged file changed");
    return { count, checksums, requests, composite: composite.digest("base64") + "-" + count };
  }

  async observeBegin(runtime: string, body: unknown, response: Response, signedByBattle: boolean) {
    const input = declaration.safeParse(body);
    if (!input.success || !response.ok) return;
    const result = reply.safeParse(
      await response
        .clone()
        .json()
        .catch(() => null),
    );
    if (!result.success) return;
    const now = Date.now();
    for (const [id, grant] of this.grants)
      if (!grant.worker && grant.expires < now) this.grants.delete(id);
    const current = this.grants.get(result.data.captureID);
    // A newly signed-in engine can rediscover the same attempt through its battle key.
    // Let the in-flight transfer finish, then begin will return its stored parts or ready receipt.
    if (
      this.resumed.has(result.data.captureID) ||
      (current?.worker && (signedByBattle || current.runtime !== runtime))
    )
      return "busy";
    if (signedByBattle || current?.worker) return;
    this.grants.set(result.data.captureID, {
      ...input.data,
      ...result.data,
      runtime,
      expires: now + 300_000,
    });
  }

  async send(
    runtime: string,
    input: unknown,
    origin: string,
    callOwner: CallOwner,
    ownerPresent: () => boolean,
  ) {
    const plan = dispatch.parse(input);
    const grant = this.grants.get(plan.captureID);
    if (!grant || grant.runtime !== runtime || (!grant.worker && grant.expires < Date.now()))
      throw new Error("Upload has no current declaration");
    grant.rate = plan.rate;
    // The engine took the attempt back, with a session; a resumed worker steps aside.
    this.resumed.get(plan.captureID)?.abort();
    if (!grant.worker) {
      grant.worker = this.upload(grant, plan, origin, callOwner, ownerPresent);
      // The active engine drives one part at a time so the collector can yield to a higher
      // priority battle. Once that engine loses its runtime, the daemon finishes the signed plan.
      grant.watch = setInterval(() => {
        if (grant.pending) return;
        if (!ownerPresent()) {
          void this.advance(grant).catch(() => this.onInterrupted?.(grant.captureID));
        } else if (grant.expires < Date.now()) {
          this.release(grant);
          void grant.worker?.return([]).catch(() => {});
        }
      }, 500);
      grant.watch.unref();
    }
    return this.advance(grant);
  }

  private release(grant: Grant) {
    clearInterval(grant.watch);
    if (this.grants.get(grant.captureID) === grant) this.grants.delete(grant.captureID);
  }

  private advance(grant: Grant): Promise<Part[]> {
    if (grant.pending) return grant.pending;
    grant.pending = grant
      .worker!.next()
      .then(
        (step) => {
          if (step.done) this.release(grant);
          grant.expires = Date.now() + 300_000;
          return step.value;
        },
        (error) => {
          this.release(grant);
          throw error;
        },
      )
      .finally(() => {
        grant.pending = undefined;
      });
    return grant.pending;
  }

  private async renewPartUrl(
    origin: string,
    captureID: string,
    request: { partNumber: number; bytes: number },
    publicKey: string,
    privateKey: KeyObject,
    lease: ReturnType<typeof completionLease>,
  ) {
    const renew = (time: number) => {
      const message = JSON.stringify([
        "agent-duel.renew-part.v1",
        captureID,
        request.partNumber,
        time,
      ]);
      return storageFetch(this.execute, origin + "/api/research/snapshots", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json", "X-Research-Renewal": "1" },
        body: JSON.stringify({
          action: "renewPart",
          captureID: captureID,
          partNumber: request.partNumber,
          time,
          key: publicKey,
          signature: sign(null, Buffer.from(message), privateKey).toString("base64"),
        }),
      });
    };
    let answer = await renew(lease.now());
    if (answer.status === 403) {
      const clock = z
        .object({ code: z.literal("renewal_clock_skew"), serverTime: z.string().datetime() })
        .safeParse(await answer.json().catch(() => null));
      if (clock.success) {
        lease.synchronize(clock.data.serverTime);
        if (lease.now() < lease.deadline) answer = await renew(lease.now());
      }
    }
    if (!answer.ok) throw new Error("Cloud refused upload URL renewal");
    const { urls, expiresAt } = signed.parse(await answer.json());
    const target = urls[0];
    if (
      urls.length !== 1 ||
      target?.partNumber !== request.partNumber ||
      target.bytes !== request.bytes ||
      !allowedDestination(new URL(target.url), origin, this.endpoint)
    )
      throw new Error("Invalid renewed storage request");
    return { url: target.url, expires: expiresAt ? Date.parse(expiresAt) : Infinity };
  }

  private async *upload(
    grant: Grant,
    plan: z.infer<typeof dispatch>,
    origin: string,
    callOwner: CallOwner,
    ownerPresent: () => boolean,
  ): AsyncGenerator<Part[], Part[]> {
    const handle = await this.openStaged(plan.file, grant.bytes);
    let saved: ResumeRecord | undefined;
    try {
      const done: Part[] = [...grant.parts];
      const {
        count,
        checksums,
        composite,
        requests: remaining,
      } = await this.planParts(
        handle,
        grant,
        done.map((p) => p.partNumber),
      );
      const requests = [];
      for (let i = 0; i < remaining.length; i += 16) {
        const batch = remaining.slice(i, i + 16);
        const { urls, expiresAt } = signed.parse(
          await callOwner({
            action: "sign",
            captureID: grant.captureID,
            parts: batch.map(({ partNumber, checksumSHA256 }) => ({ partNumber, checksumSHA256 })),
          }),
        );
        for (const entry of batch) {
          const target = urls.find((x) => x.partNumber === entry.partNumber);
          if (
            !target ||
            target.bytes !== entry.bytes ||
            !allowedDestination(new URL(target.url), origin, this.endpoint)
          )
            throw new Error("Invalid signed storage request");
          requests.push({
            ...entry,
            url: target.url,
            expires: expiresAt ? Date.parse(expiresAt) : Infinity,
          });
        }
      }
      // This worker holds the signing key. It is also saved, owner-only, so a restarted daemon
      // can finish the parts the original account committed.
      const renewal = generateKeyPairSync("ed25519");
      const publicKey = renewal.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64");
      const receipt = await callOwner({
        action: "finishWhenStored",
        captureID: grant.captureID,
        renewal: { key: publicKey, checksums },
        checksum: composite,
        verification: plan.verification,
      });
      const lease = completionLease(receipt, ownerPresent);
      // A cloud without a renewal deadline cannot renew URLs, so a later daemon could not finish.
      if (Number.isFinite(lease.deadline)) {
        saved = {
          version: 1,
          captureID: grant.captureID,
          origin,
          file: plan.file,
          bytes: grant.bytes,
          sha256: grant.sha256,
          partBytes: grant.partBytes,
          checksums,
          stored: done.map((p) => p.partNumber),
          rate: grant.rate ?? plan.rate,
          renewUntil: new Date(lease.deadline).toISOString(),
          publicKey,
          privateKey: renewal.privateKey
            .export({ type: "pkcs8", format: "der" })
            .toString("base64"),
        };
        await this.saveResume(saved);
      }
      // The original account has committed every checksum before the first PUT.
      for (const request of requests) {
        const uploaded = await uploadWithRetries(
          request,
          (url) => this.storePart(handle, { ...request, url }, grant.rate ?? plan.rate, lease),
          () =>
            this.renewPartUrl(
              origin,
              grant.captureID,
              request,
              publicKey,
              renewal.privateKey,
              lease,
            ),
          lease,
        );
        done.push(uploaded);
        if (saved) {
          saved = { ...saved, stored: done.map((p) => p.partNumber) };
          await this.saveResume(saved);
        }
        if (done.length < count) yield [...done].sort((a, b) => a.partNumber - b.partNumber);
      }
      return done.sort((a, b) => a.partNumber - b.partNumber);
    } finally {
      // Runs when the attempt ends in this process. A daemon that quits keeps the file.
      if (saved) await this.dropResume(saved);
      await handle.close();
    }
  }
}
