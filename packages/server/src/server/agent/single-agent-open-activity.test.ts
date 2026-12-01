import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { AgentStorage } from "./agent-storage.js";
import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";

const unavailable = async () => {
  throw new Error("No engine process in this test");
};

// With Battle off, opening a chat sends its size's model and thinking again (agent panel). The
// sidebar sorts by latest activity, so an unchanged pick moved every opened chat to the top.
async function storedBattleOffChat(lastActive: string) {
  const root = await mkdtemp(join(tmpdir(), "single-agent-open-"));
  const harness = new V2Harness();
  // Resuming applies the stored mode again; the fake server only has to accept it.
  harness.api.session.switchAgent = async () => undefined;
  const switches: string[] = [];
  harness.api.session.switchModel = async (input) => {
    switches.push(`${input.model.providerID}/${input.model.id}:${input.model.variant}`);
    harness.info.model = input.model;
  };
  const logger = createTestLogger();
  const storage = new AgentStorage(join(root, "agents"), logger);
  const client = new OpenCodeV2AgentClient({
    logger,
    runtime: harness.runtime,
    arenaMode: true,
    serverManager: {
      acquireCurrent: unavailable,
      acquireNew: unavailable,
      acquireDedicated: unavailable,
      acquireExisting: () => undefined,
      shutdown: async () => undefined,
    },
  });
  const daemon = () =>
    new AgentManager({ clients: { opencode: client }, registry: storage, logger });

  const before = daemon();
  const agent = await before.createAgent({ provider: "opencode", cwd: root }, undefined, {
    workspaceId: "workspace-a",
  });
  await before.setAgentModel(agent.id, "arena/medium");
  await before.setAgentThinkingOption(agent.id, "xhigh");
  await before.closeAgent(agent.id);
  await before.flush();
  await storage.flush();
  const stored = await storage.get(agent.id);
  if (!stored) throw new Error("expected a stored agent");
  await storage.upsert({ ...stored, updatedAt: lastActive, lastActivityAt: lastActive });

  const after = daemon();
  await ensureAgentLoaded(agent.id, { agentManager: after, agentStorage: storage, logger });
  return {
    manager: after,
    agentId: agent.id,
    switches,
    /** What the agent panel sends for a size when a Battle-off chat opens. */
    pick: async (model: string, thinking: string) => {
      await Promise.all([
        after.setAgentModel(agent.id, model),
        after.setAgentThinkingOption(agent.id, thinking),
      ]);
      await after.flush();
      await storage.flush();
    },
    stored: () => storage.get(agent.id),
    dispose: async () => {
      await after.closeAgent(agent.id).catch(() => undefined);
      await after.flush().catch(() => undefined);
      await storage.flush().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("opening a Battle-off chat after a restart keeps the activity time it has on disk", async () => {
  const lastActive = "2026-11-20T09:00:00.000Z";
  const chat = await storedBattleOffChat(lastActive);
  try {
    await chat.pick("arena/medium", "xhigh");

    expect(chat.manager.getAgent(chat.agentId)?.config.model).toBe("arena/medium");
    expect(chat.manager.getAgent(chat.agentId)?.updatedAt.toISOString()).toBe(lastActive);
    expect((await chat.stored())?.updatedAt).toBe(lastActive);
    expect((await chat.stored())?.lastActivityAt).toBe(lastActive);
  } finally {
    await chat.dispose();
  }
});

test("picking another size still counts as activity", async () => {
  const lastActive = "2026-11-20T09:00:00.000Z";
  const chat = await storedBattleOffChat(lastActive);
  try {
    await chat.pick("arena/contestant", "high");

    expect(chat.switches.at(-1)).toBe("arena/contestant:high");
    expect(chat.manager.getAgent(chat.agentId)?.config.model).toBe("arena/contestant");
    expect(Date.parse((await chat.stored())!.updatedAt)).toBeGreaterThan(Date.parse(lastActive));
  } finally {
    await chat.dispose();
  }
});
