import { describe, expect, it, vi } from "vitest";
import { ArenaStreamHub, type ArenaStreamHandle } from "./arena-stream-hub.js";
import { ArenaLoopbackRequiredError } from "./arena/loopback-required.js";
import {
  APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
  APPLICATION_SOCKET_LEASE_MS,
} from "./websocket/physical-socket.js";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaStreamFrame, ArenaStreamPacket } from "@getpaseo/protocol/arena/stream";

function fixture() {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "ready",
      canonicalSessionID: "session",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    history: [],
    events: [],
    runs: [],
  });
}
function source() {
  const frames: ArenaStreamFrame[] = [];
  let wake: (() => void) | undefined;
  let opened = 0;
  let closed = 0;
  return {
    push(frame: ArenaStreamFrame) {
      frames.push(frame);
      wake?.();
    },
    counts: () => ({ opened, closed }),
    async *open(signal: AbortSignal): AsyncGenerator<ArenaStreamFrame> {
      opened++;
      const stop = () => wake?.();
      signal.addEventListener("abort", stop);
      try {
        while (!signal.aborted) {
          const frame = frames.shift();
          if (frame) yield frame;
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
        }
      } finally {
        closed++;
        signal.removeEventListener("abort", stop);
      }
    },
  };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("shared Arena upstream", () => {
  it("continues moving other windows when a closed socket rejects reset delivery", async () => {
    const hub = new ArenaStreamHub();
    const upstream = source();
    const next = source();
    const received: ArenaStreamPacket[] = [];
    hub.subscribe({
      key: "same",
      open: upstream.open,
      deliver: (packet) => {
        if (packet.frame.kind === "reset") throw new Error("socket closed");
      },
    });
    hub.subscribe({ key: "same", open: upstream.open, deliver: (packet) => received.push(packet) });
    upstream.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    hub.invalidateBackend("same");
    let acting: ArenaStreamHandle | undefined;
    expect(() => {
      acting = hub.subscribe({ key: "same", open: next.open, deliver: () => {} });
    }).not.toThrow();
    next.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    expect(received.at(-1)?.frame.kind).toBe("reset");
    expect(hub.counts()).toEqual({ streams: 1, subscribers: 1, queued: 0, bytes: 0 });
    expect(upstream.counts().closed).toBe(1);
    acting?.close();
  });

  it("leaves other windows on their stream after an action until the target they watch reopens", async () => {
    const hub = new ArenaStreamHub();
    const old = source();
    const turn = source();
    const next = source();
    const other: ArenaStreamPacket[] = [];
    const otherTurn: ArenaStreamPacket[] = [];
    const kinds = (packets: ArenaStreamPacket[]) => packets.map((packet) => packet.frame.kind);
    const ack = (handle: ArenaStreamHandle, packets: ArenaStreamPacket[]) =>
      handle.acknowledge(packets.at(-1)!.generation, packets.at(-1)!.sequence);
    const watching = hub.subscribe({
      key: "current",
      backendKey: "backend",
      open: old.open,
      deliver: (packet) => other.push(packet),
    });
    const watchingTurn = hub.subscribe({
      key: "turn",
      backendKey: "backend",
      open: turn.open,
      deliver: (packet) => otherTurn.push(packet),
    });
    old.push({ kind: "snapshot", snapshot: fixture() });
    turn.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    ack(watching, other);
    ack(watchingTurn, otherTurn);

    hub.invalidateBackend("backend");
    await settle();
    // Their streams carry the action's outcome as a state change, as they do one from elsewhere.
    expect(kinds(other)).toEqual(["snapshot"]);
    expect(kinds(otherTurn)).toEqual(["snapshot"]);
    old.push({ kind: "changes", changes: [] });
    await settle();
    expect(kinds(other)).toEqual(["snapshot", "changes"]);
    ack(watching, other);

    // The window that acted reopens the target it paused, from a new upstream and not the cache.
    const acted: ArenaStreamPacket[] = [];
    const acting = hub.subscribe({
      key: "current",
      backendKey: "backend",
      open: next.open,
      deliver: (packet) => acted.push(packet),
    });
    expect(next.counts().opened).toBe(1);
    expect(acted).toEqual([]);
    // The other window watching that target moves to it, and its old upstream closes.
    expect(kinds(other)).toEqual(["snapshot", "changes", "reset"]);
    await settle();
    expect(old.counts()).toEqual({ opened: 1, closed: 1 });
    const current = fixture();
    current.chat.canonicalSHA = "after-action";
    next.push({ kind: "snapshot", snapshot: current });
    await settle();
    expect(acted[0]?.frame).toMatchObject({ snapshot: { chat: { canonicalSHA: "after-action" } } });
    const rejoined: ArenaStreamPacket[] = [];
    const moved = hub.subscribe({
      key: "current",
      backendKey: "backend",
      open: old.open,
      deliver: (packet) => rejoined.push(packet),
    });
    expect(rejoined[0]?.frame).toMatchObject({
      snapshot: { chat: { canonicalSHA: "after-action" } },
    });
    expect(old.counts().opened).toBe(1);
    expect(next.counts().opened).toBe(1);

    // A battle nobody reopened keeps its stream.
    expect(kinds(otherTurn)).toEqual(["snapshot"]);
    expect(turn.counts()).toEqual({ opened: 1, closed: 0 });
    expect(hub.counts()).toMatchObject({ streams: 2, subscribers: 3 });
    acting.close();
    moved.close();
    watchingTurn.close();
    await settle();
    expect(hub.counts().streams).toBe(0);
    expect(next.counts().closed).toBe(1);
    expect(turn.counts().closed).toBe(1);
  });

  it("has a second window share the reopened stream's snapshot after an action that rebuilds the battle", async () => {
    const hub = new ArenaStreamHub();
    const old = source();
    const next = source();
    const other: ArenaStreamPacket[] = [];
    const kinds = (packets: ArenaStreamPacket[]) => packets.map((packet) => packet.frame.kind);
    const subscribe = (open: typeof old.open, packets: ArenaStreamPacket[]) =>
      hub.subscribe({
        key: "current",
        backendKey: "backend",
        open,
        deliver: (packet) => packets.push(packet),
      });
    const before: ArenaStreamPacket[] = [];
    const acting = subscribe(old.open, before);
    const watching = subscribe(old.open, other);
    old.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    watching.acknowledge(other[0]!.generation, other[0]!.sequence);

    // The window that acts pauses its stream, and the action detaches the other window's.
    acting.close();
    hub.invalidateBackend("backend");
    const acted: ArenaStreamPacket[] = [];
    const reopened = subscribe(next.open, acted);
    // A retry or a reply gives a run a new session, so the engine rebuilds the whole battle for
    // every stream still open on it.
    const rebuilt = fixture();
    rebuilt.chat.canonicalSHA = "rebuilt";
    old.push({ kind: "snapshot", snapshot: rebuilt });
    next.push({ kind: "snapshot", snapshot: rebuilt });
    await settle();

    // The old stream closed when the target reopened, so only the reopened one built it.
    expect(old.counts()).toEqual({ opened: 1, closed: 1 });
    expect(kinds(other)).toEqual(["snapshot", "reset"]);
    const rejoined: ArenaStreamPacket[] = [];
    const moved = subscribe(old.open, rejoined);
    expect(kinds(rejoined)).toEqual(["snapshot"]);
    expect(rejoined[0]?.generation).toBe(acted[0]?.generation);
    expect(old.counts().opened).toBe(1);
    expect(next.counts().opened).toBe(1);
    reopened.close();
    moved.close();
  });

  it("measures a cached snapshot once for any number of joins, and a queued packet once", async () => {
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const hub = new ArenaStreamHub();
      const upstream = source();
      const packets: ArenaStreamPacket[] = [];
      const handle = hub.subscribe({
        key: "same",
        open: upstream.open,
        deliver: (packet) => packets.push(packet),
      });
      upstream.push({ kind: "snapshot", snapshot: fixture() });
      await settle();
      for (const canonicalSHA of ["b", "c", "d", "e"]) {
        const state = fixture();
        state.chat.canonicalSHA = canonicalSHA;
        upstream.push({ kind: "changes", changes: [{ kind: "state", snapshot: state }] });
      }
      await settle();
      expect(hub.counts().queued).toBe(4);
      const joined: ArenaStreamPacket[] = [];
      for (let window = 0; window < 5; window++)
        hub.subscribe({
          key: "same",
          open: upstream.open,
          deliver: (packet) => joined.push(packet),
        });
      while (packets.length < 5)
        handle.acknowledge(packets.at(-1)!.generation, packets.at(-1)!.sequence);
      handle.acknowledge(packets[4]!.generation, packets[4]!.sequence);
      expect(hub.counts()).toEqual({ streams: 1, subscribers: 6, queued: 0, bytes: 0 });

      const measured = (value: unknown) =>
        stringify.mock.calls.filter(([argument]) => argument === value).length;
      expect(joined).toHaveLength(5);
      const cached = joined[0]!.frame.kind === "snapshot" ? joined[0]!.frame.snapshot : undefined;
      expect(measured(cached)).toBe(1);
      expect(packets.slice(1).map(measured)).toEqual([1, 1, 1, 1]);
    } finally {
      stringify.mockRestore();
    }
  });

  it("waits out a window busy rendering instead of starting it over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hub = new ArenaStreamHub();
      const upstream = source();
      const packets: ArenaStreamPacket[] = [];
      const handle = hub.subscribe({
        key: "same",
        open: upstream.open,
        deliver: (packet) => packets.push(packet),
      });
      upstream.push({ kind: "snapshot", snapshot: fixture() });
      await settle();
      handle.acknowledge(packets[0]!.generation, packets[0]!.sequence);
      upstream.push({ kind: "changes", changes: [] });
      await settle();
      // Rendering the snapshot holds the next acknowledgement; the window still pings, so its
      // socket stays open and nothing here should start it over.
      vi.advanceTimersByTime(30_000);
      expect(packets.map((packet) => packet.frame.kind)).toEqual(["snapshot", "changes"]);
      expect(upstream.counts()).toEqual({ opened: 1, closed: 0 });
      handle.acknowledge(packets[1]!.generation, packets[1]!.sequence);
      upstream.push({ kind: "changes", changes: [] });
      await settle();
      expect(packets).toHaveLength(3);
      handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets a subscription its window stopped reading only after a silent socket would close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hub = new ArenaStreamHub();
      const upstream = source();
      const packets: ArenaStreamPacket[] = [];
      hub.subscribe({
        key: "same",
        open: upstream.open,
        deliver: (packet) => packets.push(packet),
      });
      upstream.push({ kind: "snapshot", snapshot: fixture() });
      await settle();
      // A window that stops responding loses its socket within the lease and its check interval.
      vi.advanceTimersByTime(
        APPLICATION_SOCKET_LEASE_MS + APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS,
      );
      expect(packets).toHaveLength(1);
      vi.advanceTimersByTime(10_000);
      expect(packets.at(-1)?.frame).toMatchObject({
        kind: "reset",
        reason: "Arena receiver stopped acknowledging updates",
      });
      await settle();
      expect(upstream.counts()).toEqual({ opened: 1, closed: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts every window over instead of handing a late one a cache past the window limit", async () => {
    const hub = new ArenaStreamHub();
    const upstream = source();
    const first: ArenaStreamPacket[] = [];
    const second: ArenaStreamPacket[] = [];
    hub.subscribe({ key: "same", open: upstream.open, deliver: (packet) => first.push(packet) });
    const oversized = { ...fixture(), history: [{ text: "x".repeat(33 * 1024 * 1024) }] };
    upstream.push({ kind: "snapshot", snapshot: oversized as ReturnType<typeof fixture> });
    await settle();
    expect(first.at(-1)?.frame.kind).toBe("snapshot");

    hub.subscribe({ key: "same", open: upstream.open, deliver: (packet) => second.push(packet) });
    await settle();
    expect(first.at(-1)?.frame).toMatchObject({ kind: "reset" });
    expect(second.some((packet) => packet.frame.kind === "snapshot")).toBe(false);
    expect(upstream.counts()).toEqual({ opened: 2, closed: 1 });
  });

  it("gives a late window the current snapshot and closes upstream only after the last window", async () => {
    const hub = new ArenaStreamHub();
    const upstream = source();
    const first: ArenaStreamPacket[] = [];
    const second: ArenaStreamPacket[] = [];
    const a = hub.subscribe({
      key: "same",
      open: upstream.open,
      deliver: (packet) => first.push(packet),
    });
    upstream.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    a.acknowledge(first[0].generation, first[0].sequence);
    const state = fixture();
    state.chat.canonicalSHA = "new";
    upstream.push({ kind: "changes", changes: [{ kind: "state", snapshot: state }] });
    await settle();
    const b = hub.subscribe({
      key: "same",
      open: upstream.open,
      deliver: (packet) => second.push(packet),
    });
    expect(upstream.counts().opened).toBe(1);
    expect(second[0].frame).toMatchObject({
      kind: "snapshot",
      snapshot: { chat: { canonicalSHA: "new" } },
    });
    a.close();
    expect(hub.counts().subscribers).toBe(1);
    b.close();
    await settle();
    expect(hub.counts()).toEqual({ streams: 0, subscribers: 0, queued: 0, bytes: 0 });
    expect(upstream.counts().closed).toBe(1);
  });
  it("isolates a receiver that does not acknowledge and ignores stale acknowledgements", async () => {
    const hub = new ArenaStreamHub();
    const upstream = source();
    const slow: ArenaStreamPacket[] = [];
    const fast: ArenaStreamPacket[] = [];
    hub.subscribe({ key: "same", open: upstream.open, deliver: (packet) => slow.push(packet) });
    const b = hub.subscribe({
      key: "same",
      open: upstream.open,
      deliver: (packet) => fast.push(packet),
    });
    upstream.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    for (let i = 0; i < 258; i++) {
      const last = fast.at(-1)!;
      b.acknowledge(last.generation, last.sequence);
      b.acknowledge("old", last.sequence + 1);
      upstream.push({ kind: "changes", changes: [] });
      await settle();
    }
    expect(slow).toHaveLength(2);
    expect(slow[1].frame.kind).toBe("reset");
    expect(fast).toHaveLength(259);
    expect(hub.counts().subscribers).toBe(1);
    b.close();
    await settle();
    expect(hub.counts().streams).toBe(0);
  });
  it("uses separate targets and resets subscribers when the backend closes", async () => {
    const hub = new ArenaStreamHub();
    const packets: ArenaStreamPacket[] = [];
    async function* closed() {
      yield { kind: "snapshot" as const, snapshot: fixture() };
    }
    hub.subscribe({ key: "current", open: closed, deliver: (packet) => packets.push(packet) });
    hub.subscribe({ key: "historical", open: closed, deliver: (packet) => packets.push(packet) });
    await settle();
    expect(packets.filter((packet) => packet.frame.kind === "reset")).toHaveLength(2);
    expect(hub.counts().streams).toBe(0);
  });
  it("passes on why the backend ended, so a window can stop retrying a battle too large to load", async () => {
    const hub = new ArenaStreamHub();
    const packets: ArenaStreamPacket[] = [];
    async function* tooLarge() {
      yield {
        kind: "reset" as const,
        reason: "This battle is too large to load",
        code: "chat_too_large" as const,
      };
    }
    hub.subscribe({ key: "current", open: tooLarge, deliver: (packet) => packets.push(packet) });
    await settle();
    expect(packets.map((packet) => packet.frame)).toEqual([
      { kind: "reset", reason: "This battle is too large to load", code: "chat_too_large" },
    ]);
    expect(hub.counts().streams).toBe(0);
  });
  it("tells a window the engine cannot start off loopback, so it stops reconnecting", async () => {
    const hub = new ArenaStreamHub();
    const packets: ArenaStreamPacket[] = [];
    // oxlint-disable-next-line require-yield -- the engine fails before its first frame.
    async function* refused(): AsyncGenerator<ArenaStreamFrame> {
      throw new Error("start failed", { cause: new ArenaLoopbackRequiredError() });
    }
    hub.subscribe({ key: "current", open: refused, deliver: (packet) => packets.push(packet) });
    await settle();
    expect(packets.map((packet) => packet.frame)).toEqual([
      {
        kind: "reset",
        reason: new ArenaLoopbackRequiredError().message,
        code: "loopback_required",
      },
    ]);
  });
  it("keeps the initial snapshot outside the 4 MiB pending-change limit", async () => {
    const hub = new ArenaStreamHub();
    const upstream = source();
    const packets: ArenaStreamPacket[] = [];
    hub.subscribe({ key: "large", open: upstream.open, deliver: (packet) => packets.push(packet) });
    upstream.push({
      kind: "snapshot",
      snapshot: { ...fixture(), largeFixture: "x".repeat(5 * 1024 * 1024) },
    });
    await settle();
    expect(packets).toHaveLength(1);
    expect(packets[0].frame.kind).toBe("snapshot");
    upstream.push({
      kind: "changes",
      changes: [
        { kind: "state", snapshot: { ...fixture(), largeFixture: "x".repeat(4 * 1024 * 1024) } },
      ],
    });
    await settle();
    expect(packets[1].frame.kind).toBe("reset");
    expect(hub.counts()).toEqual({ streams: 0, subscribers: 0, queued: 0, bytes: 0 });
  });

  it("invalidates cached pre-action snapshots while another window remains open", async () => {
    const hub = new ArenaStreamHub();
    const old = source();
    const next = source();
    const received: ArenaStreamPacket[] = [];
    hub.subscribe({
      key: "current",
      backendKey: "backend",
      open: old.open,
      deliver: (packet) => received.push(packet),
    });
    old.push({ kind: "snapshot", snapshot: fixture() });
    await settle();
    hub.invalidateBackend("backend");
    const afterAction: ArenaStreamPacket[] = [];
    const handle = hub.subscribe({
      key: "current",
      backendKey: "backend",
      open: next.open,
      deliver: (packet) => afterAction.push(packet),
    });
    expect(afterAction).toEqual([]);
    const current = fixture();
    current.chat.canonicalSHA = "after-action";
    next.push({ kind: "snapshot", snapshot: current });
    await settle();
    expect(afterAction[0].frame).toMatchObject({
      snapshot: { chat: { canonicalSHA: "after-action" } },
    });
    expect(afterAction[0].generation).not.toBe(received[0].generation);
    handle.close();
  });
});
