import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessageInfo } from "@opencode/client";
import { ArenaSnapshotSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { AgentStorage } from "./agent-storage.js";
import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";

function answer(id: string): SessionMessageInfo {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "model" },
    time: { created: 1 },
    content: [{ type: "text", text: id }],
  };
}

function winner(index: number) {
  return ArenaSnapshotSchema.parse({
    chat: {
      id: "chat",
      status: "ready",
      canonicalSessionID: "session",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    runs: [],
    events: [],
    history: [
      {
        id: `turn-${index}`,
        index,
        state: "complete",
        appliedSide: "a",
        createdAt: "date",
        updatedAt: "date",
      },
    ],
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openedChat(history: SessionMessageInfo[]) {
  const cwd = await mkdtemp(join(tmpdir(), "arena-winner-activity-"));
  const harness = new V2Harness();
  const logger = createTestLogger();
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({ clients: { opencode: client }, logger });
  const agent = await manager.createAgent({ provider: "opencode", cwd }, undefined, {
    workspaceId: undefined,
  });
  harness.history.push(...history);
  await manager.hydrateArenaWinner(agent.id, winner(1));
  return {
    harness,
    manager,
    agentId: agent.id,
    updatedAt: () => manager.getAgent(agent.id)!.updatedAt.getTime(),
    dispose: async () => {
      await manager.closeAgent(agent.id);
      await rm(cwd, { recursive: true, force: true });
    },
  };
}

// Opening an Arena chat loads its winner again. The sidebar sorts by latest activity, so a
// reload of the history the chat already holds moved every opened chat to the top as "now".
test("loading the winner a chat already shows keeps its activity time", async () => {
  const chat = await openedChat([answer("winner")]);
  try {
    const before = chat.updatedAt();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await chat.manager.hydrateArenaWinner(chat.agentId, winner(2));
    expect(chat.updatedAt()).toBe(before);
  } finally {
    await chat.dispose();
  }
});

// What opening a chat does after the daemon restarted: the stored agent is resumed and its
// history loaded, then its winner is loaded again. The stored time is what the sidebar sorts by.
test("reopening a stored chat after a restart keeps the activity time it has on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "arena-winner-reopen-"));
  const harness = new V2Harness();
  // Resuming applies the stored mode again; the fake server only has to accept it.
  harness.api.session.switchAgent = async () => undefined;
  const logger = createTestLogger();
  const storage = new AgentStorage(join(root, "agents"), logger);
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const daemon = () =>
    new AgentManager({ clients: { opencode: client }, registry: storage, logger });
  const lastActive = "2026-11-24T12:24:52.651Z";
  const before = daemon();
  const agent = await before.createAgent({ provider: "opencode", cwd: root }, undefined, {
    workspaceId: "workspace-a",
  });
  harness.history.push(answer("winner"));
  await before.hydrateArenaWinner(agent.id, winner(1));
  await before.closeAgent(agent.id);
  await before.flush();
  await storage.flush();
  const stored = await storage.get(agent.id);
  if (!stored) throw new Error("expected a stored agent");
  await storage.upsert({ ...stored, updatedAt: lastActive, lastActivityAt: lastActive });

  const after = daemon();
  try {
    await ensureAgentLoaded(agent.id, { agentManager: after, agentStorage: storage, logger });
    await after.hydrateArenaWinner(agent.id, winner(1));
    await after.flush();
    await storage.flush();

    expect(after.fetchTimeline(agent.id, { limit: 0 }).rows.map((row) => row.item)).toEqual([
      { type: "assistant_message", messageId: "winner", text: "winner" },
    ]);
    expect(after.getAgent(agent.id)?.updatedAt.toISOString()).toBe(lastActive);
    expect((await storage.get(agent.id))?.updatedAt).toBe(lastActive);
    expect((await storage.get(agent.id))?.lastActivityAt).toBe(lastActive);
  } finally {
    await after.closeAgent(agent.id).catch(() => undefined);
    await after.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

// A forced reload rebuilds the whole timeline instead of appending to it.
test("a forced reload keeps the activity time unless the history changed", async () => {
  const chat = await openedChat([answer("winner")]);
  try {
    const before = chat.updatedAt();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await chat.manager.hydrateTimelineFromProvider(chat.agentId, { force: true });
    expect(chat.updatedAt()).toBe(before);

    chat.harness.history.splice(0, 1, answer("rewritten"));
    await chat.manager.hydrateTimelineFromProvider(chat.agentId, { force: true });
    expect(chat.updatedAt()).toBeGreaterThan(before);
  } finally {
    await chat.dispose();
  }
});

test("a winner that adds to the timeline still counts as activity", async () => {
  const chat = await openedChat([answer("first")]);
  try {
    const before = chat.updatedAt();
    await new Promise((resolve) => setTimeout(resolve, 5));
    chat.harness.history.push(answer("second"));
    await chat.manager.hydrateArenaWinner(chat.agentId, winner(2));
    expect(chat.updatedAt()).toBeGreaterThan(before);
  } finally {
    await chat.dispose();
  }
});

test("V2 winner replacement releases callers and never publishes a superseded snapshot", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "arena-winner-replacement-"));
  const harness = new V2Harness();
  const logger = createTestLogger();
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({
    clients: { opencode: client },
    logger,
    rescueTimeouts: { arenaWinnerHydrationMs: 20 },
  });
  const agent = await manager.createAgent({ provider: "opencode", cwd }, undefined, {
    workspaceId: undefined,
  });
  const read = deferred();
  const release = deferred();
  const list = harness.api.message.list;
  harness.history.push(answer("superseded"));
  harness.api.message.list = async (input, options) => {
    harness.api.message.list = list;
    const snapshot = structuredClone(await list(input, options));
    read.resolve();
    await release.promise;
    return snapshot;
  };
  const published: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (
        event.type === "agent_stream" &&
        event.event.type === "timeline" &&
        event.event.item.type === "assistant_message"
      ) {
        published.push(event.event.item.text);
      }
    },
    { agentId: agent.id, replayState: false },
  );
  try {
    vi.useFakeTimers();
    const first = manager.hydrateArenaWinner(agent.id, winner(1));
    await read.promise;
    await vi.advanceTimersByTimeAsync(21);
    await first;
    expect(published).toEqual([]);

    harness.history.splice(0, 1, answer("current"));
    const second = manager.hydrateArenaWinner(agent.id, winner(2));
    await vi.advanceTimersByTimeAsync(21);
    await second;
    // Native snapshot reads remain serialized, but neither caller waits indefinitely.
    expect(published).toEqual([]);
    vi.useRealTimers();
    release.resolve();
    await expect.poll(() => published).toEqual(["current"]);
    expect(manager.fetchTimeline(agent.id, { limit: 0 }).rows.map((row) => row.item)).toEqual([
      { type: "assistant_message", messageId: "current", text: "current" },
    ]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    unsubscribe();
    await manager.closeAgent(agent.id);
    await rm(cwd, { recursive: true, force: true });
  }
});
