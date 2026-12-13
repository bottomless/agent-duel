import { randomUUID } from "node:crypto";
import {
  applyArenaChanges,
  type ArenaStreamFrame,
  type ArenaStreamPacket,
} from "@getpaseo/protocol/arena/stream";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { ARENA_PAYLOAD_LIMIT_BYTES } from "./arena/payload-limit.js";
import { findArenaLoopbackRequired } from "./arena/loopback-required.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  APPLICATION_SOCKET_LEASE_MS,
} from "./websocket/physical-socket.js";

type ResetFrame = Extract<ArenaStreamFrame, { kind: "reset" }>;

/**
 * How long a packet may wait for its acknowledgement. A window renders on the thread that
 * acknowledges, and a long battle can hold it for many seconds; resetting it then started the
 * window over from a full snapshot that took as long to render, again and again. A window that
 * stops responding stops pinging too, and the socket lease closes it, which releases its
 * subscriptions; one that falls behind meets the pending limit. This deadline outlasts the lease
 * and only catches a subscription its window no longer reads on a socket that is otherwise alive.
 */
const ACKNOWLEDGEMENT_DEADLINE_MS =
  APPLICATION_SOCKET_LEASE_MS + APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS + 5_000;

interface Subscriber {
  readonly deliver: (packet: ArenaStreamPacket) => void;
  /** Each with its size, measured once when it is queued. */
  pending: Array<{ packet: ArenaStreamPacket; bytes: number }>;
  bytes: number;
  inFlight: ArenaStreamPacket | null;
  timeout: ReturnType<typeof setTimeout> | null;
}
interface Entry {
  backendKey: string;
  abort: AbortController;
  generation: string;
  sequence: number;
  snapshot: ArenaSnapshot | null;
  /** The cached snapshot's serialized length, once a window joining it has measured it. */
  snapshotLength: number | undefined;
  subscribers: Set<Subscriber>;
}
export interface ArenaStreamHandle {
  acknowledge(generation: string, sequence: number): void;
  close(): void;
}
interface Subscription {
  backendKey?: string;
  key: string;
  open: (signal: AbortSignal) => AsyncIterable<ArenaStreamFrame>;
  deliver: Subscriber["deliver"];
}

export class ArenaStreamHub {
  private readonly entries = new Map<string, Entry>();
  /** Streams an action took out of `entries`, by key, still serving the windows that watched them. */
  private readonly detached = new Map<string, Set<Entry>>();

  subscribe({ key, backendKey = key, open, deliver }: Subscription): ArenaStreamHandle {
    const subscriber: Subscriber = {
      deliver,
      pending: [],
      bytes: 0,
      inFlight: null,
      timeout: null,
    };
    let entry = this.entries.get(key);
    // The cache grows with every live change, and only the engine trims a battle to what a window can
    // take. A cache past that is not handed out: every window starts over from a fresh engine snapshot.
    // Measured as the stream reader measures a frame, so a fresh snapshot it passed never trips this.
    if (entry && this.oversized(entry)) {
      for (const other of entry.subscribers)
        this.reset(key, entry, other, "Arena state changed; resynchronize");
      entry = this.entries.get(key);
    }
    const fresh = !entry;
    if (!entry) {
      entry = {
        backendKey,
        abort: new AbortController(),
        generation: randomUUID(),
        sequence: 0,
        snapshot: null,
        snapshotLength: undefined,
        subscribers: new Set(),
      };
      this.entries.set(key, entry);
      this.retire(key);
    }
    const current = entry;
    current.subscribers.add(subscriber);
    if (current.snapshot) {
      // A joining subscriber is queued behind nothing, so the snapshot goes
      // out in flight; enqueue only measures a packet that must wait.
      this.enqueue(
        key,
        current,
        subscriber,
        {
          generation: current.generation,
          sequence: current.sequence,
          frame: { kind: "snapshot", snapshot: current.snapshot },
        },
        Number.POSITIVE_INFINITY,
      );
    }
    if (fresh) void this.pump(key, current, open);
    return {
      acknowledge: (generation, sequence) => {
        const packet = subscriber.inFlight;
        if (!packet || generation !== packet.generation || sequence !== packet.sequence) return;
        if (subscriber.timeout) clearTimeout(subscriber.timeout);
        subscriber.timeout = null;
        subscriber.inFlight = null;
        const next = subscriber.pending.shift();
        if (next) {
          subscriber.bytes -= next.bytes;
          this.send(key, current, subscriber, next.packet);
        }
      },
      close: () => this.remove(key, current, subscriber),
    };
  }

  /**
   * After a battle action, a window that subscribes must not get a snapshot cached from before it.
   * The backend's streams stop taking new subscribers, which open fresh ones, but keep serving the
   * windows already on them: their streams carry the action's outcome as a state change, as they
   * do one made elsewhere. Resetting them instead had every window rebuild every target it showed,
   * past battles included, after every action. A window watching a target that reopens moves to
   * the new stream as it opens, so windows go on sharing one stream per target (`retire`).
   */
  invalidateBackend(backendKey: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.backendKey !== backendKey) continue;
      this.entries.delete(key);
      let detached = this.detached.get(key);
      if (!detached) {
        detached = new Set();
        this.detached.set(key, detached);
      }
      detached.add(entry);
    }
  }

  counts() {
    let streams = 0;
    let subscribers = 0;
    let queued = 0;
    let bytes = 0;
    const entries = [...this.entries.values()];
    for (const detached of this.detached.values()) entries.push(...detached);
    for (const entry of entries) {
      streams += 1;
      for (const subscriber of entry.subscribers) {
        subscribers += 1;
        queued += subscriber.pending.length;
        bytes += subscriber.bytes;
      }
    }
    return { streams, subscribers, queued, bytes };
  }

  /** Measures a cached snapshot once, however many windows join it before it changes. */
  private oversized(entry: Entry): boolean {
    if (!entry.snapshot) return false;
    entry.snapshotLength ??= JSON.stringify(entry.snapshot).length;
    return entry.snapshotLength > ARENA_PAYLOAD_LIMIT_BYTES;
  }

  /**
   * Resets the windows still on streams an action detached from `key` once a window reopens it, so
   * they rejoin the new stream and share its build; they go without updates until its snapshot
   * lands. Left on the old stream until then, they were sent the battle twice whenever the action
   * gave a run a new session, as a retry or a reply does: the old stream rebuilt it as well.
   */
  private retire(key: string) {
    const detached = this.detached.get(key);
    if (!detached) return;
    this.detached.delete(key);
    for (const old of detached)
      for (const subscriber of old.subscribers)
        this.reset(key, old, subscriber, "Arena state changed; resynchronize");
  }

  private remove(key: string, entry: Entry, subscriber: Subscriber) {
    if (subscriber.timeout) clearTimeout(subscriber.timeout);
    subscriber.pending = [];
    subscriber.bytes = 0;
    subscriber.inFlight = null;
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size) return;
    entry.abort.abort();
    entry.snapshot = null;
    entry.snapshotLength = undefined;
    if (this.entries.get(key) === entry) this.entries.delete(key);
    const detached = this.detached.get(key);
    if (detached?.delete(entry) && !detached.size) this.detached.delete(key);
  }

  private reset(
    key: string,
    entry: Entry,
    subscriber: Subscriber,
    reason: string,
    code?: ResetFrame["code"],
  ) {
    try {
      subscriber.deliver({
        generation: entry.generation,
        sequence: entry.sequence + 1,
        frame: { kind: "reset", reason, ...(code ? { code } : {}) },
      });
    } catch {
      // A failed socket must not interrupt delivery to other subscribers.
    } finally {
      this.remove(key, entry, subscriber);
    }
  }

  private enqueue(
    key: string,
    entry: Entry,
    subscriber: Subscriber,
    packet: ArenaStreamPacket,
    bytes: number,
  ) {
    if (!subscriber.inFlight) {
      this.send(key, entry, subscriber, packet);
      return;
    }
    if (subscriber.pending.length >= 256 || subscriber.bytes + bytes > 4 * 1024 * 1024) {
      this.reset(key, entry, subscriber, "Arena updates exceeded the receiver buffer");
      return;
    }
    subscriber.pending.push({ packet, bytes });
    subscriber.bytes += bytes;
  }

  private send(key: string, entry: Entry, subscriber: Subscriber, packet: ArenaStreamPacket) {
    subscriber.inFlight = packet;
    subscriber.timeout = setTimeout(
      () => this.reset(key, entry, subscriber, "Arena receiver stopped acknowledging updates"),
      ACKNOWLEDGEMENT_DEADLINE_MS,
    );
    subscriber.timeout.unref();
    try {
      subscriber.deliver(packet);
    } catch {
      this.remove(key, entry, subscriber);
    }
  }

  private async pump(key: string, entry: Entry, open: Subscription["open"]) {
    let ended: ResetFrame | undefined;
    try {
      for await (const frame of open(entry.abort.signal)) {
        if (entry.abort.signal.aborted) return;
        if (frame.kind === "reset") {
          ended = frame;
          return;
        }
        if (frame.kind === "snapshot") entry.snapshot = frame.snapshot;
        else {
          if (!entry.snapshot) throw new Error("Arena updates arrived before their snapshot");
          entry.snapshot = applyArenaChanges(entry.snapshot, frame.changes);
        }
        entry.snapshotLength = undefined;
        const packet = { generation: entry.generation, sequence: ++entry.sequence, frame };
        // Measured once per packet, however many subscribers queue it.
        const bytes = Buffer.byteLength(JSON.stringify(packet));
        for (const subscriber of entry.subscribers)
          this.enqueue(key, entry, subscriber, packet, bytes);
      }
    } catch (error) {
      // Recovery always starts from a new authoritative baseline; no durable-log replay. An engine
      // that cannot start on this listener answers the same way on every resubscribe.
      const loopback = findArenaLoopbackRequired(error);
      if (loopback) ended = { kind: "reset", reason: loopback.message, code: "loopback_required" };
    } finally {
      if (!entry.abort.signal.aborted)
        for (const subscriber of entry.subscribers)
          this.reset(
            key,
            entry,
            subscriber,
            ended?.reason ?? "Arena stream disconnected",
            ended?.code,
          );
    }
  }
}

const hubs = new WeakMap<object, ArenaStreamHub>();
export function arenaStreamHub(owner: object): ArenaStreamHub {
  const existing = hubs.get(owner);
  if (existing) return existing;
  const hub = new ArenaStreamHub();
  hubs.set(owner, hub);
  return hub;
}
