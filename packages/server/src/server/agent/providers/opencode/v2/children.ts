import { V2Timeline } from "./timeline.js";

import type { OpenCodeEvent, SessionInfo, SessionMessageInfo } from "@opencode/client";

import type { AgentStreamEvent } from "../../../agent-sdk-types.js";

import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";

import { syncTailMessages } from "./history.js";
import { buildOpenCodeSubagentSubtitle } from "../subagent-presentation.js";

import type { V2Api } from "./api.js";
interface ChildrenOptions {
  client(): V2Api;
  id: string;
  emit(event: AgentStreamEvent): void;
  reconcilePermissions(id: string): Promise<void>;
  bindChild?: (id: string) => void;
  reportError?: (error: unknown) => void;
}
/** How often a streaming child's transcript is re-read while only text deltas arrive. */
export const CHILD_DELTA_REFRESH_MS = 500;

interface Child {
  timeline: V2Timeline;
  history: SessionMessageInfo[];
}

export class SessionChildren {
  private readonly children = new Map<string, Child>();
  private readonly childStates = new Map<string, string>();
  private readonly deltaRefreshes = new Map<string, ReturnType<typeof setTimeout>>();
  // Reads of a child's transcript run one at a time, in event order, so an older list never
  // lands on its timeline after a newer one.
  private reads: Promise<void> = Promise.resolve();
  // Live events only queue work here. The event reader never waits on a child's requests, so a
  // slow child cannot hold up the parent's own events, such as the end of a stopped turn.
  private readonly pendingParents = new Set<string>();
  private readonly pendingChildren = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private draining: Promise<void> | null = null;
  private closed = false;
  constructor(private readonly options: ChildrenOptions) {}
  async reload() {
    // Winner hydration drops the daemon's store, including unchanged children from earlier turns.
    this.cancelPending();
    this.children.clear();
    this.childStates.clear();
    await this.reconcile(this.options.id);
  }
  close() {
    this.closed = true;
    this.cancelPending();
  }
  private cancelPending() {
    for (const timer of this.deltaRefreshes.values()) clearTimeout(timer);
    this.deltaRefreshes.clear();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pendingParents.clear();
    this.pendingChildren.clear();
  }
  enqueue(event: OpenCodeEvent) {
    if (this.closed) return;
    if (
      event.type === "session.created" &&
      event.data.parentID &&
      (event.data.parentID === this.options.id || this.children.has(event.data.parentID))
    ) {
      this.pendingParents.add(event.data.parentID);
      this.scheduleFlush();
    }
    if (
      "sessionID" in event.data &&
      typeof event.data.sessionID === "string" &&
      this.children.has(event.data.sessionID)
    ) {
      const sessionID = event.data.sessionID;
      // A delta changes only the child's transcript, many times a second. Read it on a timer
      // instead of reconciling permissions, forms and run state once per token.
      if (event.type.endsWith(".delta")) {
        this.scheduleDeltaRefresh(sessionID);
        return;
      }
      this.cancelDeltaRefresh(sessionID);
      this.pendingChildren.add(sessionID);
      this.scheduleFlush();
    }
  }
  // Buffered events reach the reader within one turn of the event loop, so flushing after it
  // reconciles each session a burst touched once. Events that arrive during a flush wait for
  // the next one.
  private scheduleFlush() {
    if (this.closed || this.flushTimer || this.draining) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.draining = this.drain().finally(() => {
        this.draining = null;
        if (this.pendingParents.size > 0 || this.pendingChildren.size > 0) this.scheduleFlush();
      });
    }, 0);
    this.flushTimer.unref?.();
  }
  private async drain() {
    const parents = [...this.pendingParents];
    this.pendingParents.clear();
    const children = [...this.pendingChildren];
    this.pendingChildren.clear();
    for (const parentID of parents) {
      if (this.closed) return;
      try {
        await this.reconcile(parentID);
      } catch (error) {
        if (!this.closed) this.options.reportError?.(error);
      }
    }
    for (const sessionID of children) {
      if (this.closed) return;
      try {
        await this.serialize(async () => {
          if (this.closed || !this.children.has(sessionID)) return;
          await this.reconcileChild(await this.options.client().session.get({ sessionID }));
        });
      } catch (error) {
        if (!this.closed) this.options.reportError?.(error);
      }
    }
  }
  private scheduleDeltaRefresh(id: string) {
    if (this.deltaRefreshes.has(id)) return;
    const timer = setTimeout(() => {
      this.deltaRefreshes.delete(id);
      const child = this.children.get(id);
      if (!child || this.closed) return;
      void this.serialize(() => this.readTimeline(id, child)).catch(() => undefined);
    }, CHILD_DELTA_REFRESH_MS);
    timer.unref?.();
    this.deltaRefreshes.set(id, timer);
  }
  private cancelDeltaRefresh(id: string) {
    const timer = this.deltaRefreshes.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.deltaRefreshes.delete(id);
  }
  private serialize(read: () => Promise<void>) {
    const next = this.reads.then(read);
    this.reads = next.catch(() => undefined);
    return next;
  }
  private async readTimeline(id: string, child: Child) {
    const synced = await syncTailMessages(this.options.client(), id, child.history);
    child.history = synced.history;
    await child.timeline.messages(
      synced.history,
      (event) => {
        if (event.type === "timeline")
          this.options.emit({
            type: "provider_subagent",
            provider: "opencode",
            event: { type: "timeline", id, item: event.item, timestamp: event.timestamp },
          });
      },
      { startIndex: synced.startIndex },
    );
  }
  async reconcile(parentID: string) {
    let cursor: string | undefined;
    do {
      const page = await this.options.client().session.list({
        ...(cursor ? { cursor } : { parentID }),
        limit: 100,
      });
      for (const child of page.data) {
        await this.serialize(() => this.reconcileChild(child));
        await this.reconcile(child.id);
      }
      cursor = page.cursor.next ?? undefined;
    } while (cursor);
  }
  private async reconcileChild(info: SessionInfo) {
    await this.options.reconcilePermissions(info.id);
    let child = this.children.get(info.id);
    if (!child) {
      child = { timeline: new V2Timeline(), history: [] };
      this.children.set(info.id, child);
      this.options.bindChild?.(info.id);
    }
    const active = await this.options.client().session.active();
    let status: "running" | "failed" | "canceled" | "completed" = "completed";
    if (active[info.id]) status = "running";
    else if (info.outcome === "failed") status = "failed";
    else if (info.outcome === "interrupted") status = "canceled";
    const subtitle = buildOpenCodeSubagentSubtitle({
      agentName: info.agent,
      modelId: info.model?.id,
      variant: info.model?.variant,
      totalTokens:
        info.tokens.input +
        info.tokens.output +
        info.tokens.reasoning +
        info.tokens.cache.read +
        info.tokens.cache.write,
    });
    const presentation: ProviderSubagentInputEvent = {
      type: "upsert",
      id: info.id,
      parentSubagentId: info.parentID === this.options.id ? null : info.parentID,
      title: info.title ?? null,
      ...(subtitle ? { subtitle } : {}),
      status,
      cwd: info.location.directory,
      timestamp: new Date(info.time.updated).toISOString(),
    };
    const signature = JSON.stringify(presentation);
    if (this.childStates.get(info.id) !== signature) {
      this.childStates.set(info.id, signature);
      this.options.emit({ type: "provider_subagent", provider: "opencode", event: presentation });
    }
    await this.readTimeline(info.id, child);
  }
}
