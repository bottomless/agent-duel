import { arenaUpgradeTimeout, type ArenaDatabaseUpgrade } from "@getpaseo/protocol/arena-upgrade";
import { i18n } from "@/i18n/i18next";
import {
  applyArenaChanges,
  mergeArenaAnswer,
  reconcileArenaSnapshot,
  type ArenaStreamPacket,
  type ArenaStreamTarget,
} from "@getpaseo/protocol/arena/stream";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ArenaChatTooLargeError } from "./chat-too-large";
import { ArenaLoopbackRequiredError, arenaLoopbackRequired } from "./loopback-required";

export interface ArenaStreamClient {
  readonly isConnected: boolean;
  getLastServerInfoMessage(): { arenaDatabaseUpgrade?: ArenaDatabaseUpgrade | null } | null;
  on(type: "status", listener: () => void): () => void;
  subscribeArenaUpdates(
    listener: (packet: ArenaStreamPacket & { subscriptionId: string }) => void,
  ): () => void;
  subscribeConnectionStatus(listener: (state: { status: string }) => void): () => void;
  arenaStreamSubscribe(
    agentId: string,
    subscriptionId: string,
    target: ArenaStreamTarget,
  ): Promise<void>;
  arenaStreamUnsubscribe(subscriptionId: string): Promise<void>;
  arenaStreamAck(subscriptionId: string, generation: string, sequence: number): Promise<void>;
}

/**
 * How often a checkout stopped on conflicts is re-read while a callout stands over it.
 *
 * Everything else about a chat reaches the app as a push: the daemon writes it and the stream
 * carries it. Conflicts are the exception, because the thing that clears them is a file on disk.
 * Resolving them writes nothing the daemon can hear -- not from the user's own terminal, and not
 * from the agent the callout offered, whose edits are ordinary file writes either way. Nothing is
 * pushed, so the callout would stand over a resolved checkout until the next reload.
 *
 * Both callouts wait on the same kind of answer and so share the clock: a conflicted trunk, and a
 * promotion parked on the markers the winner left. This is the one thing still asked for on a
 * timer, and only while one of them is up.
 */
const CONFLICT_REFRESH_MS = 5_000;

/**
 * How long a change waits to be drawn; every change that lands meanwhile is drawn with it.
 *
 * The daemon sends the next packet only once this one is acknowledged, and the app acknowledges a
 * packet as soon as it is applied. A long battle can take longer to render than the engine's
 * 100 ms flush, and the daemon queues what arrives meanwhile, up to 256 packets before it resets
 * the stream. Drawn one by one, the window took one packet per render and the queue only grew.
 * A timer rather than an animation frame: after a long task the next frame comes too soon to drain
 * much, and a hidden window gets none.
 */
const PUBLISH_INTERVAL_MS = 50;

export class ArenaSubscription {
  private consumers = 0;
  private conflictWatchers = 0;
  private conflictTimer: ReturnType<typeof setInterval> | undefined;
  private ownershipScheduled = false;
  private pauses = 0;
  private id: string | null = null;
  private generation: string | null = null;
  private sequence = -1;
  private snapshot: ArenaSnapshot | undefined;
  private cancelBaselineTimeout: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private offUpdates: (() => void) | undefined;
  private offConnection: (() => void) | undefined;
  private failures = 0;
  private notBattleRepository = false;
  private error: Error | null = null;
  private answeredAt = 0;
  private readonly waiters = new Set<
    (result: { isError: boolean; data?: ArenaSnapshot }) => void
  >();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly client: ArenaStreamClient,
    private readonly agentId: string,
    private readonly target: ArenaStreamTarget,
    private readonly publish: (snapshot: ArenaSnapshot) => void,
    private readonly idle?: () => void,
    /** What the panes show now, which can be an action's answer or outlive this subscription. */
    private readonly shown?: () => ArenaSnapshot | undefined,
  ) {}

  getError = () => this.error;
  /** Only a live baseline can establish that this pane viewed a turn before its limit. */
  getUnlimitedTurnID = () =>
    this.generation && !this.snapshot?.turn?.spendingLimit ? this.snapshot?.turn?.id : undefined;
  /**
   * When the daemon last sent a snapshot; 0 before the first. A snapshot that repeats what the panes
   * show is not written to the query, so the query's update time does not tell that it came.
   */
  getAnsweredAt = () => this.answeredAt;
  listen = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private setError(error: Error | null) {
    this.error = error;
    for (const listener of this.listeners) listener();
  }

  private reconcileOwnership() {
    if (this.ownershipScheduled) return;
    this.ownershipScheduled = true;
    queueMicrotask(() => {
      this.ownershipScheduled = false;
      if (this.consumers) {
        if (this.offUpdates) return;
        this.notBattleRepository = false;
        this.offUpdates = this.client.subscribeArenaUpdates((packet) => {
          if (packet.subscriptionId === this.id) this.receive(packet);
        });
        this.offConnection = this.client.subscribeConnectionStatus((state) => {
          if (this.notBattleRepository) return;
          if (state.status === "connected") {
            if (!this.id && !this.timer) this.connect();
          } else if (!this.timer) this.recover(new Error(i18n.t("arena.connectionInterrupted")));
        });
        return;
      }
      this.disconnect();
      for (const finish of this.waiters) finish({ isError: true, data: this.snapshot });
      this.snapshot = undefined;
      this.offUpdates?.();
      this.offConnection?.();
      this.offUpdates = undefined;
      this.offConnection = undefined;
      this.idle?.();
    });
  }

  retain(): () => void {
    this.consumers += 1;
    // Retained panels can exchange ownership several times in one React commit.
    this.reconcileOwnership();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.consumers -= 1;
      this.reconcileOwnership();
    };
  }

  /**
   * Re-reads the chat every `CONFLICT_REFRESH_MS` while any caller holds a watch. Every pane of an
   * open chat reads the same conflicts; one clock per subscription keeps that to one resubscribe
   * per period instead of one per pane.
   */
  watchConflicts(): () => void {
    this.conflictWatchers += 1;
    this.conflictTimer ??= setInterval(() => void this.refresh(), CONFLICT_REFRESH_MS);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.conflictWatchers -= 1;
      if (this.conflictWatchers) return;
      clearInterval(this.conflictTimer);
      this.conflictTimer = undefined;
    };
  }

  pause(): () => void {
    this.pauses += 1;
    this.disconnect();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pauses -= 1;
      if (!this.pauses) this.connect();
    };
  }

  refresh = (): Promise<{ isError: boolean; data?: ArenaSnapshot }> =>
    new Promise((resolve) => {
      // Both timeout and delivery converge here; deleting the waiter makes delivery one-shot.
      let finished = false;
      let cancelTimeout = () => {};
      const finish = (result: { isError: boolean; data?: ArenaSnapshot }) => {
        if (finished) return;
        finished = true;
        cancelTimeout();
        this.waiters.delete(finish);
        // oxlint-disable-next-line promise/no-multiple-resolved -- finished guards timeout and delivery.
        resolve(result);
      };
      cancelTimeout = this.upgradeTimeout(() => finish({ isError: true, data: this.snapshot }));
      this.waiters.add(finish);
      this.retry();
    });

  retry = () => {
    this.disconnect();
    this.failures = 0;
    this.setError(null);
    this.connect();
  };

  private disconnect() {
    this.cancelBaselineTimeout?.();
    this.cancelBaselineTimeout = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // A battle action pauses the stream and then writes its answer; a draw still waiting would
    // put the changes from before the action back over it.
    this.cancelPublish();
    const id = this.id;
    this.id = null;
    this.generation = null;
    this.sequence = -1;
    if (id && this.client.isConnected) void this.client.arenaStreamUnsubscribe(id).catch(() => {});
  }

  private connect() {
    if (!this.consumers || this.pauses || this.id) return;
    if (!this.offUpdates) {
      this.reconcileOwnership();
      return;
    }
    if (!this.client.isConnected) {
      this.recover(new Error(i18n.t("arena.connectionUnavailable")));
      return;
    }
    const id = globalThis.crypto.randomUUID();
    this.notBattleRepository = false;
    this.id = id;
    this.cancelBaselineTimeout = this.upgradeTimeout(() => {
      if (this.id === id) this.recover(new Error(i18n.t("arena.snapshotTimeout")));
    });
    void this.client.arenaStreamSubscribe(this.agentId, id, this.target).catch((error: unknown) => {
      if (this.id !== id) return;
      const refused = arenaLoopbackRequired(error);
      if (refused) this.stop(refused);
      else this.recover(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private upgradeTimeout(onTimeout: () => void): () => void {
    return arenaUpgradeTimeout({
      timeoutMs: 30_000,
      getUpgrade: () => this.client.getLastServerInfoMessage()?.arenaDatabaseUpgrade ?? null,
      subscribe: (listener) => this.client.on("status", listener),
      onTimeout,
    });
  }

  /** An answer every reconnect would repeat; Retry still asks again. */
  private stop(error: Error) {
    this.disconnect();
    this.failures = 0;
    this.setError(error);
  }

  private recover(error: Error) {
    this.disconnect();
    if (!this.consumers || this.pauses) return;
    this.failures += 1;
    if (this.failures >= 3) this.setError(error);
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.failures - 1, 5));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.connect();
    }, delay);
  }

  private reset(frame: Extract<ArenaStreamPacket["frame"], { kind: "reset" }>) {
    if (frame.code === "not_battle_repository") {
      this.disconnect();
      this.notBattleRepository = true;
      this.failures = 0;
      this.setError(null);
      this.waiters.forEach((finish) => finish({ isError: false }));
      return;
    }
    // Every reconnect would get the same answer again; Retry still asks.
    if (frame.code === "chat_too_large") this.stop(new ArenaChatTooLargeError());
    else if (frame.code === "loopback_required")
      this.stop(new ArenaLoopbackRequiredError(frame.reason));
    else this.recover(new Error(frame.reason));
  }

  private cancelPublish() {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
  }

  private publishNow() {
    this.cancelPublish();
    // A packet that changed nothing leaves the panes' own snapshot; writing it again would still
    // stamp the query and redraw every reader of the stream.
    if (this.snapshot && this.snapshot !== this.shown?.()) this.publish(this.snapshot);
  }

  /** A snapshot replaces what the panes show, and a refresh waits for it; changes are drawn together. */
  private draw(frame: ArenaStreamPacket["frame"]["kind"]) {
    if (frame === "snapshot" || this.waiters.size) this.publishNow();
    else this.publishTimer ??= setTimeout(() => this.publishNow(), PUBLISH_INTERVAL_MS);
  }

  private apply(frame: Exclude<ArenaStreamPacket["frame"], { kind: "reset" }>) {
    if (frame.kind === "snapshot") {
      // Every resubscribe sends one; keeping what did not change spares redrawing both panes.
      this.snapshot = reconcileArenaSnapshot(this.shown?.() ?? this.snapshot, frame.snapshot);
      this.answeredAt = Date.now();
      return;
    }
    if (!this.snapshot || this.generation === null)
      throw new Error(i18n.t("arena.updateBeforeSnapshot"));
    this.snapshot = applyArenaChanges(this.snapshot, frame.changes);
  }

  private receive(packet: ArenaStreamPacket) {
    const id = this.id;
    if (!id) return;
    if (this.generation === packet.generation && packet.sequence <= this.sequence) {
      void this.client.arenaStreamAck(id, packet.generation, packet.sequence).catch(() => {});
      return;
    }
    if (packet.frame.kind === "reset") {
      if (this.generation !== null && packet.generation !== this.generation) return;
      this.reset(packet.frame);
      return;
    }
    try {
      if (
        this.generation !== null &&
        (packet.generation !== this.generation || packet.sequence !== this.sequence + 1)
      )
        throw new Error(i18n.t("arena.sequenceChanged"));
      const before = this.getUnlimitedTurnID();
      this.apply(packet.frame);
      this.cancelBaselineTimeout?.();
      this.cancelBaselineTimeout = undefined;
      this.generation = packet.generation;
      this.sequence = packet.sequence;
      this.draw(packet.frame.kind);
      for (const finish of this.waiters) finish({ isError: false, data: this.snapshot });
      this.failures = 0;
      // A snapshot also tells the readers of `getAnsweredAt`.
      if (this.error || packet.frame.kind === "snapshot" || before !== this.getUnlimitedTurnID())
        this.setError(null);
      void this.client
        .arenaStreamAck(id, packet.generation, packet.sequence)
        .catch((error: unknown) => {
          if (this.id === id)
            this.recover(error instanceof Error ? error : new Error(String(error)));
        });
    } catch (error) {
      this.recover(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/**
 * Writes a snapshot the daemon answered with, keeping what the panes already show of it, threads
 * included when the answer carries only the controls (`mergeArenaAnswer`). Returns the snapshot as
 * written.
 */
export function showArenaSnapshot(
  queryClient: QueryClient,
  queryKey: QueryKey,
  snapshot: ArenaSnapshot,
): ArenaSnapshot {
  const shown = mergeArenaAnswer(queryClient.getQueryData<ArenaSnapshot>(queryKey), snapshot);
  queryClient.setQueryData(queryKey, shown);
  return shown;
}

/**
 * Writes the answer to a shown battle's summary retry. The engine answers with the chat's current
 * battle, so the shown battle's panes take it only when it is that battle, and the chat's only when
 * that battle is the chat's latest.
 */
export function showRetriedSummary(
  queryClient: QueryClient,
  shown: { turnId: string; turnKey: QueryKey; chatKey: QueryKey },
  snapshot: ArenaSnapshot,
): void {
  if (snapshot.turn?.id === shown.turnId) showArenaSnapshot(queryClient, shown.turnKey, snapshot);
  if (snapshot.history.at(-1)?.id === shown.turnId)
    showArenaSnapshot(queryClient, shown.chatKey, snapshot);
}

const registries = new WeakMap<
  QueryClient,
  WeakMap<ArenaStreamClient, Map<string, ArenaSubscription>>
>();
export function arenaSubscription(
  queryClient: QueryClient,
  client: ArenaStreamClient,
  agentId: string,
  target: ArenaStreamTarget,
  queryKey: QueryKey,
): ArenaSubscription {
  let clients = registries.get(queryClient);
  if (!clients) {
    clients = new WeakMap();
    registries.set(queryClient, clients);
  }
  let subscriptions = clients.get(client);
  if (!subscriptions) {
    subscriptions = new Map();
    clients.set(client, subscriptions);
  }
  const key = JSON.stringify([agentId, target]);
  const existing = subscriptions.get(key);
  if (existing) return existing;
  const registry = subscriptions;
  const subscription = new ArenaSubscription(
    client,
    agentId,
    target,
    (snapshot) => queryClient.setQueryData(queryKey, snapshot),
    () => {
      if (registry.get(key) === subscription) registry.delete(key);
    },
    () => queryClient.getQueryData<ArenaSnapshot>(queryKey),
  );
  subscriptions.set(key, subscription);
  return subscription;
}
