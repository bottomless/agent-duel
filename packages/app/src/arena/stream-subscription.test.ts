import type { ArenaDatabaseUpgrade } from "@getpaseo/protocol/arena-upgrade";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ArenaSnapshotSchema, type ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  ArenaStreamPacketSchema,
  applyArenaChanges,
  type ArenaStreamPacket,
} from "@getpaseo/protocol/arena/stream";
import {
  ArenaSubscription,
  arenaSubscription,
  showRetriedSummary,
  type ArenaStreamClient,
} from "./stream-subscription";
import { RefusalShownElsewhereError } from "@/composer/submit";
import { ArenaChatTooLargeError } from "./chat-too-large";
import { ArenaLoopbackRequiredError } from "./loopback-required";
import { arenaRunStatusLabel } from "./run-stats";
import { prepareSingleAgentChat } from "./chat-repository";

class Client implements ArenaStreamClient {
  isConnected = true;
  upgrade: ArenaDatabaseUpgrade | null = null;
  private statusListeners = new Set<() => void>();
  getLastServerInfoMessage() {
    return { arenaDatabaseUpgrade: this.upgrade };
  }
  on(_type: "status", listener: () => void) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }
  status(upgrade: ArenaDatabaseUpgrade | null) {
    this.upgrade = upgrade;
    for (const listener of this.statusListeners) listener();
  }
  subscriptions: string[] = [];
  unsubscriptions: string[] = [];
  acknowledgements: number[] = [];
  listener: Parameters<ArenaStreamClient["subscribeArenaUpdates"]>[0] | undefined;
  connection: Parameters<ArenaStreamClient["subscribeConnectionStatus"]>[0] | undefined;
  subscribeArenaUpdates(listener: Parameters<ArenaStreamClient["subscribeArenaUpdates"]>[0]) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }
  subscribeConnectionStatus(
    listener: Parameters<ArenaStreamClient["subscribeConnectionStatus"]>[0],
  ) {
    this.connection = listener;
    listener({ status: this.isConnected ? "connected" : "disconnected" });
    return () => {
      this.connection = undefined;
    };
  }
  async arenaStreamSubscribe(_agent: string, id: string) {
    this.subscriptions.push(id);
  }
  async arenaStreamUnsubscribe(id: string) {
    this.unsubscriptions.push(id);
  }
  async arenaStreamAck(_id: string, _generation: string, sequence: number) {
    this.acknowledgements.push(sequence);
  }
  emit(packet: ArenaStreamPacket, subscriptionId = this.subscriptions.at(-1)!) {
    this.listener?.({ ...packet, subscriptionId });
  }
}
function snapshot() {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "ready",
      canonicalSessionID: "s",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    history: [],
    events: [],
    runs: [],
  });
}
const baseline = (): ArenaStreamPacket => ({
  generation: "g",
  sequence: 1,
  frame: { kind: "snapshot", snapshot: snapshot() },
});

describe("Arena UI subscription", () => {
  it("reopens a non-Git chat's watch after setup and surfaces the previous Frontier rating before sending", async () => {
    const client = new Client();
    const publish = vi.fn();
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, publish);
    const off = stream.retain();
    try {
      await Promise.resolve();
      client.emit({
        generation: "no-repository",
        sequence: 1,
        frame: { kind: "reset", reason: "No battle repository", code: "not_battle_repository" },
      });
      const initializeProjectGit = vi.fn(async () => ({ error: null }));
      const watching = Promise.withResolvers<void>();
      const sendPrompt = vi.fn();
      const sent = prepareSingleAgentChat({
        client: {
          inspectProjectGit: async () => ({ state: "not_git", error: null }),
          initializeProjectGit,
          trustProjectGit: async () => ({ error: null }),
        },
        cwd: "/project",
        confirm: async () => true,
        refresh: () => {
          const refreshed = stream.refresh();
          watching.resolve();
          return refreshed;
        },
      }).then(sendPrompt);
      await watching.promise;
      expect(initializeProjectGit).toHaveBeenCalledExactlyOnceWith("/project");
      expect(client.subscriptions).toHaveLength(2);
      const restored = snapshot();
      restored.singleAgent = {
        id: "saved-rating",
        modelSize: "frontier",
        ratingRequired: true,
        completed: true,
        stopped: false,
        revealed: false,
      };
      client.emit({
        generation: "restored",
        sequence: 1,
        frame: { kind: "snapshot", snapshot: restored },
      });
      await expect(sent).rejects.toBeInstanceOf(RefusalShownElsewhereError);
      expect(publish).toHaveBeenLastCalledWith(restored);
      expect(sendPrompt).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("leaves a non-Git chat quiet across retry and reopening, then watches a battle", async () => {
    vi.useFakeTimers();
    const client = new Client();
    const received: unknown[] = [];
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      received.push(state),
    );
    let off = stream.retain();
    const noRepository = () =>
      client.emit(
        ArenaStreamPacketSchema.parse({
          generation: "no-repository",
          sequence: 1,
          frame: {
            kind: "reset",
            reason: "No battle repository",
            code: "not_battle_repository",
          },
        }),
      );
    try {
      await Promise.resolve();
      noRepository();
      await vi.advanceTimersByTimeAsync(70_000);
      expect(stream.getError()).toBeNull();
      expect(client.subscriptions).toHaveLength(1);
      expect(received).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      client.isConnected = false;
      client.connection?.({ status: "disconnected" });
      await vi.advanceTimersByTimeAsync(70_000);
      expect(stream.getError()).toBeNull();
      client.isConnected = true;
      client.connection?.({ status: "connected" });
      expect(client.subscriptions).toHaveLength(1);

      const retry = stream.refresh();
      noRepository();
      await expect(retry).resolves.toEqual({ isError: false });
      off();
      await Promise.resolve();
      off = stream.retain();
      await Promise.resolve();
      noRepository();
      await vi.advanceTimersByTimeAsync(70_000);
      expect(stream.getError()).toBeNull();
      expect(client.subscriptions).toHaveLength(3);

      // Starting a battle initializes Git and resumes the subscription after its mutation.
      const resume = stream.pause();
      resume();
      const battle = snapshot();
      battle.chat.status = "battle_active";
      battle.chat.activeTurnID = "turn";
      battle.turn = {
        id: "turn",
        index: 1,
        state: "running",
        prompt: "hello",
        baseSHA: "sha",
        comparisonState: "pending",
        canVote: false,
        canTie: false,
        canDiscardBattle: false,
        canResumeBattle: false,
        canRetry: false,
        canRetryResolution: false,
        revealed: false,
        createdAt: "now",
        updatedAt: "now",
      };
      client.emit({ generation: "g", sequence: 1, frame: { kind: "snapshot", snapshot: battle } });
      expect(received).toHaveLength(1);
      for (let attempt = 0; attempt < 3; attempt++) {
        client.emit({
          generation: "g",
          sequence: 2,
          frame: { kind: "reset", reason: "Arena stream disconnected" },
        });
        await vi.advanceTimersByTimeAsync(1_000 * 2 ** attempt);
      }
      expect(stream.getError()?.message).toBe("Arena stream disconnected");
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it("publishes renewed activity and ignores old packets after reconnect and chat return", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T10:02:00Z"));
    const client = new Client();
    const states: ReturnType<typeof snapshot>[] = [];
    const old = snapshot();
    old.runs = [
      {
        id: "run",
        side: "a",
        sessionID: "session",
        descendantSessionIDs: [],
        worktree: "/tmp/run",
        worktreeName: "run",
        worktreeActive: true,
        runState: "pending",
        durationMs: null,
        selectable: false,
        applicable: false,
        startedAt: "2026-09-25T10:00:00Z",
        lastEventAt: "2026-09-25T10:00:00Z",
        messages: [],
        parts: {},
      },
    ];
    const fresh = { ...old, runs: [{ ...old.runs[0]!, lastEventAt: new Date().toISOString() }] };
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      states.push(state),
    );
    let off = stream.retain();
    try {
      await Promise.resolve();
      const oldId = client.subscriptions.at(-1)!;
      client.emit({ generation: "old", sequence: 1, frame: { kind: "snapshot", snapshot: old } });
      expect(arenaRunStatusLabel(states.at(-1)!.runs[0]!, Date.now())).toBe("No recent activity");
      client.emit({
        generation: "old",
        sequence: 2,
        frame: { kind: "changes", changes: [{ kind: "state", snapshot: fresh }] },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(arenaRunStatusLabel(states.at(-1)!.runs[0]!, Date.now())).toBe("Working");
      client.isConnected = false;
      client.connection?.({ status: "disconnected" });
      client.isConnected = true;
      client.connection?.({ status: "connected" });
      await vi.advanceTimersByTimeAsync(1000);
      client.emit({ generation: "new", sequence: 1, frame: { kind: "snapshot", snapshot: fresh } });
      client.emit(
        { generation: "old", sequence: 3, frame: { kind: "snapshot", snapshot: old } },
        oldId,
      );
      expect(states.at(-1)!.runs[0]!.lastEventAt).toBe(fresh.runs[0]!.lastEventAt);
      off();
      await Promise.resolve();
      off = stream.retain();
      await Promise.resolve();
      const complete = { ...fresh, runs: [{ ...fresh.runs[0]!, runState: "complete" as const }] };
      client.emit({
        generation: "returned",
        sequence: 1,
        frame: { kind: "snapshot", snapshot: complete },
      });
      expect(arenaRunStatusLabel(states.at(-1)!.runs[0]!, Date.now())).toBe("Finished");
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it("coalesces transient ownership changes without another snapshot subscription", async () => {
    const client = new Client();
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
    const first = stream.retain();
    await Promise.resolve();
    client.emit(baseline());
    first();
    const second = stream.retain();
    second();
    const final = stream.retain();
    await Promise.resolve();
    expect(client.subscriptions).toHaveLength(1);
    expect(client.unsubscriptions).toHaveLength(0);
    final();
    await Promise.resolve();
    expect(client.unsubscriptions).toHaveLength(1);
  });

  it("shows retry state when opened offline and resumes after the daemon connects", async () => {
    vi.useFakeTimers();
    try {
      const client = new Client();
      client.isConnected = false;
      const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
      const off = stream.retain();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(stream.getError()?.message).toContain("unavailable");
      expect(client.subscriptions).toHaveLength(0);
      client.isConnected = true;
      client.connection?.({ status: "connected" });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(client.subscriptions).toHaveLength(1);
      client.emit(baseline());
      expect(stream.getError()).toBeNull();
      off();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds first-snapshot waits, exposes persistent failure, and clears retry timers on release", async () => {
    vi.useFakeTimers();
    try {
      const client = new Client();
      const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
      const off = stream.retain();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.unsubscriptions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.subscriptions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(30_000 + 2_000 + 30_000);
      expect(stream.getError()?.message).toContain("timed out");
      stream.retry();
      expect(stream.getError()).toBeNull();
      client.emit(baseline());
      expect(vi.getTimerCount()).toBe(0);
      off();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a stale reset from an old sequence or generation", async () => {
    const client = new Client();
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
    const off = stream.retain();
    await Promise.resolve();
    client.emit(baseline());
    client.emit({ generation: "g", sequence: 1, frame: { kind: "reset", reason: "old" } });
    client.emit({ generation: "previous", sequence: 99, frame: { kind: "reset", reason: "old" } });
    expect(client.unsubscriptions).toHaveLength(0);
    client.emit({ generation: "g", sequence: 3, frame: { kind: "reset", reason: "overflow" } });
    expect(client.unsubscriptions).toHaveLength(1);
    off();
    await Promise.resolve();
  });

  it("stops retrying a battle too large to load and says so, until Retry", async () => {
    vi.useFakeTimers();
    try {
      const client = new Client();
      const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
      const off = stream.retain();
      await Promise.resolve();
      client.emit({
        generation: "g",
        sequence: 1,
        frame: { kind: "reset", reason: "too long", code: "chat_too_large" },
      });
      expect(stream.getError()).toBeInstanceOf(ArenaChatTooLargeError);
      expect(stream.getError()?.message).toContain("Start a new chat");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.subscriptions).toHaveLength(1);
      stream.retry();
      expect(client.subscriptions).toHaveLength(2);
      expect(stream.getError()).toBeNull();
      off();
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops reconnecting when the daemon listens off loopback, from a reset or a refused subscribe", async () => {
    vi.useFakeTimers();
    try {
      const loopback =
        "Hosted Arena requires a loopback TCP connection to the daemon. Configure the daemon to listen on 127.0.0.1 or [::1].";
      const client = new Client();
      const refusal = Object.assign(new Error(`${loopback} code=arena_loopback_required`), {
        code: "arena_loopback_required",
        userMessage: loopback,
      });
      let refuse = false;
      const subscribe = client.arenaStreamSubscribe.bind(client);
      client.arenaStreamSubscribe = async (agent: string, id: string) => {
        await subscribe(agent, id);
        if (refuse) throw refusal;
      };
      const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
      const off = stream.retain();
      await Promise.resolve();
      client.emit({
        generation: "g",
        sequence: 1,
        frame: { kind: "reset", reason: loopback, code: "loopback_required" },
      });
      expect(stream.getError()).toBeInstanceOf(ArenaLoopbackRequiredError);
      expect(stream.getError()?.message).toBe(loopback);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.subscriptions).toHaveLength(1);

      refuse = true;
      stream.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(stream.getError()).toBeInstanceOf(ArenaLoopbackRequiredError);
      expect(stream.getError()?.message).toBe(loopback);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.subscriptions).toHaveLength(2);
      off();
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares ownership and keeps the connection until the last consumer leaves", async () => {
    vi.useFakeTimers();
    try {
      const client = new Client();
      const received: unknown[] = [];
      const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
        received.push(state),
      );
      const a = stream.retain();
      const b = stream.retain();
      await Promise.resolve();
      expect(client.subscriptions).toHaveLength(1);
      client.emit(baseline());
      a();
      expect(client.unsubscriptions).toHaveLength(0);
      client.emit({ generation: "g", sequence: 2, frame: { kind: "changes", changes: [] } });
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toHaveLength(2);
      b();
      await Promise.resolve();
      expect(client.unsubscriptions).toHaveLength(1);
      expect(client.listener).toBeUndefined();
      expect(client.connection).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("ignores duplicates and reopens after a gap without clearing content", async () => {
    const client = new Client();
    const received: unknown[] = [];
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      received.push(state),
    );
    const off = stream.retain();
    await Promise.resolve();
    client.emit(baseline());
    client.emit(baseline());
    expect(received).toHaveLength(1);
    client.emit({ generation: "g", sequence: 3, frame: { kind: "changes", changes: [] } });
    expect(client.unsubscriptions).toHaveLength(1);
    expect(received).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    expect(client.subscriptions).toHaveLength(2);
    client.emit({ ...baseline(), generation: "new" });
    expect(received).toHaveLength(2);
    off();
    await Promise.resolve();
  });
  it("invalidates the old generation during an action and resumes even after failure", async () => {
    const client = new Client();
    const received: unknown[] = [];
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      received.push(state),
    );
    const off = stream.retain();
    await Promise.resolve();
    const old = client.subscriptions[0];
    client.emit(baseline());
    const resume = stream.pause();
    client.emit({ ...baseline(), sequence: 2 }, old);
    expect(received).toHaveLength(1);
    resume();
    resume();
    expect(client.subscriptions).toHaveLength(2);
    client.emit({ ...baseline(), sequence: 3 }, old);
    expect(received).toHaveLength(1);
    client.emit({ ...baseline(), generation: "new" });
    expect(received).toHaveLength(2);
    off();
    await Promise.resolve();
  });
});

describe("Arena stream publishing", () => {
  /** Ten state changes after the baseline, as the engine sends them while a render runs. */
  function burst() {
    return Array.from({ length: 10 }, (_, index) => {
      const state = snapshot();
      state.chat.canonicalSHA = `sha-${index + 2}`;
      return {
        generation: "g",
        sequence: index + 2,
        frame: { kind: "changes" as const, changes: [{ kind: "state" as const, snapshot: state }] },
      };
    });
  }

  it("draws a burst of changes once and still acknowledges every packet", async () => {
    vi.useFakeTimers();
    const client = new Client();
    const published: ArenaSnapshot[] = [];
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      published.push(state),
    );
    const off = stream.retain();
    try {
      await Promise.resolve();
      const base = snapshot();
      client.emit({ generation: "g", sequence: 1, frame: { kind: "snapshot", snapshot: base } });
      expect(published).toHaveLength(1);
      const packets = burst();
      for (const packet of packets) client.emit(packet);
      // Each packet is acknowledged as it lands, so the daemon keeps sending while nothing redraws.
      expect(client.acknowledgements).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      expect(published).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(published).toHaveLength(2);
      expect(published[1]).toStrictEqual(
        packets.reduce((state, packet) => applyArenaChanges(state, packet.frame.changes), base),
      );
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it("draws a snapshot at once, in place of changes still waiting", async () => {
    vi.useFakeTimers();
    const client = new Client();
    const published: ArenaSnapshot[] = [];
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, (state) =>
      published.push(state),
    );
    const off = stream.retain();
    try {
      await Promise.resolve();
      client.emit(baseline());
      client.emit(burst()[0]!);
      const rebuilt = snapshot();
      rebuilt.chat.canonicalSHA = "rebuilt";
      client.emit({ generation: "g", sequence: 3, frame: { kind: "snapshot", snapshot: rebuilt } });
      expect(published.map((state) => state.chat.canonicalSHA)).toEqual(["sha", "rebuilt"]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(published).toHaveLength(2);
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });

  it("never draws changes from before a battle action over its answer", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { structuralSharing: false } },
    });
    const queryKey = ["arena", "session", "server", "agent"];
    const client = new Client();
    const stream = arenaSubscription(queryClient, client, "agent", { kind: "current" }, queryKey);
    const off = stream.retain();
    try {
      await Promise.resolve();
      client.emit(baseline());
      for (const packet of burst()) client.emit(packet);
      const writes = vi.spyOn(queryClient, "setQueryData");
      // The action pauses the stream, then writes its answer before the stream resumes.
      const resume = stream.pause();
      const answer = snapshot();
      answer.chat.canonicalSHA = "answer";
      queryClient.setQueryData(queryKey, answer);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(queryKey)).toBe(answer);
      resume();
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  });
});

describe("Arena resnapshots", () => {
  /** A battle whose sides each worked `steps` steps, one message and one part each. */
  function worked(steps: number) {
    const battle = snapshot();
    battle.runs = ["a", "b"].map((side) => ({
      id: side,
      side: side === "a" ? "a" : "b",
      sessionID: side,
      descendantSessionIDs: [],
      worktree: "/tmp/" + side,
      worktreeName: side,
      worktreeActive: true,
      runState: "pending",
      durationMs: null,
      selectable: false,
      applicable: false,
      canRetry: false,
      messages: Array.from({ length: steps }, (_, step) => ({
        id: `m${step}`,
        sessionID: side,
        role: "assistant",
      })),
      parts: Object.fromEntries(
        Array.from({ length: steps }, (_, step) => [
          `m${step}`,
          [
            {
              id: `p${step}`,
              messageID: `m${step}`,
              sessionID: side,
              type: "tool",
              state: { status: "completed", input: { step } },
            },
          ],
        ]),
      ),
    }));
    return battle;
  }
  const decoded = (battle: ArenaSnapshot): ArenaSnapshot => JSON.parse(JSON.stringify(battle));
  /** How many parts of `next` are not objects `previous` already held. */
  function replacedParts(previous: ArenaSnapshot | undefined, next: ArenaSnapshot | undefined) {
    const held = new Set(
      (previous?.runs ?? []).flatMap((run) => Object.values(run.parts ?? {}).flat()),
    );
    return (next?.runs ?? [])
      .flatMap((run) => Object.values(run.parts ?? {}).flat())
      .filter((part) => !held.has(part)).length;
  }

  it("keeps what is on screen when a battle action or a return resubscribes", async () => {
    // The stream query turns structural sharing off (use-arena-stream.ts).
    const queryClient = new QueryClient({
      defaultOptions: { queries: { structuralSharing: false } },
    });
    const queryKey = ["arena", "session", "server", "agent"];
    const shown = () => queryClient.getQueryData<ArenaSnapshot>(queryKey);
    const client = new Client();
    const battle = worked(500);
    const stream = arenaSubscription(queryClient, client, "agent", { kind: "current" }, queryKey);
    let off = stream.retain();
    await Promise.resolve();
    client.emit({ generation: "g", sequence: 1, frame: { kind: "snapshot", snapshot: battle } });
    const onScreen = shown();
    expect(onScreen).toBe(battle);

    // A battle action pauses the stream; its new subscription starts with a full snapshot.
    stream.pause()();
    const again = decoded(battle);
    expect(replacedParts(onScreen, again)).toBe(1_000);
    client.emit({
      generation: "action",
      sequence: 1,
      frame: { kind: "snapshot", snapshot: again },
    });
    expect(replacedParts(onScreen, shown())).toBe(0);
    expect(shown()).toBe(onScreen);

    // Hiding the chat drops the subscription; the one that opens on return reads the screen.
    off();
    await Promise.resolve();
    const reopened = arenaSubscription(queryClient, client, "agent", { kind: "current" }, queryKey);
    expect(reopened).not.toBe(stream);
    off = reopened.retain();
    await Promise.resolve();
    const returned = decoded(battle);
    const failed = {
      id: "p7",
      messageID: "m7",
      sessionID: "a",
      type: "tool",
      state: { status: "error" },
    };
    returned.runs[0].parts = { ...returned.runs[0].parts, m7: [failed] };
    client.emit({
      generation: "back",
      sequence: 1,
      frame: { kind: "snapshot", snapshot: returned },
    });
    expect(replacedParts(onScreen, shown())).toBe(1);
    expect(shown()).toStrictEqual(returned);
    expect(shown()?.runs[1]).toBe(onScreen?.runs[1]);
    off();
    await Promise.resolve();
  });
});

it.each([false, true])(
  "snapshot and refresh deadlines only extend during upgrade: %s",
  async (upgrading) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const client = new Client();
    const stream = new ArenaSubscription(client, "agent", { kind: "current" }, () => {});
    const off = stream.retain();
    try {
      await Promise.resolve();
      const refresh = stream.refresh();
      let settled = false;
      void refresh.then(() => {
        settled = true;
        return undefined;
      });
      const subscriptions = client.subscriptions.length;
      await vi.advanceTimersByTimeAsync(10_000);
      if (upgrading) client.status({ startedAt: 0, deadline: 600_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBe(!upgrading);
      if (upgrading) {
        client.status(null);
        await vi.advanceTimersByTimeAsync(599_999);
        expect(settled).toBe(false);
        expect(client.subscriptions).toHaveLength(subscriptions);
        expect(stream.getError()).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect((await refresh).isError).toBe(true);
    } finally {
      off();
      await Promise.resolve();
      vi.useRealTimers();
    }
  },
);

describe("a retried summary's answer", () => {
  const chatKey = ["arena", "session", "server", "agent"];
  const turnKey = (turnId: string) => ["arena", "turn", "server", "agent", turnId];
  /** The chat as the engine answers a summary retry: its current battle, last in its history. */
  function current(turnId: string) {
    const chat = snapshot();
    chat.turn = {
      id: turnId,
      index: 2,
      state: "complete",
      prompt: "latest",
      baseSHA: "sha",
      comparisonState: "pending",
      canVote: false,
      canTie: false,
      canDiscardBattle: false,
      canResumeBattle: false,
      canRetry: false,
      canRetryResolution: false,
      revealed: true,
      createdAt: "t",
      updatedAt: "t",
    };
    chat.history = [
      { id: "older", index: 1, state: "complete", createdAt: "t", updatedAt: "t" },
      { id: turnId, index: 2, state: "complete", createdAt: "t", updatedAt: "t" },
    ];
    return chat;
  }

  it("goes to the shown battle and the chat when it is the chat's latest battle", () => {
    const queryClient = new QueryClient();
    const answer = current("latest");
    showRetriedSummary(
      queryClient,
      { turnId: "latest", turnKey: turnKey("latest"), chatKey },
      answer,
    );
    expect(queryClient.getQueryData(turnKey("latest"))).toBe(answer);
    expect(queryClient.getQueryData(chatKey)).toBe(answer);
  });

  it("leaves an older shown battle and the chat as they are", () => {
    const queryClient = new QueryClient();
    const shown = snapshot();
    queryClient.setQueryData(turnKey("older"), shown);
    showRetriedSummary(
      queryClient,
      { turnId: "older", turnKey: turnKey("older"), chatKey },
      current("latest"),
    );
    expect(queryClient.getQueryData(turnKey("older"))).toBe(shown);
    expect(queryClient.getQueryData(chatKey)).toBeUndefined();
  });
});
