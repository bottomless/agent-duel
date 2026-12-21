import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import pino, { type Logger } from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { findExecutable } from "../../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  ManagedProcessRecord,
  ManagedProcessRecordInput,
  ManagedProcessRegistry,
  ManagedProcessReapResult,
} from "../../managed-processes/managed-processes.js";
import type { ProcessTerminator, TreeKillTarget } from "../../../utils/tree-kill.js";
import type { AgentClient } from "../agent-sdk-types.js";
import { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import {
  ENGINE_EXIT_REPORT_DELAY_MS,
  ENGINE_STDERR_TAIL_CHARACTERS,
  OpenCodeServerManager,
  resolveOpenCodeServerLaunch,
  type OpenCodeCommandPrefixResolver,
  type OpenCodePortAllocator,
  type OpenCodeServerProcessSpawner,
} from "./opencode/server-manager.js";
import { getArenaDatabaseUpgrade } from "./opencode/arena-upgrade.js";
import { resolveEngineLogPath } from "./opencode/paths.js";
import { arenaDaemonUrls, type GetArenaDaemonUrls } from "../../arena/daemon-urls.js";
import { findArenaLoopbackRequired } from "../../arena/loopback-required.js";
import { createArenaByokService } from "../../accounts/byok.js";
import { clearArenaCredentials, installArenaCredentials } from "../../accounts/credentials.js";

// The crash store is on disk under the daemon's home; these tests only need what reaches it.
const crashReports = vi.hoisted(() => ({ reportCrash: vi.fn() }));
vi.mock("../../crash-reports/reporter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../crash-reports/reporter.js")>()),
  reportCrash: crashReports.reportCrash,
}));

// What Windows recorded is read from its event log; these tests decide what it holds, on any
// platform.
const windowsErrorReports = vi.hoisted(() => ({ readWindowsErrorReport: vi.fn() }));
vi.mock("../../crash-reports/windows-error-report.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../crash-reports/windows-error-report.js")>();
  return {
    ...actual,
    isWindowsCrashExit: (code: number | null) => actual.isWindowsCrashExit(code, "win32"),
    readWindowsErrorReport: windowsErrorReports.readWindowsErrorReport,
  };
});

afterEach(() => {
  vi.useRealTimers();
  clearArenaCredentials();
  crashReports.reportCrash.mockClear();
  windowsErrorReports.readWindowsErrorReport.mockReset();
});

describe("Agent Arena OpenCode launch", () => {
  test("launches the Arena backend checkout with Bun", async () => {
    const arenaRoot = path.join(path.sep, "checkouts", "agent-arena");
    const launch = await resolveOpenCodeServerLaunch(undefined, {
      arenaBackendRoot: arenaRoot,
      findBunBinary: async () => path.join(path.sep, "tools", "bun"),
      fileExists: async (filePath) => !filePath.endsWith(".env"),
    });

    expect(launch).toEqual({
      command: path.join(path.sep, "tools", "bun"),
      args: [
        "--no-env-file",
        "--smol",
        "--cwd",
        path.join(arenaRoot, "packages", "opencode"),
        "--conditions=browser",
        "src/index.ts",
        "--hostname",
        "127.0.0.1",
      ],
      source: "default",
      kind: "arena-source",
      arenaBackendRoot: arenaRoot,
    });
  });

  test("disables backend env files and preserves appended arguments", async () => {
    const arenaRoot = path.join(path.sep, "checkouts", "agent-arena");
    const launch = await resolveOpenCodeServerLaunch(
      { command: { mode: "append", args: ["--mdns"] } },
      {
        arenaBackendRoot: arenaRoot,
        findBunBinary: async () => "bun",
        fileExists: async () => true,
      },
    );

    expect(launch.args).toEqual([
      "--no-env-file",
      "--smol",
      "--cwd",
      path.join(arenaRoot, "packages", "opencode"),
      "--conditions=browser",
      "src/index.ts",
      "--hostname",
      "127.0.0.1",
      "--mdns",
    ]);
    expect(launch.source).toBe("append");
  });

  test("an explicit provider command takes precedence over the source checkout", async () => {
    const launch = await resolveOpenCodeServerLaunch(
      { command: { mode: "replace", argv: ["arena-opencode", "--embedded"] } },
      {
        arenaBackendRoot: path.join(path.sep, "missing"),
        fileExists: async () => false,
      },
    );

    expect(launch).toEqual({
      command: "arena-opencode",
      args: ["--embedded"],
      source: "override",
      kind: "configured",
      arenaBackendRoot: null,
    });
  });

  test("rejects an invalid Arena backend checkout", async () => {
    await expect(
      resolveOpenCodeServerLaunch(undefined, {
        arenaBackendRoot: path.join(path.sep, "missing"),
        fileExists: async () => false,
      }),
    ).rejects.toThrow("does not point to an Agent Arena backend checkout");
  });
});

describe("OpenCodeServerManager generations", () => {
  test("isolates a source dev database without moving provider sign-ins", async () => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-test" });
    const home = mkdtempSync(path.join(os.tmpdir(), "arena-dev-home-"));
    const engineHome = path.join(home, "opencode-home");
    const { manager, runtime } = createTestManager([4104], {
      launchKind: "arena-source",
      baseEnv: { PASEO_HOME: home },
      opencodeHomeDir: engineHome,
    });
    try {
      const acquisition = await manager.acquireCurrent();
      const spawn = runtime.spawnCalls[0]!;
      expect(spawn.options.envOverlay?.OPENCODE_DB).toBe(path.join(engineHome, "opencode.db"));
      expect(spawn.options.baseEnv?.XDG_DATA_HOME).toBeUndefined();
      expect(spawn.options.envOverlay).not.toHaveProperty("XDG_DATA_HOME");
      expect(acquisition.environment).not.toHaveProperty("OPENCODE_DB");
      await acquisition.release();
    } finally {
      await manager.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { launchKind: "arena-source" as const, env: { XDG_DATA_HOME: "/dev-home/data" } },
    { launchKind: "arena-source" as const, env: { OPENCODE_DB: "/dev-home/engine.db" } },
    { launchKind: "arena-source" as const, env: { OPENCODE_DB: ":memory:" } },
    { launchKind: "arena-binary" as const, env: {} },
    { launchKind: undefined, env: {} },
  ])("preserves database paths for $launchKind with $env", async ({ launchKind, env }) => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-test" });
    const { manager, runtime } = createTestManager([4105], {
      launchKind,
      baseEnv: { PASEO_HOME: "/dev-home", ...env },
    });
    const acquisition = await manager.acquireCurrent();
    expect(runtime.spawnCalls[0]!.options.envOverlay).not.toHaveProperty("OPENCODE_DB");
    expect(acquisition.environment).toMatchObject(env);
    await acquisition.release();
  });

  test("keeps the user's own OpenCode variables out of the Arena engine", async () => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-test" });
    const { manager, runtime } = createTestManager([4106], {
      launchKind: "arena-binary",
      baseEnv: {
        PATH: "/usr/bin",
        PASEO_HOME: "/dev-home",
        OPENCODE_ARENA: "0",
        OPENCODE_DISABLE_CHANNEL_DB: "1",
        OPENCODE_CONFIG_DIR: "/home/user/.config/opencode-alt",
        OPENCODE_ARENA_BUILD_SHA: "0123456789abcdef",
        OPENCODE_DB: "/dev-home/engine.db",
      },
    });
    const acquisition = await manager.acquireCurrent();
    const spawned = runtime.spawnCalls[0]!.options.baseEnv;
    for (const environment of [acquisition.environment, spawned]) {
      expect(environment).not.toHaveProperty("OPENCODE_ARENA");
      expect(environment).not.toHaveProperty("OPENCODE_DISABLE_CHANNEL_DB");
      expect(environment).toMatchObject({
        PATH: "/usr/bin",
        OPENCODE_ARENA_BUILD_SHA: "0123456789abcdef",
        OPENCODE_CONFIG_DIR: "/home/user/.config/opencode-alt",
        OPENCODE_DB: "/dev-home/engine.db",
      });
    }
    await acquisition.release();
  });

  // A relative name resolves in OpenCode's data folder, where stock OpenCode keeps `opencode.db`, and the engine's
  // ownership guard accepts that folder for the default home.
  test.each([
    "opencode.db",
    "/home/user/.local/share/opencode/opencode.db",
    "/dev-home-other/engine.db",
  ])("keeps the user's OpenCode database %s from the Arena engine", async (database) => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-test" });
    const { manager, runtime } = createTestManager([4108], {
      launchKind: "arena-binary",
      baseEnv: { PATH: "/usr/bin", PASEO_HOME: "/dev-home", OPENCODE_DB: database },
    });
    const acquisition = await manager.acquireCurrent();
    expect(acquisition.environment).not.toHaveProperty("OPENCODE_DB");
    expect(runtime.spawnCalls[0]!.options.baseEnv).not.toHaveProperty("OPENCODE_DB");
    await acquisition.release();
  });

  test("can start with a replacement BYOK key after an engine startup failure", async () => {
    const { manager, runtime } = createTestManager([4106, 4107], {
      launchKind: "arena-source",
      autoAnnounce: false,
    });
    const byok = createArenaByokService({ restartArena: () => manager.shutdown() });
    await byok.setKey("sk-or-v1-first");
    const failed = manager.acquireCurrent();
    const failure = expect(failed).rejects.toThrow("OpenCode server exited with code 1");
    await vi.waitFor(() => expect(runtime.launchedPorts).toEqual([4106]));
    runtime.processForPort(4106).exitNormally(1);
    await failure;

    await byok.setKey("sk-or-v1-second");
    const replacement = manager.acquireCurrent();
    await vi.waitFor(() => expect(runtime.launchedPorts).toEqual([4106, 4107]));
    runtime.processForPort(4107).announceListening();
    const acquisition = await replacement;
    expect(readStdinPayload(runtime, 4107).openRouterApiKey).toBe("sk-or-v1-second");
    await acquisition.release();
  });

  test("hands Arena credentials and only a control-token verifier through stdin", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "session-token",
      controlPlaneUrl: "https://control.test",
    });
    const { manager, runtime } = createTestManager([4081], { launchKind: "arena-source" });

    const acquisition = await manager.acquireCurrent();

    expect(runtime.spawnCalls[0]?.args).toContain("--arena-credentials-stdin");
    expect(runtime.spawnCalls[0]?.options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(runtime.spawnCalls[0]?.options.envOverlay).toMatchObject({
      OPENROUTER_API_KEY: undefined,
      PASEO_ARENA_SESSION_TOKEN: undefined,
      PASEO_OPENROUTER_BASE_URL: undefined,
      PASEO_OPENCODE_CONTROL_TOKEN: undefined,
      OPENCODE_LOG_FILE: resolveEngineLogPath(),
    });
    const payload = readStdinPayload(runtime, 4081);
    expect(Object.keys(payload).toSorted()).toEqual([
      "controlPlaneUrl",
      "controlTokenHash",
      "mode",
      "researchAccountID",
      "researchPartition",
      "token",
    ]);
    expect(payload.mode).toBe("hosted");
    expect(payload.token).not.toBe("session-token");
    expect(payload.token).toHaveLength(43);
    expect(payload.controlPlaneUrl).toBe("http://127.0.0.1:6768/api/arena-runtime");
    expect(payload.controlTokenHash).toBe(
      createHash("sha256").update(acquisition.server.controlToken).digest("hex"),
    );
    expect(JSON.stringify(payload)).not.toContain(acquisition.server.controlToken);
    expect(JSON.stringify(runtime.spawnCalls[0]?.args)).not.toContain(
      acquisition.server.controlToken,
    );
    expect(JSON.stringify(runtime.spawnCalls[0]?.options.envOverlay)).not.toContain(
      acquisition.server.controlToken,
    );
    await acquisition.release();
  });

  test("refuses to start Arena without a signed-in account or an OpenRouter key", async () => {
    const { manager, runtime } = createTestManager([4082], { launchKind: "arena-binary" });

    await expect(manager.acquireCurrent()).rejects.toThrow("Arena credentials are unavailable");
    expect(runtime.spawnCalls).toHaveLength(0);
  });

  test.each([
    ["a socket", arenaDaemonUrls("/run/daemon.sock")],
    ["a LAN-only bind", arenaDaemonUrls({ address: "192.168.1.14", family: "IPv4", port: 49187 })],
  ] as const)("refuses to start hosted Arena on %s", async (_label, urls) => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "session-token",
      controlPlaneUrl: "https://control.test",
    });
    const { manager, runtime } = createTestManager([4089], {
      launchKind: "arena-binary",
      getArenaDaemonUrls: () => urls,
    });

    const error = await manager.acquireCurrent().catch((cause: unknown) => cause);
    // Windows stop reconnecting on this refusal's code, so it must survive the acquisition.
    expect(findArenaLoopbackRequired(error)?.message).toBe(
      "Hosted Arena requires a loopback TCP connection to the daemon. Configure the daemon to listen on 127.0.0.1 or [::1].",
    );
    expect(runtime.spawnCalls).toHaveLength(0);
  });

  test("hands a BYOK key only through stdin, without a runtime proxy capability", async () => {
    installArenaCredentials({ mode: "byok", openRouterApiKey: "sk-or-v1-private" });
    const { manager, runtime } = createTestManager([4090], {
      launchKind: "arena-source",
      getArenaDaemonUrls: () => null,
    });

    const acquisition = await manager.acquireCurrent();

    expect(readStdinPayload(runtime, 4090)).toEqual({
      mode: "byok",
      openRouterApiKey: "sk-or-v1-private",
      controlTokenHash: createHash("sha256").update(acquisition.server.controlToken).digest("hex"),
    });
    expect(runtime.spawnCalls[0]?.args).toContain("--arena-credentials-stdin");
    expect(runtime.spawnCalls[0]?.options.envOverlay).toMatchObject({
      OPENROUTER_API_KEY: undefined,
      PASEO_ARENA_SESSION_TOKEN: undefined,
      PASEO_OPENROUTER_BASE_URL: undefined,
      PASEO_OPENCODE_CONTROL_TOKEN: undefined,
      OPENCODE_LOG_FILE: resolveEngineLogPath(),
    });
    expect(JSON.stringify(runtime.spawnCalls[0])).not.toContain("sk-or-v1-private");
    await acquisition.release();
  });

  test("restarts Arena with the new key when the BYOK key changes", async () => {
    const { manager, runtime } = createTestManager([4094, 4095, 4096], {
      launchKind: "arena-binary",
    });
    const byok = createArenaByokService({ restartArena: () => manager.shutdown() });
    await byok.setKey("sk-or-v1-first");
    const first = await manager.acquireCurrent();
    expect(readStdinPayload(runtime, 4094).openRouterApiKey).toBe("sk-or-v1-first");

    await byok.setKey("sk-or-v1-first");
    expect(runtime.terminatedPorts).toEqual([]);
    await byok.setKey("sk-or-v1-second");
    expect(runtime.terminatedPorts).toEqual([4094]);

    const second = await manager.acquireCurrent();
    expect(second.server.port).toBe(4095);
    expect(readStdinPayload(runtime, 4095).openRouterApiKey).toBe("sk-or-v1-second");
    await byok.setKey(null);
    expect(runtime.terminatedPorts).toEqual([4094, 4095]);
    await expect(manager.acquireCurrent()).rejects.toThrow("Arena credentials are unavailable");
    await first.release();
    await second.release();
  });

  test("keeps the Arena start a reopened chat waits on when the app hands over its key", async () => {
    // A restarted daemon has no key. The app hands it over right after connecting, while the chat
    // it restores loads its timeline, which starts Arena. Reloading the providers for the new key
    // must share that start rather than replace the server under it.
    const { manager, runtime } = createTestManager([4097, 4098], {
      launchKind: "arena-source",
      autoAnnounce: false,
    });
    const catalogReady = Promise.withResolvers<void>();
    const catalogClient = createArenaCatalogClient(manager, catalogReady.promise);
    const providerSnapshots = new ProviderSnapshotManager({
      logger: createTestLogger(),
      extraClients: { opencode: catalogClient.client },
    });
    const byok = createArenaByokService({
      restartArena: () => manager.shutdown(),
      providerSnapshots,
    });
    try {
      // The app reads the provider list before its key reaches the daemon.
      providerSnapshots.getSnapshot();
      await byok.setKey("sk-or-v1-first");
      const reopenedChat = manager.acquireCurrent();
      await vi.waitFor(() => expect(runtime.launchedPorts).toEqual([4097]));
      catalogReady.resolve();
      // The reload detaches the catalogue load that began before the key, so at least the
      // reload's own fetch must be waiting on this start.
      await vi.waitFor(() => expect(catalogClient.acquires).toBeGreaterThanOrEqual(1));
      await runtime.settle();
      runtime.processForPort(4097).announceListening();

      const acquisition = await reopenedChat;

      expect(acquisition.server.port).toBe(4097);
      expect(runtime.terminatedPorts).toEqual([]);
      await acquisition.release();
    } finally {
      providerSnapshots.destroy();
    }
  });

  test("starts Arena for a chat reopened before the app's key arrives once the key does", async () => {
    const { manager, runtime } = createTestManager([4099], { launchKind: "arena-source" });
    const byok = createArenaByokService({ restartArena: () => manager.shutdown() });

    // The app announces a handover on connecting, then hands its key over.
    byok.expectKey(appWindow);
    const reopenedChat = manager.acquireCurrent();
    await runtime.settle();
    expect(runtime.spawnCalls).toHaveLength(0);
    await byok.setKey("sk-or-v1-first");

    const acquisition = await reopenedChat;
    expect(readStdinPayload(runtime, 4099).openRouterApiKey).toBe("sk-or-v1-first");
    expect(runtime.terminatedPorts).toEqual([]);
    await acquisition.release();
  });

  test("fails an Arena start at once when the app has no key to hand over", async () => {
    const { manager, runtime } = createTestManager([4102], { launchKind: "arena-source" });
    const byok = createArenaByokService({ restartArena: () => manager.shutdown() });

    byok.expectKey(appWindow);
    const start = manager.acquireCurrent();
    const outcome = start.catch((error: unknown) => error);
    await runtime.settle();
    byok.expectNoKey(appWindow);

    expect(await outcome).toEqual(
      expect.objectContaining({
        message: expect.stringContaining("Arena credentials are unavailable"),
      }),
    );
    expect(runtime.spawnCalls).toHaveLength(0);
  });

  test("keeps waiting for one window's key when another window has none", async () => {
    const { manager, runtime } = createTestManager([4103], { launchKind: "arena-source" });
    const byok = createArenaByokService({ restartArena: () => manager.shutdown() });
    const browserHarness = {};

    byok.expectKey(appWindow);
    byok.expectKey(browserHarness);
    const reopenedChat = manager.acquireCurrent();
    byok.expectNoKey(browserHarness);
    await runtime.settle();
    expect(runtime.spawnCalls).toHaveLength(0);
    await byok.setKey("sk-or-v1-first");

    const acquisition = await reopenedChat;
    expect(readStdinPayload(runtime, 4103).openRouterApiKey).toBe("sk-or-v1-first");
    await acquisition.release();
  });

  test("fails an Arena start when an announced key never arrives", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4100, 4101], { launchKind: "arena-source" });
    const byok = createArenaByokService({
      restartArena: () => manager.shutdown(),
      keyHandoverTimeoutMs: 5_000,
    });

    byok.expectKey(appWindow);
    const start = manager.acquireCurrent();
    const outcome = start.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(runtime.spawnCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toEqual(
      expect.objectContaining({
        message: expect.stringContaining("Arena credentials are unavailable"),
      }),
    );
    // Once the wait is over, a start without a key fails at once again.
    await expect(manager.acquireCurrent()).rejects.toThrow("Arena credentials are unavailable");
  });

  test("shuts down an Arena launch that becomes stale while starting", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "old-token",
      controlPlaneUrl: "https://control.test",
    });
    const { manager, runtime } = createTestManager([4083], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "new-token",
      controlPlaneUrl: "https://control.test",
    });
    await manager.shutdown();

    await expect(acquisition).rejects.toThrow("OpenCode server exited");
    expect(runtime.terminatedPorts).toEqual([4083]);
  });

  test("does not leave an unhandled startup rejection when Arena stdin is unavailable", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "session-token",
      controlPlaneUrl: "https://control.test",
    });
    const { manager, runtime } = createTestManager([4084], {
      launchKind: "arena-binary",
      includeStdin: false,
    });

    await expect(manager.acquireCurrent()).rejects.toThrow("Arena server stdin is unavailable");
    expect(runtime.terminatedPorts).toEqual([4084]);
  });

  test("fails a launch cleanly when its credential pipe reports EPIPE", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "session-token",
      controlPlaneUrl: "https://control.test",
    });
    const { manager, runtime } = createTestManager([4085], {
      autoAnnounce: false,
      launchKind: "arena-binary",
    });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();
    runtime.processForPort(4085).stdin?.emit("error", new Error("EPIPE"));

    await expect(acquisition).rejects.toThrow("EPIPE");
    expect(runtime.terminatedPorts).toEqual([4085]);
  });

  test("rejects a launch whose port allocation completes after shutdown starts", async () => {
    installArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "old-token",
      controlPlaneUrl: "https://control.test",
    });
    let resolvePort: ((port: number) => void) | undefined;
    const portReady = new Promise<number>((resolve) => {
      resolvePort = resolve;
    });
    const { manager, runtime } = createTestManager([4086], {
      launchKind: "arena-source",
      portAllocator: () => portReady,
    });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();
    await manager.shutdown();
    resolvePort?.(4086);

    await expect(acquisition).rejects.toThrow("startup was interrupted by shutdown");
    expect(runtime.spawnCalls).toHaveLength(0);
  });

  test("waits for in-flight shutdown before spawning a replacement", async () => {
    let resolveTermination: (() => void) | undefined;
    const terminationReady = new Promise<void>((resolve) => {
      resolveTermination = resolve;
    });
    const { manager, runtime } = createTestManager([4087, 4088], {
      terminationGate: terminationReady,
    });

    const first = await manager.acquireCurrent();
    const shutdown = manager.shutdown();
    await runtime.settle();
    expect(manager.acquireExisting(first.server.url)).toBeNull();
    const replacement = manager.acquireCurrent();
    await runtime.settle();
    expect(runtime.spawnCalls).toHaveLength(1);

    resolveTermination?.();
    await shutdown;
    const second = await replacement;

    expect(second.server.port).toBe(4088);
    await first.release();
    await second.release();
  });

  test("logs generation lifecycle transitions", async () => {
    const { logger, records } = createCapturingLogger();
    const { manager } = createTestManager([4081, 4082], { logger });

    const first = await manager.acquireCurrent();
    const second = await manager.acquireNew();
    await second.release();
    await first.release();
    await manager.shutdown();

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation retired", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4082 }),
        expect.objectContaining({ msg: "OpenCode server generation released", port: 4082 }),
        expect.objectContaining({ msg: "OpenCode server generation exited", port: 4081 }),
      ]),
    );
  });
  test("shares one real SDK event stream across acquisitions until generation shutdown", async () => {
    const responses: ServerResponse[] = [];
    let requestCount = 0;
    const upstream = createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      responses.push(response);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream address");
    const { manager } = createTestManager([address.port]);

    const first = await manager.acquireCurrent();
    const second = await manager.acquireCurrent();
    expect(first.events).toBe(second.events);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    responses[0]?.write(
      `data: ${JSON.stringify({ directory: "/workspace", payload: { type: "server.connected", properties: {} } })}\n\n`,
    );
    await first.events.ready();
    expect(requestCount).toBe(1);

    await first.release();
    expect(requestCount).toBe(1);
    await second.release();
    expect(requestCount).toBe(1);
    await manager.shutdown();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  test("uses an explicit base environment for the server process", async () => {
    const baseEnv = { HOME: "/isolated/home", PATH: "/isolated/bin" };
    const { manager, runtime } = createTestManager([4091], { baseEnv });

    const acquisition = await manager.acquireCurrent();

    expect(runtime.spawnCalls[0]?.options.baseEnv).toEqual(baseEnv);
    expect(acquisition.environment).toBe(runtime.spawnCalls[0]?.options.baseEnv);
    await acquisition.release();
  });

  test("passes the Arena preview proxy base URL to the server process", async () => {
    const { manager, runtime } = createTestManager([4092], {
      getArenaDaemonUrls: () => arenaDaemonUrls({ address: "::1", family: "IPv6", port: 6771 }),
    });

    const acquisition = await manager.acquireCurrent();

    expect(runtime.spawnCalls[0]?.options.envOverlay).toMatchObject({
      PASEO_ARENA_PREVIEW_BASE_URL: "http://localhost:6771",
    });
    await acquisition.release();
  });

  test("passes a private control token to the helper and its acquisitions", async () => {
    const { manager, runtime } = createTestManager([4093], {
      controlToken: "private-control-token",
    });

    const acquisition = await manager.acquireCurrent();

    expect(acquisition.server.controlToken).toBe("private-control-token");
    expect(runtime.spawnCalls[0]?.options.envOverlay).toMatchObject({
      PASEO_OPENCODE_CONTROL_TOKEN: "private-control-token",
    });
    await acquisition.release();
  });

  test("rotation creates a new current server without killing a referenced old server", async () => {
    const { manager, runtime } = createTestManager([4101, 4102]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();

    expect(oldAcquisition.server.url).toBe("http://127.0.0.1:4101");
    expect(newAcquisition.server.url).toBe("http://127.0.0.1:4102");
    expect(runtime.terminatedPorts).toEqual([]);

    await newAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4102, 4101]);
  });

  test("new acquisitions after rotation use the new server", async () => {
    const { manager, runtime } = createTestManager([4201, 4202]);

    const oldAcquisition = await manager.acquireCurrent();
    const rotatedAcquisition = await manager.acquireNew();
    const nextAcquisition = await manager.acquireCurrent();

    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4202");
    expect(runtime.terminatedPorts).toEqual([]);

    await rotatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);
    await nextAcquisition.release();
    await oldAcquisition.release();
  });

  test("concurrent new-server acquisitions share one fresh generation", async () => {
    const { manager, runtime } = createTestManager([4251, 4252, 4253]);

    const initialAcquisition = await manager.acquireCurrent();
    await initialAcquisition.release();

    const [modelsAcquisition, modesAcquisition] = await Promise.all([
      manager.acquireNew(),
      manager.acquireNew(),
    ]);

    expect(modelsAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(modesAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(runtime.launchedPorts).toEqual([4251, 4252]);

    await modesAcquisition.release();
    await modelsAcquisition.release();
  });

  test("release is idempotent", async () => {
    const { manager, runtime } = createTestManager([4301, 4302]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();
    await newAcquisition.release();

    await oldAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4302, 4301]);
  });

  test("shutdown kills current and retired servers", async () => {
    const { manager, runtime } = createTestManager([4401, 4402]);

    await manager.acquireCurrent();
    await manager.acquireNew();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4402, 4401]);
  });

  test("shutdown still signals a process after an earlier kill signal if it has not exited", async () => {
    const { manager, runtime } = createTestManager([4451]);

    await manager.acquireCurrent();
    runtime.processForPort(4451).markKillSignalSent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4451]);
  });

  test("chunked Arena upgrade output extends from spawn, stays through import, and shares retries", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4480], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const first = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4480);
    await vi.advanceTimersByTimeAsync(20_000);
    child.stdout.emit("data", Buffer.from("x".repeat(9000) + "\n[arena-upgrade] Importing Open"));
    child.stdout.emit("data", Buffer.from("Code 1.x chats\n"));
    expect(getArenaDatabaseUpgrade()).toEqual({
      startedAt: Date.now() - 20_000,
      deadline: Date.now() + 580_000,
    });
    const retry = manager.acquireNew();
    const second = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runtime.terminatedPorts).toEqual([]);
    const deadline = getArenaDatabaseUpgrade()?.deadline;
    child.stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
    expect(getArenaDatabaseUpgrade()?.deadline).toBe(deadline);
    await vi.advanceTimersByTimeAsync(559_999);
    expect(runtime.spawnCalls).toHaveLength(1);
    expect(runtime.terminatedPorts).toEqual([]);
    child.stdout.emit("data", Buffer.from("listen"));
    child.stdout.emit("data", Buffer.from("ing on"));
    const acquisitions = await Promise.all([first, retry, second]);
    expect(getArenaDatabaseUpgrade()).toBeNull();
    expect(acquisitions.map((item) => item.server.port)).toEqual([4480, 4480, 4480]);
    await Promise.all(acquisitions.map((item) => item.release()));
  });

  test.each([false, true])("import notice alone extends from spawn, ready=%s", async (ready) => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4480], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const startedAt = Date.now();
    const pending = manager.acquireCurrent();
    const result = pending.then(
      (value) => value,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    const child = runtime.processForPort(4480);
    child.stdout.emit("data", Buffer.from("noise\n[arena-upgrade] Importing Open"));
    child.stdout.emit("data", Buffer.from("Code 1.x chats\n"));
    expect(getArenaDatabaseUpgrade()).toEqual({ startedAt, deadline: startedAt + 600_000 });
    await vi.advanceTimersByTimeAsync(579_999);
    expect(runtime.terminatedPorts).toEqual([]);
    expect(getArenaDatabaseUpgrade()?.deadline).toBe(startedAt + 600_000);
    if (ready) {
      child.stdout.emit("data", Buffer.from("listening on"));
      const acquired = await pending;
      await acquired.release();
    } else {
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("10-minute database upgrade limit"),
        }),
      );
      expect(runtime.terminatedPorts).toEqual([4480]);
    }
    expect(getArenaDatabaseUpgrade()).toBeNull();
  });

  test("same-start import and cleanup keep one deadline and uninterrupted status until readiness", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4480], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4480);
    const startedAt = Date.now();
    child.stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
    expect(getArenaDatabaseUpgrade()).toEqual({ startedAt, deadline: startedAt + 600_000 });
    await vi.advanceTimersByTimeAsync(180_000);
    child.stdout.emit("data", Buffer.from("[arena-upgrade] Removing imported OpenCode 1."));
    child.stdout.emit("data", Buffer.from("x tables\n"));
    expect(getArenaDatabaseUpgrade()).toEqual({ startedAt, deadline: startedAt + 600_000 });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(getArenaDatabaseUpgrade()).toEqual({ startedAt, deadline: startedAt + 600_000 });
    expect(runtime.terminatedPorts).toEqual([]);
    child.stdout.emit("data", Buffer.from("listening on"));
    const acquired = await pending;
    expect(getArenaDatabaseUpgrade()).toBeNull();
    await acquired.release();
  });

  test.each(["finished", "failed"])(
    "background import survives ready and ends on an exact chunked %s line",
    async (end) => {
      vi.useFakeTimers();
      installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
      const { manager, runtime } = createTestManager([4480], {
        autoAnnounce: false,
        launchKind: "arena-source",
      });
      const pending = manager.acquireCurrent();
      await vi.advanceTimersByTimeAsync(0);
      const child = runtime.processForPort(4480);
      const startedAt = Date.now();
      child.stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
      await vi.advanceTimersByTimeAsync(480_000);
      child.stdout.emit(
        "data",
        Buffer.from(
          "[arena-upgrade] Import startup budget exhausted; startup continues with import in the back",
        ),
      );
      child.stdout.emit("data", Buffer.from("ground\n"));
      // Calls made before readiness still receive the original startup allowance.
      expect(getArenaDatabaseUpgrade()).toEqual({ startedAt, deadline: startedAt + 600_000 });
      child.stdout.emit("data", Buffer.from("listening on\n"));
      const acquired = await pending;
      expect(getArenaDatabaseUpgrade()).toEqual({
        startedAt,
        deadline: startedAt + 600_000,
        backgroundImport: true,
      });
      // Ready stays ready; a current acquisition doesn't spawn or wait for the import.
      const another = await manager.acquireCurrent();
      expect(another.server.port).toBe(4480);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runtime.terminatedPorts).toEqual([]);
      child.stdout.emit(
        "data",
        Buffer.from("noise\n[arena-upgrade] Background import " + end + " extra\n"),
      );
      expect(getArenaDatabaseUpgrade()?.backgroundImport).toBe(true);
      child.stdout.emit("data", Buffer.from("[arena-upgrade] Background im"));
      child.stdout.emit("data", Buffer.from("port " + end + "\r"));
      expect(getArenaDatabaseUpgrade()?.backgroundImport).toBe(true);
      child.stdout.emit("data", Buffer.from("\n"));
      expect(getArenaDatabaseUpgrade()).toBeNull();
      await another.release();
      await acquired.release();
      await manager.shutdown();
    },
  );

  test("engine stop and restart clear a background import even without a terminal line", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4480, 4481], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4480);
    child.stdout.emit(
      "data",
      Buffer.from(
        "[arena-upgrade] Importing OpenCode 1.x chats\n[arena-upgrade] Import startup budget exhausted; startup continues with import in the background\nlistening on\n",
      ),
    );
    const acquired = await pending;
    expect(getArenaDatabaseUpgrade()?.backgroundImport).toBe(true);
    await manager.shutdown();
    expect(getArenaDatabaseUpgrade()).toBeNull();
    const restarted = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    runtime.processForPort(4481).stdout.emit("data", Buffer.from("listening on\n"));
    const normal = await restarted;
    expect(getArenaDatabaseUpgrade()).toBeNull();
    await acquired.release();
    await normal.release();
    await manager.shutdown();
  });

  test("unexpected engine exit clears a ready-time background import", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4480], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4480);
    child.stdout.emit(
      "data",
      Buffer.from(
        "[arena-upgrade] Importing OpenCode 1.x chats\n[arena-upgrade] Import startup budget exhausted; startup continues with import in the background\nlistening on\n",
      ),
    );
    const acquired = await pending;
    expect(getArenaDatabaseUpgrade()?.backgroundImport).toBe(true);
    child.exitNormally(1);
    expect(getArenaDatabaseUpgrade()).toBeNull();
    // Node can drain stdout after exit; it must not restore a dead generation's state.
    child.stdout.emit(
      "data",
      Buffer.from(
        "[arena-upgrade] Import startup budget exhausted; startup continues with import in the background\n",
      ),
    );
    expect(getArenaDatabaseUpgrade()).toBeNull();
    await acquired.release();
    await manager.shutdown();
  });

  test("records an unexpected engine exit only once the daemon has outlived it", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4495, 4496], { autoAnnounce: false });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4495);
    child.announceListening();
    const acquired = await pending;

    // Ending the daemon's process tree on a Windows quit can end the engine first, with exit code
    // 1. A daemon ended a moment later must not have recorded it by then.
    const exitedAt = Date.now();
    child.exitNormally(1);
    // Its last write ends inside a two-byte character, which the decoder holds until stderr ends.
    child.stderr.emit("data", Buffer.from("written as it ended: ı").subarray(0, -1));
    child.stderr.emit("end");
    await vi.advanceTimersByTimeAsync(ENGINE_EXIT_REPORT_DELAY_MS - 1);
    expect(crashReports.reportCrash).not.toHaveBeenCalled();

    // A daemon that lives on records it, with the stderr that arrived after the exit.
    await vi.advanceTimersByTimeAsync(1);
    expect(crashReports.reportCrash).toHaveBeenCalledTimes(1);
    expect(crashReports.reportCrash).toHaveBeenCalledWith(
      {
        process: "engine",
        kind: "exit",
        message: "The battle engine exited unexpectedly",
        exitCode: 1,
        signal: null,
        occurredAt: exitedAt,
      },
      {
        sections: [{ title: "engine stderr", lines: ["written as it ended: �"] }],
        logPaths: [resolveEngineLogPath()],
      },
    );
    await acquired.release();

    // A stop the daemon asked for is still never recorded.
    const restarted = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    runtime.processForPort(4496).announceListening();
    await (await restarted).release();
    await manager.shutdown();
    await vi.advanceTimersByTimeAsync(ENGINE_EXIT_REPORT_DELAY_MS);
    expect(runtime.terminatedPorts).toEqual([4496]);
    expect(crashReports.reportCrash).toHaveBeenCalledTimes(1);
  });

  test("an engine crash carries its stderr whole: split characters and a line the cap cut before", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4497], { autoAnnounce: false });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4497);
    child.announceListening();
    const acquired = await pending;

    // The last two lines are exactly as long as the tail's cap, so the cap drops the line before
    // them whole and keeps the first of them. The second line's "ı" is two bytes, and a chunk ends
    // between them.
    const first = "panic: out of memory";
    const second = `at C:\\Users\\Kullanıcı\\${"z".repeat(ENGINE_STDERR_TAIL_CHARACTERS - first.length - 23)}`;
    const kept = Buffer.from(`${first}\n${second}`);
    expect(kept.toString()).toHaveLength(ENGINE_STDERR_TAIL_CHARACTERS);
    child.stderr.emit("data", Buffer.from("starting\n"));
    const split = kept.indexOf("ı") + 1;
    child.stderr.emit("data", kept.subarray(0, split));
    child.stderr.emit("data", kept.subarray(split));
    child.exitNormally(1);
    await vi.advanceTimersByTimeAsync(ENGINE_EXIT_REPORT_DELAY_MS);

    expect(crashReports.reportCrash).toHaveBeenCalledWith(expect.anything(), {
      sections: [{ title: "engine stderr", lines: [first, second] }],
      logPaths: [resolveEngineLogPath()],
    });
    await acquired.release();
    await manager.shutdown();
  });

  test("an engine crash carries the engine's newest memory sample and how old it was", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4498], {
      autoAnnounce: false,
      launchKind: "arena-binary",
    });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4498);
    const sample = (uptime: number) =>
      `[arena-memory] ${JSON.stringify({
        uptime,
        rss: 512 * 1024 ** 2,
        peakRss: 1024 ** 3,
        commit: 600 * 1024 ** 2,
        peakCommit: 1024 ** 3,
        heapUsed: 100 * 1024 ** 2,
        external: 10 * 1024 ** 2,
        arrayBuffers: 5 * 1024 ** 2,
        systemCommit: { used: 20 * 1024 ** 3, limit: 32 * 1024 ** 3 },
        windowsErrorReporting: true,
      })}\n`;
    child.stdout.emit("data", Buffer.from(`listening on\n${sample(1)}`));
    const acquired = await pending;
    await vi.advanceTimersByTimeAsync(30_000);
    // The next sample arrives in two chunks; only the whole line counts.
    const newest = sample(31);
    child.stdout.emit("data", Buffer.from(newest.slice(0, 50)));
    child.stdout.emit("data", Buffer.from(newest.slice(50)));
    await vi.advanceTimersByTimeAsync(12_000);
    child.exitNormally(1);
    await vi.advanceTimersByTimeAsync(ENGINE_EXIT_REPORT_DELAY_MS);

    expect(crashReports.reportCrash).toHaveBeenCalledWith(expect.anything(), {
      sections: [
        { title: "engine stderr", lines: [] },
        {
          title: "engine memory",
          lines: [
            "sampled 12s before the exit, engine up 31s",
            "engine: rss 512 MiB (peak 1.0 GiB), commit 600 MiB (peak 1.0 GiB), JS heap 100 MiB, external 10 MiB, array buffers 5 MiB",
            "system commit: 20.0 GiB of 32.0 GiB",
          ],
        },
      ],
      logPaths: [resolveEngineLogPath()],
    });
    await acquired.release();
    await manager.shutdown();
  });

  test("a Windows crash status waits for what Windows recorded about the engine", async () => {
    vi.useFakeTimers();
    const windowsReport = { title: "windows error report", lines: ["faulting module: x"] };
    windowsErrorReports.readWindowsErrorReport.mockResolvedValueOnce(windowsReport);
    const { manager, runtime } = createTestManager([4499], { autoAnnounce: false });
    const pending = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    const child = runtime.processForPort(4499);
    child.announceListening();
    const acquired = await pending;

    const exitedAt = Date.now();
    child.exitNormally(3221226505);
    await vi.advanceTimersByTimeAsync(ENGINE_EXIT_REPORT_DELAY_MS);

    expect(windowsErrorReports.readWindowsErrorReport).toHaveBeenCalledWith({
      pid: child.pid,
      exitedAt,
    });
    expect(crashReports.reportCrash).toHaveBeenCalledWith(
      expect.objectContaining({ exitCode: 3221226505 }),
      {
        sections: [{ title: "engine stderr", lines: [] }, windowsReport],
        logPaths: [resolveEngineLogPath()],
      },
    );
    await acquired.release();
    await manager.shutdown();
  });

  test("dedicated starts wait for an ongoing upgrade before spawning", async () => {
    vi.useFakeTimers();
    installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
    const { manager, runtime } = createTestManager([4483, 4484], {
      autoAnnounce: false,
      launchKind: "arena-source",
    });
    const first = manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(0);
    runtime
      .processForPort(4483)
      .stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
    const dedicated = manager.acquireDedicated({ PROFILE: "other" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.spawnCalls).toHaveLength(1);
    runtime.processForPort(4483).announceListening();
    const current = await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.spawnCalls).toHaveLength(2);
    runtime.processForPort(4484).announceListening();
    const second = await dedicated;
    await second.release();
    await current.release();
  });

  test.each([false, true])(
    "a hung Arena upgrade is killed at ten minutes, import=%s",
    async (importing) => {
      vi.useFakeTimers();
      installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
      const { manager, runtime } = createTestManager([4481], {
        autoAnnounce: false,
        launchKind: "arena-binary",
      });
      const acquisition = manager.acquireCurrent();
      const failure = expect(acquisition).rejects.toThrow("10-minute database upgrade limit");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10_000);
      const child = runtime.processForPort(4481);
      child.stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
      if (importing)
        child.stdout.emit(
          "data",
          Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n" + "z".repeat(9000)),
        );
      await vi.advanceTimersByTimeAsync(589_999);
      expect(runtime.terminatedPorts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(runtime.terminatedPorts).toEqual([4481]);
      expect(getArenaDatabaseUpgrade()).toBeNull();
      expect(await runtime.managedProcesses.list()).toEqual([]);
    },
  );

  test.each(["arena-source", undefined] as const)(
    "keeps thirty seconds without an Arena upgrade signal: %s",
    async (launchKind) => {
      vi.useFakeTimers();
      installArenaCredentials({ mode: "byok", openRouterApiKey: "test-key" });
      const { manager, runtime } = createTestManager([4482], { autoAnnounce: false, launchKind });
      const acquisition = manager.acquireCurrent();
      const failure = expect(acquisition).rejects.toThrow("OpenCode server startup timeout");
      await vi.advanceTimersByTimeAsync(0);
      if (!launchKind)
        runtime
          .processForPort(4482)
          .stdout.emit("data", Buffer.from("[arena-upgrade] Importing OpenCode 1.x chats\n"));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(runtime.terminatedPorts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(runtime.terminatedPorts).toEqual([4482]);
    },
  );

  test("startup timeout kills the spawned server and removes its managed-process record", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4471], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    const failure = expect(acquisition).rejects.toThrow("OpenCode server startup timeout");
    await runtime.settle();

    await vi.advanceTimersByTimeAsync(30_000);

    await failure;
    expect(runtime.terminatedPorts).toEqual([4471]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("postpones starts after repeated startup failures and fails them at once meanwhile", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4490, 4491, 4492], { autoAnnounce: false });
    const failStart = async (port: number) => {
      const acquisition = manager.acquireCurrent();
      const failure = expect(acquisition).rejects.toThrow("OpenCode server exited with code 1");
      await vi.waitFor(() => expect(runtime.launchedPorts).toContain(port));
      runtime.processForPort(port).exitNormally(1);
      await failure;
    };

    await failStart(4490);
    // One retry goes at once: a single failure can be transient.
    await failStart(4491);

    await expect(manager.acquireCurrent()).rejects.toThrow(
      "The engine failed to start 2 times; the next try is in 5 s.",
    );
    await expect(manager.acquireNew()).rejects.toThrow("OpenCode server exited with code 1");
    expect(runtime.launchedPorts).toEqual([4490, 4491]);

    await vi.advanceTimersByTimeAsync(5_000);
    const recovered = manager.acquireCurrent();
    await vi.waitFor(() => expect(runtime.launchedPorts).toEqual([4490, 4491, 4492]));
    runtime.processForPort(4492).announceListening();
    const acquisition = await recovered;
    expect(acquisition.server.url).toBe("http://127.0.0.1:4492");
    await acquisition.release();
  });

  test("doubles the wait between failed starts up to five minutes", async () => {
    vi.useFakeTimers();
    const ports = Array.from({ length: 10 }, (_, index) => 4500 + index);
    const { manager, runtime } = createTestManager(ports, { autoAnnounce: false });
    const waits: string[] = [];
    for (const [index, port] of ports.entries()) {
      const acquisition = manager.acquireCurrent();
      const failure = expect(acquisition).rejects.toThrow("OpenCode server exited with code 1");
      await vi.waitFor(() => expect(runtime.launchedPorts).toContain(port));
      runtime.processForPort(port).exitNormally(1);
      await failure;
      // The first failure is retried at once, which would start the next port here.
      if (index > 0) {
        const postponed = await manager.acquireCurrent().then(
          () => "started",
          (error: Error) => /next try is in (\d+) s/.exec(error.message)?.[1] ?? error.message,
        );
        waits.push(postponed);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      }
    }
    expect(waits).toEqual(["5", "10", "20", "40", "80", "160", "300", "300", "300"]);
    expect(runtime.launchedPorts).toEqual(ports);
  });

  test("a shutdown clears a postponed start, so a new key or setting starts at once", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4520, 4521, 4522], { autoAnnounce: false });
    for (const port of [4520, 4521]) {
      const acquisition = manager.acquireCurrent();
      const failure = expect(acquisition).rejects.toThrow("OpenCode server exited with code 1");
      await vi.waitFor(() => expect(runtime.launchedPorts).toContain(port));
      runtime.processForPort(port).exitNormally(1);
      await failure;
    }
    await expect(manager.acquireCurrent()).rejects.toThrow("the next try is in");

    await manager.shutdown();

    const restarted = manager.acquireCurrent();
    await vi.waitFor(() => expect(runtime.launchedPorts).toEqual([4520, 4521, 4522]));
    runtime.processForPort(4522).announceListening();
    await (await restarted).release();
  });

  test("aborted acquisition transfers no reference and leaves startup reusable", async () => {
    const { manager, runtime } = createTestManager([4477], { autoAnnounce: false });
    const controller = new AbortController();

    const abortedAcquisition = manager.acquireCurrent(controller.signal);
    await runtime.settle();
    controller.abort(new Error("catalog refresh expired"));

    await expect(abortedAcquisition).rejects.toThrow("catalog refresh expired");
    runtime.processForPort(4477).announceListening();

    const nextAcquisition = await manager.acquireCurrent();
    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4477");
    expect(runtime.launchedPorts).toEqual([4477]);

    await nextAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4477]);
  });

  test("shutdown kills a server that is still starting", async () => {
    const { manager, runtime } = createTestManager([4472], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();

    await manager.shutdown();

    await expect(acquisition).rejects.toThrow("OpenCode server exited with code null");
    expect(runtime.terminatedPorts).toEqual([4472]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("dedicated server startup is protected from retired cleanup", async () => {
    const { manager, runtime } = createTestManager([4473, 4474], { autoAnnounce: false });

    const currentStart = manager.acquireCurrent();
    await runtime.settle();
    runtime.processForPort(4473).announceListening();
    const currentAcquisition = await currentStart;

    const dedicatedStart = manager.acquireDedicated({ TEST_ENV: "custom" });
    await runtime.settle();

    await currentAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4473]);

    runtime.processForPort(4474).announceListening();
    const dedicatedAcquisition = await dedicatedStart;

    expect(dedicatedAcquisition.server.url).toBe("http://127.0.0.1:4474");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4473, 4474]);
  });

  test("acquireExisting keeps a retired dedicated server alive until every reference releases", async () => {
    const { manager, runtime } = createTestManager([4475]);

    const dedicatedAcquisition = await manager.acquireDedicated({ PASEO_AGENT_ID: "parent" });
    const existingAcquisition = manager.acquireExisting(dedicatedAcquisition.server.url);

    expect(existingAcquisition?.server.url).toBe("http://127.0.0.1:4475");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);

    await existingAcquisition?.release();
    expect(runtime.terminatedPorts).toEqual([4475]);
  });

  test("acquireExisting returns null for unknown or dead server urls", async () => {
    const { manager, runtime } = createTestManager([4476]);

    const acquisition = await manager.acquireDedicated({ PASEO_AGENT_ID: "parent" });
    const url = acquisition.server.url;

    expect(manager.acquireExisting("http://127.0.0.1:9999")).toBe(null);

    await acquisition.release();
    expect(runtime.terminatedPorts).toEqual([4476]);
    expect(manager.acquireExisting(url)).toBe(null);
  });

  test("repeated rotations leave zero unreferenced retired servers", async () => {
    const { manager, runtime } = createTestManager([4501, 4502, 4503]);

    const firstAcquisition = await manager.acquireCurrent();
    const secondAcquisition = await manager.acquireNew();
    await secondAcquisition.release();
    const thirdAcquisition = await manager.acquireNew();
    await thirdAcquisition.release();
    await firstAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4502, 4503, 4501]);
  });

  test("final release detaches the terminating generation before a concurrent acquire", async () => {
    const { manager, runtime } = createTestManager([4551, 4552]);

    const first = await manager.acquireCurrent();
    const release = first.release();
    const next = await manager.acquireCurrent();

    await release;
    expect(next.server.url).toBe("http://127.0.0.1:4552");
    expect(runtime.terminatedPorts).toEqual([4551]);

    await next.release();
  });
});

describe("OpenCodeServerManager managed process ledger", () => {
  test("records helper server starts and removes the record on process exit", async () => {
    const { manager, runtime } = createTestManager([4601]);

    await manager.acquireCurrent();

    expect(await runtime.managedProcesses.list()).toEqual([
      {
        id: "managed-process-1",
        owner: { provider: "opencode", kind: "helper-server" },
        pid: 14601,
        command: "opencode",
        args: ["serve", "--port", "4601"],
        metadata: { port: 4601 },
        identity: { commandLine: null, startedAt: null },
        createdAt: "test-created-at",
      },
    ]);

    runtime.processForPort(4601).exitNormally();
    await runtime.settle();

    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("removes helper server records on shutdown", async () => {
    const { manager, runtime } = createTestManager([4602]);

    await manager.acquireCurrent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4602]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("starts helper server from opencode-home", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-server-home-"));
    const opencodeHomeDir = path.join(tempDir, "opencode-home");
    try {
      const { manager, runtime } = createTestManager([4603], { opencodeHomeDir });

      const acquisition = await manager.acquireCurrent();

      expect(runtime.spawnCalls).toEqual([
        expect.objectContaining({
          command: "opencode",
          args: ["serve", "--port", "4603"],
          options: expect.objectContaining({ cwd: opencodeHomeDir }),
        }),
      ]);

      await acquisition.release();
      await manager.shutdown();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === "win32")(
  "OpenCodeServerManager Windows OpenCode npm install",
  () => {
    test("resolves the Windows npm shim to its native helper executable", async () => {
      const detectedOpenCode = await findExecutable("opencode");
      expect(detectedOpenCode, "Windows CI must install opencode-ai before server tests").not.toBe(
        null,
      );
      expect(path.extname(detectedOpenCode!).toLowerCase()).toBe(".cmd");

      const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-real-windows-"));
      const opencodeHomeDir = path.join(tempDir, "opencode-home");
      const runtime = new FakeOpenCodeServerRuntime([4604], { autoAnnounce: true });
      const manager = new OpenCodeServerManager({
        logger: createTestLogger(),
        managedProcesses: runtime.managedProcesses,
        resolveHomeDir: () => opencodeHomeDir,
        portAllocator: runtime.allocatePort,
        spawnServerProcess: runtime.spawnServerProcess,
        terminateProcess: runtime.terminateProcess,
      });

      try {
        // Resolve the actual npm installation. Generation lifecycle coverage above
        // owns process readiness; this regression owns the Windows launch command.
        const acquisition = await manager.acquireCurrent();
        const records = await runtime.managedProcesses.list();
        expect(records).toHaveLength(1);
        const record = records[0]!;
        expect(path.extname(record.command).toLowerCase()).toBe(".exe");
        expect(path.normalize(record.command).toLowerCase()).toMatch(
          /opencode-(?:ai|windows-(?:x64|arm64))[\\/]bin[\\/]opencode\.exe$/,
        );
        expect(record.command.toLowerCase()).not.toBe(detectedOpenCode!.toLowerCase());
        expect(record.args).toEqual(["serve", "--port", String(acquisition.server.port)]);
        await acquisition.release();
      } finally {
        await manager.shutdown();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

/** Stands in for the app session that announces a key handover. */
const appWindow = {};

/** Loads its catalog from the manager the way the real opencode client does, once `ready`. */
function createArenaCatalogClient(
  manager: OpenCodeServerManager,
  ready: Promise<void>,
): { client: AgentClient; readonly acquires: number } {
  let acquires = 0;
  const client: AgentClient = {
    provider: "opencode",
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async fetchCatalog(options) {
      acquires += 1;
      const acquisition = options.force
        ? await manager.acquireNew()
        : await manager.acquireCurrent();
      await acquisition.release();
      return { models: [], modes: [{ id: "build", label: "Build" }] };
    },
    async isAvailable() {
      await ready;
      return true;
    },
  };
  return {
    client,
    get acquires() {
      return acquires;
    },
  };
}

function readStdinPayload(
  runtime: FakeOpenCodeServerRuntime,
  port: number,
): Record<string, unknown> {
  return JSON.parse(runtime.processForPort(port).stdin?.read()?.toString() ?? "null");
}

function createTestManager(
  ports: number[],
  options: {
    autoAnnounce?: boolean;
    baseEnv?: Record<string, string>;
    opencodeHomeDir?: string;
    getArenaDaemonUrls?: GetArenaDaemonUrls;
    controlToken?: string;
    launchKind?: "arena-source" | "arena-binary";
    includeStdin?: boolean;
    portAllocator?: () => Promise<number>;
    terminationGate?: Promise<void>;
    logger?: Logger;
  } = {},
): {
  manager: OpenCodeServerManager;
  runtime: FakeOpenCodeServerRuntime;
} {
  const { opencodeHomeDir } = options;
  const runtime = new FakeOpenCodeServerRuntime(ports, {
    autoAnnounce: options.autoAnnounce ?? true,
    launchKind: options.launchKind,
    includeStdin: options.includeStdin,
    terminationGate: options.terminationGate,
  });
  return {
    manager: new OpenCodeServerManager({
      logger: options.logger ?? createTestLogger(),
      baseEnv: options.baseEnv,
      managedProcesses: runtime.managedProcesses,
      portAllocator: options.portAllocator ?? runtime.allocatePort,
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      resolveHomeDir: () =>
        opencodeHomeDir ?? path.join(os.tmpdir(), "agent-duel-opencode-server-manager-test"),
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
      getArenaDaemonUrls:
        options.getArenaDaemonUrls ??
        (() => arenaDaemonUrls({ address: "127.0.0.1", family: "IPv4", port: 6768 })),
      controlToken: options.controlToken,
    }),
    runtime,
  };
}

function createCapturingLogger(): { logger: Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { logger: pino({ level: "info" }, stream), records };
}

class FakeOpenCodeServerRuntime {
  readonly managedProcesses = new FakeManagedProcesses();
  readonly terminatedPorts: number[] = [];
  readonly spawnCalls: Array<{
    command: string;
    args: string[];
    options: Parameters<OpenCodeServerProcessSpawner>[2];
  }> = [];
  private readonly ports: number[];
  private readonly autoAnnounce: boolean;
  private readonly includeStdin: boolean;
  private readonly terminationGate?: Promise<void>;
  private readonly processesByChild = new Map<ChildProcess, FakeOpenCodeProcess>();
  private readonly processesByPort = new Map<number, FakeOpenCodeProcess>();

  private readonly launchKind?: "arena-source" | "arena-binary";

  constructor(
    ports: number[],
    options: {
      autoAnnounce: boolean;
      launchKind?: "arena-source" | "arena-binary";
      includeStdin?: boolean;
      terminationGate?: Promise<void>;
    },
  ) {
    this.ports = [...ports];
    this.autoAnnounce = options.autoAnnounce;
    this.launchKind = options.launchKind;
    this.includeStdin = options.includeStdin ?? true;
    this.terminationGate = options.terminationGate;
  }

  get launchedPorts(): number[] {
    return Array.from(this.processesByPort.keys());
  }

  readonly allocatePort: OpenCodePortAllocator = async () => {
    const port = this.ports.shift();
    if (!port) {
      throw new Error("No fake OpenCode port available");
    }
    return port;
  };

  readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver = async () => ({
    command: "opencode",
    args: [],
    ...(this.launchKind ? { kind: this.launchKind } : {}),
  });

  readonly spawnServerProcess: OpenCodeServerProcessSpawner = (command, args, options) => {
    this.spawnCalls.push({ command, args, options });
    const port = Number(args.at(-1));
    const process = new FakeOpenCodeProcess({
      port,
      pid: 10_000 + port,
      includeStdin: this.includeStdin,
    });
    this.processesByChild.set(process.child, process);
    this.processesByPort.set(port, process);
    if (this.autoAnnounce) {
      queueMicrotask(() => process.announceListening());
    }
    return process.child;
  };

  readonly terminateProcess: ProcessTerminator = async (target: TreeKillTarget) => {
    const process = this.processForChild(target as ChildProcess);
    this.terminatedPorts.push(process.port);
    await this.terminationGate;
    process.exitBySignal("SIGTERM");
    return "terminated";
  };

  processForPort(port: number): FakeOpenCodeProcess {
    const process = this.processesByPort.get(port);
    if (!process) {
      throw new Error(`No fake OpenCode process for port ${port}`);
    }
    return process;
  }

  async settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  private processForChild(child: ChildProcess): FakeOpenCodeProcess {
    const process = this.processesByChild.get(child);
    if (!process) {
      throw new Error("Unknown fake OpenCode process");
    }
    return process;
  }
}

class FakeOpenCodeProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin: PassThrough | null;
  readonly child: ChildProcess;
  readonly port: number;
  readonly pid: number;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(options: { port: number; pid: number; includeStdin?: boolean }) {
    super();
    this.port = options.port;
    this.pid = options.pid;
    this.stdin = options.includeStdin === false ? null : new PassThrough();
    this.child = this as unknown as ChildProcess;
  }

  announceListening(): void {
    this.stdout.emit("data", Buffer.from("listening on"));
  }

  exitNormally(code = 0): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }

  exitBySignal(signal: NodeJS.Signals): void {
    this.killed = true;
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }

  markKillSignalSent(): void {
    this.killed = true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.exitBySignal(signal ?? "SIGTERM");
    return true;
  }
}

class FakeManagedProcesses implements ManagedProcessRegistry {
  private records: ManagedProcessRecord[] = [];

  async record(input: ManagedProcessRecordInput): Promise<ManagedProcessRecord> {
    const record: ManagedProcessRecord = {
      id: `managed-process-${this.records.length + 1}`,
      ...input,
      metadata: input.metadata ?? {},
      identity: { commandLine: null, startedAt: null },
      createdAt: "test-created-at",
    };
    this.records.push(record);
    return record;
  }

  async remove(id: string): Promise<void> {
    this.records = this.records.filter((record) => record.id !== id);
  }

  async list(): Promise<ManagedProcessRecord[]> {
    return this.records;
  }

  async reapStale(): Promise<ManagedProcessReapResult> {
    return {
      checked: 0,
      dead: 0,
      mismatched: 0,
      removed: 0,
      terminated: 0,
      errors: [],
    };
  }
}
