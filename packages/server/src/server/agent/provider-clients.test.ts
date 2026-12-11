import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { DaemonConfigStore } from "../daemon-config-store.js";
import { attachMutableProviderConfigOwner } from "./mutable-provider-config-owner.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";

const loaded = vi.hoisted(() => [] as string[]);

vi.mock("./providers/claude/agent.js", async (original) => {
  loaded.push("claude");
  return await original();
});
vi.mock("./providers/pi/agent.js", async (original) => {
  loaded.push("pi");
  return await original();
});

test("a provider's code loads when it is enabled, not when the daemon starts", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-provider-clients-"));
  const logger = createTestLogger();
  const manager = new ProviderSnapshotManager({ logger });
  const store = new DaemonConfigStore(home, {
    mcp: { injectIntoAgents: false },
    providers: {},
  } as unknown as MutableDaemonConfig);
  const enabled: string[][] = [];
  const detach = attachMutableProviderConfigOwner({
    store,
    providerSnapshotManager: manager,
    updateProviderRegistry: (state) => enabled.push(Object.keys(state.clients)),
  });
  try {
    await manager.loadEnabledProviders();
    expect(Object.keys(manager.getAgentManagerProviderState().clients)).toEqual(["opencode"]);
    expect(loaded).toEqual([]);

    await store.patch({
      providers: { mine: { extends: "claude", label: "Mine", enabled: true } },
    });

    expect(enabled.at(-1)).toEqual(["opencode", "mine"]);
    expect(loaded).toEqual(["claude"]);
  } finally {
    detach();
    await manager.shutdown();
    rmSync(home, { recursive: true, force: true });
  }
});
