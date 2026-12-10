import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import type { Logger } from "pino";
import type { GetArenaDaemonUrls } from "../../../arena/daemon-urls.js";

import { findExecutable } from "../../../../executable-resolution/executable-resolution.js";
import { spawnProcess, type SpawnProcessOptions } from "../../../../utils/spawn.js";
import { terminateWithTreeKill, type ProcessTerminator } from "../../../../utils/tree-kill.js";
import type { ManagedProcessRegistry } from "../../../managed-processes/managed-processes.js";
import { reportCrash } from "../../../crash-reports/reporter.js";
import type { CrashInput } from "../../../crash-reports/store.js";
import {
  createProviderEnv,
  resolveProviderLaunch,
  type ProviderLaunchSource,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { resolveEngineLogPath, resolveOpenCodeHomeDir } from "./paths.js";
import { resolveAgentPluginsLayout } from "../../../agent-plugins/layout.js";
import { resolvePaseoHome } from "../../../paseo-home.js";
import {
  openCodeStartupTimeoutMessage,
  hasArenaDatabaseUpgradeLine,
  arenaBackgroundImportLine,
  ARENA_DATABASE_UPGRADE_TIMEOUT_MS,
} from "./startup-timeout.js";
import { setArenaDatabaseUpgrade } from "./arena-upgrade.js";
import {
  isArenaCredentialsCurrent,
  issueArenaLaunchCredentials,
  pendingArenaCredentialsHandover,
  revokeArenaRuntimeCredentials,
  type ArenaCredentials,
  type ArenaCredentialsSnapshot,
} from "../../../accounts/credentials.js";
import {
  OpenCodeEventConsumer,
  type OpenCodeEventConsumerFactory,
  type OpenCodeEventSource,
} from "./event-consumer.js";

/** Budget for the OpenCode HTTP server to become usable after spawn. */
export const OPENCODE_SERVER_STARTUP_TIMEOUT_MS = 30_000;
/** One stalled SSE attempt plus enough time for the consumer's retry. */
export const OPENCODE_EVENT_STREAM_READY_TIMEOUT_MS = 45_000;
// An engine that fails to start fails the same way on the next try: a database a newer version
// upgraded, a broken install. Anything can ask for the engine (the activity poll every second),
// so after the first retry each start waits longer, and every wait fails at once with the last
// error. A shutdown, which a key or settings change does, clears the wait.
const OPENCODE_STARTUP_RETRY_BASE_MS = 5_000;
const OPENCODE_STARTUP_RETRY_MAX_MS = 5 * 60_000;
const OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000;
const OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;
const OPENCODE_CONTROL_TOKEN_ENV = "PASEO_OPENCODE_CONTROL_TOKEN";
// How much of the engine's last stderr a crash report carries.
export const ENGINE_STDERR_TAIL_CHARACTERS = 8_192;
const ENGINE_STDERR_TAIL_LINES = 40;
/**
 * How long the daemon outlives an unexpected engine exit before it records it. Ending the daemon's
 * process tree (`taskkill /T /F` when a Windows quit cannot stop it over the CLI, or Windows
 * itself at shut down) can end the engine first, with exit code 1. A daemon ended with it never
 * records that exit. Stderr the engine wrote just before it ended arrives meanwhile too.
 */
export const ENGINE_EXIT_REPORT_DELAY_MS = 2_000;

/** The end of the engine's stderr. `startsMidLine` says the cap cut its first line. */
interface StderrTail {
  readonly text: string;
  readonly startsMidLine: boolean;
}

/**
 * Passes a stream's output on as UTF-8 text decoded as one stream: a chunk can end inside a
 * multi-byte character, and a stream can end inside one.
 */
function onDecodedText(stream: Readable | null, onText: (text: string) => void): void {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  const pass = (text: string) => {
    if (text.length > 0) onText(text);
  };
  stream.on("data", (data: Buffer) => pass(decoder.write(data)));
  stream.on("end", () => pass(decoder.end()));
}

function appendStderrTail(tail: StderrTail, output: string): StderrTail {
  const text = tail.text + output;
  const cut = text.length - ENGINE_STDERR_TAIL_CHARACTERS;
  if (cut <= 0) return { text, startsMidLine: tail.startsMidLine };
  // The kept tail starts a line only when the character cut just before it ended one.
  return { text: text.slice(cut), startsMidLine: text[cut - 1] !== "\n" };
}

/**
 * The engine's last stderr lines. `startsMidLine` says the cap cut the tail's first line, so that
 * piece is left out.
 */
export function stderrTailLines(tail: string, startsMidLine: boolean): string[] {
  const lines = stripVTControlCharacters(tail).split(/\r?\n/);
  if (startsMidLine) lines.shift();
  return lines.filter((line) => line.trim().length > 0).slice(-ENGINE_STDERR_TAIL_LINES);
}

export const ARENA_BACKEND_ROOT_ENV = "PASEO_ARENA_BACKEND_ROOT";
export const ARENA_BACKEND_EXECUTABLE_ENV = "PASEO_ARENA_BACKEND_EXECUTABLE";

function hashControlToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isInside(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
}

/**
 * The daemon's environment without the `OPENCODE_*` variables it inherited from the user's login shell. Those are
 * for the user's own OpenCode: `OPENCODE_DISABLE_CHANNEL_DB` or a relative `OPENCODE_DB` would point the Arena engine
 * at stock OpenCode's database, which the engine's ownership guard accepts for the default home, and
 * `OPENCODE_ARENA=0` would turn Arena off. These stay:
 * - the desktop's `OPENCODE_ARENA_*` values (the build SHA the engine checks);
 * - `OPENCODE_CONFIG_DIR`, where the user keeps their OpenCode setup. The engine skips its config
 *   (`userConfig: false`) but reads the global AGENTS.md there, and the plugin import reads the rest;
 * - `OPENCODE_DB` naming `:memory:` or a database inside `PASEO_HOME`, the documented engine database override.
 * The daemon's own values are applied on top afterwards.
 */
export function withoutInheritedOpenCodeEnv(
  env: NonNullable<SpawnProcessOptions["baseEnv"]>,
): NonNullable<SpawnProcessOptions["baseEnv"]> {
  const home = resolvePaseoHome(env);
  const keep = (key: string, value: string | undefined): boolean => {
    if (!key.startsWith("OPENCODE_")) return true;
    if (key.startsWith("OPENCODE_ARENA_") || key === "OPENCODE_CONFIG_DIR") return true;
    if (key !== "OPENCODE_DB" || value === undefined) return false;
    return value === ":memory:" || (path.isAbsolute(value) && isInside(home, value));
  };
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => keep(key, value)));
}

/** The engine's one-time stdin startup payload; `mode` tells it which credential follows. */
function arenaStdinPayload(credentials: ArenaCredentials, controlTokenHash: string): string {
  switch (credentials.mode) {
    case "hosted":
      return JSON.stringify({
        mode: "hosted",
        token: credentials.token,
        controlPlaneUrl: credentials.controlPlaneUrl,
        researchPartition: credentials.researchPartition,
        researchAccountID: credentials.researchAccountID,
        controlTokenHash,
      });
    case "byok":
      return JSON.stringify({
        mode: "byok",
        openRouterApiKey: credentials.openRouterApiKey,
        controlTokenHash,
      });
  }
}

export interface OpenCodeServerAcquisition {
  environment: Record<string, string>;
  server: { port: number; url: string; controlToken: string };
  events: OpenCodeEventSource;
  release: () => Promise<void>;
}

export interface OpenCodeServerManagerLike {
  acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireDedicated(env: Record<string, string>): Promise<OpenCodeServerAcquisition>;
  acquireExisting(url: string): OpenCodeServerAcquisition | null;
  shutdown(): Promise<void>;
}

export interface OpenCodeServerGeneration {
  environment: Record<string, string>;
  process: ChildProcess;
  port: number;
  url: string;
  controlToken: string;
  refCount: number;
  retired: boolean;
  ready: Promise<void>;
  events: OpenCodeEventSource & { close(): Promise<void> };
  managedProcessId?: string;
  managedProcessRecord?: Promise<{ id: string } | null>;
  arenaRuntimeToken?: string;
  /** Set when the daemon stops this server, so its exit is not reported as a crash. */
  stopping?: boolean;
  databaseUpgrade?: boolean;
}

export type OpenCodePortAllocator = () => Promise<number>;
export type OpenCodeCommandPrefixResolver = () => Promise<{
  command: string;
  args: string[];
  kind?: ResolvedOpenCodeServerLaunch["kind"];
}>;
/** Creates a generation's event source; an Arena backend refuses requests without `controlToken`. */
export type OpenCodeServerEventSourceFactory = (
  options: Parameters<OpenCodeEventConsumerFactory>[0] & { controlToken: string },
) => OpenCodeEventSource & { close(): Promise<void> };
export type OpenCodeServerProcessSpawner = (
  command: string,
  args: string[],
  options: SpawnProcessOptions,
) => ChildProcess;

export interface ResolvedOpenCodeServerLaunch {
  command: string;
  args: string[];
  source: ProviderLaunchSource;
  kind: "arena-source" | "arena-binary" | "configured" | "stock";
  arenaBackendRoot: string | null;
}

interface ResolveOpenCodeServerLaunchOptions {
  arenaBackendRoot?: string | null;
  arenaBackendExecutable?: string | null;
  findBunBinary?: () => Promise<string | null>;
  fileExists?: (filePath: string) => Promise<boolean>;
  resolveStockBinary?: () => Promise<string>;
}

async function resolveArenaSourceLaunch(
  arenaBackendRoot: string,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  options: ResolveOpenCodeServerLaunchOptions,
): Promise<ResolvedOpenCodeServerLaunch> {
  const packageDirectory = path.resolve(arenaBackendRoot, "packages", "opencode");
  const entrypoint = path.join(packageDirectory, "src", "index.ts");
  const fileExists = options.fileExists ?? pathExists;
  if (!(await fileExists(entrypoint))) {
    throw new Error(
      `${ARENA_BACKEND_ROOT_ENV} does not point to an Agent Arena backend checkout: ${entrypoint} was not found.`,
    );
  }

  const findBunBinary = options.findBunBinary ?? (() => findExecutable("bun"));
  const bunBinary = await findBunBinary();
  if (!bunBinary) {
    throw new Error(
      `Bun is required to launch the Agent Arena backend from ${ARENA_BACKEND_ROOT_ENV}.`,
    );
  }

  const appendedArgs =
    runtimeSettings?.command?.mode === "append" ? (runtimeSettings.command.args ?? []) : [];
  return {
    command: bunBinary,
    args: [
      "--no-env-file",
      // Same heap policy as the packaged runtime (`build-arena-runtime.mjs`): collect more often
      // and keep a smaller heap, which a long-lived engine otherwise never gives back.
      "--smol",
      "--cwd",
      packageDirectory,
      "--conditions=browser",
      "src/index.ts",
      "--hostname",
      "127.0.0.1",
      ...appendedArgs,
    ],
    source: runtimeSettings?.command?.mode === "append" ? "append" : "default",
    kind: "arena-source",
    arenaBackendRoot: path.resolve(arenaBackendRoot),
  };
}

async function resolveArenaExecutableLaunch(
  executable: string,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  options: ResolveOpenCodeServerLaunchOptions,
): Promise<ResolvedOpenCodeServerLaunch> {
  const fileExists = options.fileExists ?? pathExists;
  if (!(await fileExists(executable))) {
    throw new Error(`${ARENA_BACKEND_EXECUTABLE_ENV} does not exist: ${executable}`);
  }
  const appendedArgs =
    runtimeSettings?.command?.mode === "append" ? (runtimeSettings.command.args ?? []) : [];
  return {
    command: executable,
    args: ["--hostname", "127.0.0.1", ...appendedArgs],
    source: runtimeSettings?.command?.mode === "append" ? "append" : "default",
    kind: "arena-binary",
    arenaBackendRoot: null,
  };
}

export async function resolveOpenCodeServerLaunch(
  runtimeSettings?: ProviderRuntimeSettings,
  options: ResolveOpenCodeServerLaunchOptions = {},
): Promise<ResolvedOpenCodeServerLaunch> {
  if (runtimeSettings?.command?.mode === "replace") {
    const launch = await resolveProviderLaunch({ commandConfig: runtimeSettings.command });
    return {
      ...launch,
      kind: "configured",
      arenaBackendRoot: null,
    };
  }

  const configuredExecutable =
    options.arenaBackendExecutable === undefined
      ? process.env[ARENA_BACKEND_EXECUTABLE_ENV]
      : options.arenaBackendExecutable;
  const arenaBackendExecutable = configuredExecutable?.trim();
  if (arenaBackendExecutable) {
    return resolveArenaExecutableLaunch(arenaBackendExecutable, runtimeSettings, options);
  }

  const configuredRoot =
    options.arenaBackendRoot === undefined
      ? process.env[ARENA_BACKEND_ROOT_ENV]
      : options.arenaBackendRoot;
  const arenaBackendRoot = configuredRoot?.trim();
  if (arenaBackendRoot) {
    return resolveArenaSourceLaunch(arenaBackendRoot, runtimeSettings, options);
  }

  const resolveStockBinary = options.resolveStockBinary ?? resolveOpenCodeBinary;
  const stockBinary = await resolveStockBinary();
  const launch = await resolveProviderLaunch({
    commandConfig: runtimeSettings?.command,
    defaultBinary: stockBinary,
  });
  return {
    ...launch,
    kind: "stock",
    arenaBackendRoot: null,
  };
}

export interface OpenCodeServerManagerOptions {
  logger: Logger;
  baseEnv?: SpawnProcessOptions["baseEnv"];
  runtimeSettings?: ProviderRuntimeSettings;
  managedProcesses?: ManagedProcessRegistry;
  terminateProcess?: ProcessTerminator;
  portAllocator?: OpenCodePortAllocator;
  resolveCommandPrefix?: OpenCodeCommandPrefixResolver;
  resolveHomeDir?: () => string;
  spawnServerProcess?: OpenCodeServerProcessSpawner;
  getArenaDaemonUrls?: GetArenaDaemonUrls;
  controlToken?: string;
  createEventSource?: OpenCodeServerEventSourceFactory;
  decorateServerEnv?: (env: Record<string, string>) => Record<string, string>;
}

export class OpenCodeServerManager implements OpenCodeServerManagerLike {
  private static instance: OpenCodeServerManager | null = null;
  private static exitHandlerRegistered = false;
  private static closing = false;
  /** Set when the daemon stops; unlike `shutdown()` (a key or settings restart), it is final. */
  private closed = false;
  private currentServer: OpenCodeServerGeneration | null = null;
  private retiredServers = new Set<OpenCodeServerGeneration>();
  private startPromise: Promise<OpenCodeServerGeneration> | null = null;
  private newServerPromise: Promise<OpenCodeServerGeneration> | null = null;
  private allServers = new Set<OpenCodeServerGeneration>();
  private shutdownPromise: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private startupFailures: { count: number; retryAt: number; error: Error } | null = null;
  private readonly logger: Logger;
  private readonly baseEnv?: SpawnProcessOptions["baseEnv"];
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly runtimeSettingsKey: string;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly terminateProcess: ProcessTerminator;
  private readonly portAllocator: OpenCodePortAllocator;
  private readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver;
  private readonly resolveHomeDir: () => string;
  private readonly spawnServerProcess: OpenCodeServerProcessSpawner;
  private readonly getArenaDaemonUrls?: GetArenaDaemonUrls;
  private readonly controlToken: string;
  private readonly createEventSource: OpenCodeServerEventSourceFactory;
  private readonly decorateServerEnv?: (env: Record<string, string>) => Record<string, string>;

  constructor(options: OpenCodeServerManagerOptions) {
    this.logger = options.logger;
    this.baseEnv = options.baseEnv;
    this.runtimeSettings = options.runtimeSettings;
    this.runtimeSettingsKey = JSON.stringify(this.runtimeSettings ?? {});
    this.managedProcesses = options.managedProcesses;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.portAllocator = options.portAllocator ?? findAvailablePort;
    this.resolveCommandPrefix =
      options.resolveCommandPrefix ??
      (async () => {
        const launch = await resolveOpenCodeServerLaunch(this.runtimeSettings);
        return launch;
      });
    this.resolveHomeDir = options.resolveHomeDir ?? resolveOpenCodeHomeDir;
    this.spawnServerProcess = options.spawnServerProcess ?? spawnProcess;
    this.getArenaDaemonUrls = options.getArenaDaemonUrls;
    this.controlToken = options.controlToken ?? randomUUID();
    this.createEventSource =
      options.createEventSource ?? ((input) => new OpenCodeEventConsumer(input));
    this.decorateServerEnv = options.decorateServerEnv;
  }

  static getInstance(
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
    options: Omit<OpenCodeServerManagerOptions, "logger" | "runtimeSettings"> = {},
  ): OpenCodeServerManager {
    const nextSettingsKey = JSON.stringify(runtimeSettings ?? {});
    if (!OpenCodeServerManager.instance) {
      OpenCodeServerManager.instance = new OpenCodeServerManager({
        logger,
        runtimeSettings,
        ...options,
      });
      OpenCodeServerManager.registerExitHandler();
      if (OpenCodeServerManager.closing) {
        OpenCodeServerManager.instance.closed = true;
      }
    } else if (OpenCodeServerManager.instance.runtimeSettingsKey !== nextSettingsKey) {
      logger.warn(
        {
          existingRuntimeSettings: OpenCodeServerManager.instance.runtimeSettingsKey,
          requestedRuntimeSettings: nextSettingsKey,
        },
        "OpenCode server manager already initialized with different runtime settings",
      );
    }
    return OpenCodeServerManager.instance;
  }

  /**
   * The daemon is stopping: from here on no engine starts. Engines already running keep serving
   * until they are stopped. Callers that still hold the manager, such as an in-flight apply or
   * the Arena activity poll, then fail at once instead of starting a new engine mid-shutdown.
   */
  static refuseNewStarts(): void {
    OpenCodeServerManager.closing = true;
    if (OpenCodeServerManager.instance) {
      OpenCodeServerManager.instance.closed = true;
    }
  }

  /**
   * Stops the engine for good. The closed manager stays the instance, so a caller that asks
   * for it while the daemon stops gets one that refuses to start an engine.
   */
  static async shutdownInstance(): Promise<void> {
    OpenCodeServerManager.refuseNewStarts();
    await OpenCodeServerManager.instance?.shutdown();
  }

  /** A daemon created later in the same process (tests) starts with a fresh manager. */
  static reopenAfterShutdown(): void {
    if (!OpenCodeServerManager.closing) {
      return;
    }
    OpenCodeServerManager.closing = false;
    OpenCodeServerManager.instance = null;
  }

  /** Stops Arena with its current credential while keeping manager identity stable. */
  static async restartInstance(): Promise<void> {
    await OpenCodeServerManager.instance?.shutdown();
  }

  private static registerExitHandler(): void {
    if (OpenCodeServerManager.exitHandlerRegistered) {
      return;
    }
    OpenCodeServerManager.exitHandlerRegistered = true;

    const cleanup = () => {
      void OpenCodeServerManager.shutdownInstance();
    };

    process.on("exit", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("SIGINT", cleanup);
  }

  async acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    signal?.throwIfAborted();
    const server = await waitForServerAcquisition(this.getCurrentServer(), signal);
    signal?.throwIfAborted();
    return this.acquireServer(server);
  }

  async acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    signal?.throwIfAborted();
    const server = await waitForServerAcquisition(this.getNewServer(), signal);
    signal?.throwIfAborted();
    return this.acquireServer(server);
  }

  async acquireDedicated(env: Record<string, string>): Promise<OpenCodeServerAcquisition> {
    // Dedicated settings must not race the one-time database copy/import.
    const upgrades = [...this.allServers].filter((server) => server.databaseUpgrade);
    if (upgrades.length > 0) await Promise.all(upgrades.map((server) => server.ready));
    const server = await this.startServer(env);
    server.retired = true;
    this.retiredServers.add(server);
    const acquisition = this.acquireServer(server);
    try {
      await server.ready;
      return acquisition;
    } catch (error) {
      await acquisition.release();
      throw error;
    }
  }

  acquireExisting(url: string): OpenCodeServerAcquisition | null {
    if (this.shutdownPromise) {
      return null;
    }
    const server = this.findLiveServerByUrl(url);
    return server ? this.acquireServer(server) : null;
  }

  private findLiveServerByUrl(url: string): OpenCodeServerGeneration | null {
    const servers = [
      ...(this.currentServer ? [this.currentServer] : []),
      ...Array.from(this.retiredServers),
    ];
    return servers.find((server) => server.url === url && this.isServerLive(server)) ?? null;
  }

  private isServerLive(server: OpenCodeServerGeneration): boolean {
    return (
      !server.process.killed &&
      server.process.exitCode === null &&
      server.process.signalCode === null
    );
  }

  private acquireServer(server: OpenCodeServerGeneration): OpenCodeServerAcquisition {
    server.refCount += 1;
    let releasePromise: Promise<void> | null = null;
    return {
      server: { port: server.port, url: server.url, controlToken: server.controlToken },
      events: server.events,
      environment: server.environment,
      release: async () => {
        if (releasePromise) {
          return releasePromise;
        }
        releasePromise = this.releaseServer(server);
        return releasePromise;
      },
    };
  }

  private async releaseServer(server: OpenCodeServerGeneration): Promise<void> {
    server.refCount = Math.max(0, server.refCount - 1);
    if (server.refCount > 0) {
      return;
    }

    if (this.currentServer === server) {
      this.currentServer = null;
      server.retired = true;
    }
    if (!server.retired) {
      return;
    }

    this.retiredServers.delete(server);
    this.logger.info(generationLogContext(server), "OpenCode server generation released");
    await this.killServer(server);
  }

  private async getNewServer(): Promise<OpenCodeServerGeneration> {
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    if (this.newServerPromise) {
      return this.newServerPromise;
    }
    const upgrading = [...this.allServers].find((server) => server.databaseUpgrade);
    if (upgrading) {
      await upgrading.ready;
      if (this.currentServer === upgrading) return upgrading;
    }

    this.newServerPromise = Promise.resolve()
      .then(async () => {
        // Before the rotation, so a postponed start leaves the current engine running.
        this.ensureOpen();
        this.ensureStartupRetryAllowed();
        await this.rotateCurrentServer();
        const server = await this.startServer();
        if (!server.retired) {
          this.currentServer = server;
        }
        await server.ready;
        return server;
      })
      .finally(() => {
        this.newServerPromise = null;
      });
    return this.newServerPromise;
  }

  private async getCurrentServer(): Promise<OpenCodeServerGeneration> {
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    const upgrades = [...this.allServers].filter(
      (server) => server.databaseUpgrade && server !== this.currentServer,
    );
    if (upgrades.length > 0) await Promise.all(upgrades.map((server) => server.ready));
    if (this.newServerPromise) {
      return this.newServerPromise;
    }

    if (this.startPromise) {
      const server = await this.startPromise;
      await server.ready;
      return server;
    }

    if (this.currentServer && !this.currentServer.process.killed) {
      await this.currentServer.ready;
      return this.currentServer;
    }

    this.startPromise = this.startServer().then((server) => {
      if (!server.retired) {
        this.currentServer = server;
      }
      return server;
    });
    const currentStart = this.startPromise;
    const result = await currentStart.finally(() => {
      if (this.startPromise === currentStart) {
        this.startPromise = null;
      }
    });
    await result.ready;
    return result;
  }

  private async rotateCurrentServer(): Promise<void> {
    const existing = this.currentServer;
    if (existing) {
      existing.retired = true;
      this.retiredServers.add(existing);
      this.currentServer = null;
      this.logger.info(generationLogContext(existing), "OpenCode server generation retired");
      await this.cleanupRetiredServers();
    }
    if (this.startPromise) {
      const pending = await this.startPromise;
      pending.retired = true;
      this.retiredServers.add(pending);
      this.currentServer = null;
      this.logger.info(generationLogContext(pending), "OpenCode server generation retired");
      await this.cleanupRetiredServers();
    }
  }

  /** An Arena engine starts without the `OPENCODE_*` variables of the user's shell. */
  private launchBaseEnv(isArenaLaunch: boolean): SpawnProcessOptions["baseEnv"] {
    return isArenaLaunch ? withoutInheritedOpenCodeEnv(this.baseEnv ?? process.env) : this.baseEnv;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error("The engine is not started because the daemon is shutting down");
    }
  }

  private async startServer(launchEnv?: Record<string, string>): Promise<OpenCodeServerGeneration> {
    this.ensureOpen();
    if (this.shutdownPromise) {
      await this.shutdownPromise;
    }
    this.ensureOpen();
    const lifecycleGeneration = this.lifecycleGeneration;
    const ensureCurrentGeneration = () => {
      if (this.lifecycleGeneration !== lifecycleGeneration) {
        throw new Error("OpenCode server startup was interrupted by shutdown");
      }
    };
    this.ensureStartupRetryAllowed();
    const launchPrefix = await this.resolveCommandPrefix();
    ensureCurrentGeneration();
    const isArenaLaunch =
      launchPrefix.kind === "arena-source" || launchPrefix.kind === "arena-binary";
    if (isArenaLaunch) {
      await waitForArenaCredentialsHandover(ensureCurrentGeneration);
    }
    const port = await this.portAllocator();
    ensureCurrentGeneration();
    const url = `http://127.0.0.1:${port}`;
    const serverArgs = [
      ...launchPrefix.args,
      ...(isArenaLaunch ? ["--arena-credentials-stdin"] : []),
      "serve",
      "--port",
      String(port),
    ];
    // Use a neutral OpenCode home as the server cwd. Launching from the user's
    // home directory causes OpenCode to treat it as the default workspace and
    // index the entire home tree.
    const serverCwd = this.resolveHomeDir();
    mkdirSync(serverCwd, { recursive: true });

    ensureCurrentGeneration();
    const arenaCredentials = isArenaLaunch ? this.issueLaunchArenaCredentials() : null;
    const arenaRuntimeToken = hostedArenaRuntimeToken(arenaCredentials);

    const existingConfigContent =
      launchEnv?.OPENCODE_CONFIG_CONTENT ??
      this.runtimeSettings?.env?.OPENCODE_CONFIG_CONTENT ??
      (typeof this.baseEnv?.OPENCODE_CONFIG_CONTENT === "string"
        ? this.baseEnv.OPENCODE_CONFIG_CONTENT
        : process.env.OPENCODE_CONFIG_CONTENT);
    // The bridge plugin hooks every session's shell, and an Arena backend's contestants are
    // sessions no Paseo agent is bound to.
    const bridgeEnv = isArenaLaunch
      ? undefined
      : this.decorateServerEnv?.(
          existingConfigContent ? { OPENCODE_CONFIG_CONTENT: existingConfigContent } : {},
        );
    const environment = createProviderEnv({
      baseEnv: this.launchBaseEnv(isArenaLaunch),
      runtimeSettings: this.runtimeSettings,
      overlays: [launchEnv, bridgeEnv],
    });
    const serverProcess = this.spawnServer({
      launchPrefix,
      serverArgs,
      serverCwd,
      isArenaLaunch,
      environment,
      arenaCredentials,
    });
    const startedAt = Date.now();
    const managedProcessRecord = this.recordManagedServerProcess({
      process: serverProcess,
      command: launchPrefix.command,
      args: serverArgs,
      port,
    });
    let resolveProcessExit!: (error: Error) => void;
    const processExit = new Promise<Error>((resolve) => {
      resolveProcessExit = resolve;
    });
    let resolveListening!: () => void;
    let rejectListening!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveListening = resolve;
      rejectListening = reject;
    });
    const server: OpenCodeServerGeneration = {
      environment,
      process: serverProcess,
      port,
      url,
      controlToken: this.controlToken,
      refCount: 0,
      retired: false,
      ready: Promise.resolve(),
      events: this.createEventSource({
        serverUrl: url,
        processExit,
        logger: this.logger,
        listening: ready,
        controlToken: this.controlToken,
      }),
      managedProcessRecord,
      arenaRuntimeToken,
    };
    this.allServers.add(server);
    this.logger.info(
      { ...generationLogContext(server), dedicated: launchEnv !== undefined },
      "OpenCode server generation started",
    );
    void managedProcessRecord.then((record) => {
      if (record && server.managedProcessRecord === managedProcessRecord) {
        server.managedProcessId = record.id;
      }
      return undefined;
    });

    let started = false;
    let settled = false;
    let stderrBuffer = "";
    // The end of stderr, where a crashing engine writes its last words; `stderrBuffer` keeps the
    // start for startup errors.
    let stderrTail: StderrTail = { text: "", startsMidLine: false };
    let stdoutBuffer = "";
    let upgradeDetected = false;
    let backgroundImport = false;
    let upgradeLineBuffer = "";
    let upgradeLineOverflow = false;
    let processEnded = false;
    const STARTUP_BUFFER_CAP = 8192;
    const appendCapped = (current: string, chunk: string): string => {
      if (current.length >= STARTUP_BUFFER_CAP) {
        return current;
      }
      const remaining = STARTUP_BUFFER_CAP - current.length;
      return current + chunk.slice(0, remaining);
    };
    const buildStartupErrorMessage = (headline: string): string => {
      const sections = [headline];
      const stderrTrimmed = stderrBuffer.trim();
      if (stderrTrimmed.length > 0) {
        sections.push(`stderr: ${stderrTrimmed}`);
      }
      const stdoutTrimmed = stdoutBuffer.trim();
      if (stdoutTrimmed.length > 0) {
        sections.push(`stdout: ${stdoutTrimmed}`);
      }
      return sections.join("\n");
    };

    {
      let timeout: ReturnType<typeof setTimeout>;
      const finishUpgrade = () => {
        server.databaseUpgrade = false;
        setArenaDatabaseUpgrade(server, null);
      };
      const failStartup = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        finishUpgrade();
        rejectListening(error);
      };
      const timedOut = () => {
        if (!started) {
          failStartup(
            new Error(buildStartupErrorMessage(openCodeStartupTimeoutMessage(upgradeDetected))),
          );
        }
      };
      timeout = setTimeout(timedOut, OPENCODE_SERVER_STARTUP_TIMEOUT_MS);

      const observeBackgroundImport = (output: string) => {
        const lines = (upgradeLineBuffer + output).split(/\r?\n/);
        const skipFirst = upgradeLineOverflow;
        const pendingLine = lines.pop()!;
        upgradeLineOverflow =
          pendingLine.length > STARTUP_BUFFER_CAP || (skipFirst && lines.length === 0);
        upgradeLineBuffer = pendingLine.slice(-STARTUP_BUFFER_CAP);
        for (const [index, line] of lines.entries()) {
          if (index === 0 && skipFirst) continue;
          const importing = arenaBackgroundImportLine(line);
          if (importing === undefined) continue;
          backgroundImport = importing;
          if (importing && started) {
            setArenaDatabaseUpgrade(server, {
              startedAt,
              deadline: startedAt + ARENA_DATABASE_UPGRADE_TIMEOUT_MS,
              backgroundImport: true,
            });
          } else if (!importing && started) {
            finishUpgrade();
          } else if (upgradeDetected) {
            setArenaDatabaseUpgrade(server, {
              startedAt,
              deadline: startedAt + ARENA_DATABASE_UPGRADE_TIMEOUT_MS,
            });
          }
        }
      };

      serverProcess.stdout?.on("data", (data: Buffer) => {
        const output = data.toString();
        stdoutBuffer = isArenaLaunch
          ? (stdoutBuffer + output).slice(-STARTUP_BUFFER_CAP)
          : appendCapped(stdoutBuffer, output);
        if (
          !settled &&
          !upgradeDetected &&
          isArenaLaunch &&
          hasArenaDatabaseUpgradeLine(stdoutBuffer)
        ) {
          upgradeDetected = true;
          server.databaseUpgrade = true;
          const deadline = startedAt + ARENA_DATABASE_UPGRADE_TIMEOUT_MS;
          clearTimeout(timeout);
          timeout = setTimeout(timedOut, Math.max(0, deadline - Date.now()));
          setArenaDatabaseUpgrade(server, { startedAt, deadline });
        }
        if (isArenaLaunch && !server.stopping && !processEnded) observeBackgroundImport(output);
        if ((isArenaLaunch ? stdoutBuffer : output).includes("listening on") && !settled) {
          started = true;
          settled = true;
          clearTimeout(timeout);
          server.databaseUpgrade = false;
          if (backgroundImport) {
            setArenaDatabaseUpgrade(server, {
              startedAt,
              deadline: startedAt + ARENA_DATABASE_UPGRADE_TIMEOUT_MS,
              backgroundImport: true,
            });
          } else finishUpgrade();
          resolveListening();
        }
      });

      onDecodedText(serverProcess.stderr, (output) => {
        stderrBuffer = appendCapped(stderrBuffer, output);
        stderrTail = appendStderrTail(stderrTail, output);
        this.logger.error({ stderr: output.trim() }, "OpenCode server stderr");
      });

      serverProcess.stdin?.on("error", (error) => {
        const headline = error instanceof Error ? error.message : String(error);
        failStartup(new Error(buildStartupErrorMessage(headline)));
      });

      serverProcess.on("error", (error) => {
        processEnded = true;
        finishUpgrade();
        const headline = error instanceof Error ? error.message : String(error);
        failStartup(new Error(buildStartupErrorMessage(headline)));
      });

      serverProcess.on("exit", (code, signal) => {
        processEnded = true;
        finishUpgrade();
        this.logger.info(
          { ...generationLogContext(server), code, signal },
          "OpenCode server generation exited",
        );
        resolveProcessExit(new Error(`OpenCode server exited with code ${code}`));
        if (!server.stopping) {
          const crash: CrashInput = {
            process: "engine",
            kind: "exit",
            message: started
              ? "The battle engine exited unexpectedly"
              : "The battle engine exited before it was ready",
            exitCode: code,
            signal,
            // The report carries the time of the exit, so it lines up with the logs.
            occurredAt: Date.now(),
          };
          // Unref'd: a daemon on its way out reports nothing for an engine that went first.
          setTimeout(() => {
            // Its last stderr leads, since the daemon log's tail may have moved past it; what it
            // was doing is in its own log.
            reportCrash(crash, {
              sections: [
                {
                  title: "engine stderr",
                  lines: stderrTailLines(stderrTail.text, stderrTail.startsMidLine),
                },
              ],
              logPaths: [resolveEngineLogPath()],
            });
          }, ENGINE_EXIT_REPORT_DELAY_MS).unref();
        }
        if (server.arenaRuntimeToken) {
          revokeArenaRuntimeCredentials(server.arenaRuntimeToken);
          server.arenaRuntimeToken = undefined;
        }
        this.allServers.delete(server);
        this.removeManagedServerRecord(server);
        if (!started) {
          failStartup(
            new Error(buildStartupErrorMessage(`OpenCode server exited with code ${code}`)),
          );
        }
        if (this.currentServer?.process === serverProcess) {
          this.currentServer = null;
        }
        for (const retired of Array.from(this.retiredServers)) {
          if (retired.process === serverProcess) {
            this.retiredServers.delete(retired);
          }
        }
      });
    }

    // A start that a shutdown interrupted neither failed nor succeeded.
    const isCurrentLifecycle = () => this.lifecycleGeneration === lifecycleGeneration;
    void ready.then(
      () => {
        if (isCurrentLifecycle()) this.startupFailures = null;
        return undefined;
      },
      (error: Error) => {
        if (isCurrentLifecycle()) this.recordStartupFailure(error);
      },
    );
    server.ready = ready.catch(async (error) => {
      await this.killServer(server);
      if (this.currentServer === server) {
        this.currentServer = null;
      }
      this.retiredServers.delete(server);
      throw error;
    });

    if (arenaCredentials) {
      await this.sendArenaLaunchCredentials(server, arenaCredentials);
    }

    return server;
  }

  private issueLaunchArenaCredentials(): ArenaCredentialsSnapshot {
    const arenaCredentials = issueArenaLaunchCredentials(
      this.getArenaDaemonUrls?.()?.runtimeBaseUrl ?? null,
    );
    if (!arenaCredentials) {
      throw new Error(
        "Arena credentials are unavailable; sign in or add an OpenRouter API key before starting Arena",
      );
    }
    if (!isArenaCredentialsCurrent(arenaCredentials)) {
      throw new Error("Arena credentials changed while starting the server");
    }
    return arenaCredentials;
  }

  private async sendArenaLaunchCredentials(
    server: OpenCodeServerGeneration,
    arenaCredentials: ArenaCredentialsSnapshot,
  ): Promise<void> {
    if (!isArenaCredentialsCurrent(arenaCredentials)) {
      await this.killServer(server);
      await server.ready.catch(() => undefined);
      throw new Error("Arena credentials changed while starting the server");
    }
    if (!server.process.stdin) {
      await this.killServer(server);
      await server.ready.catch(() => undefined);
      throw new Error("Arena server stdin is unavailable");
    }
    server.process.stdin.end(
      arenaStdinPayload(arenaCredentials.credentials, hashControlToken(this.controlToken)),
    );
  }

  private spawnServer(input: {
    launchPrefix: Awaited<ReturnType<OpenCodeCommandPrefixResolver>>;
    serverArgs: string[];
    serverCwd: string;
    isArenaLaunch: boolean;
    environment: Record<string, string>;
    arenaCredentials: ArenaCredentialsSnapshot | null;
  }): ChildProcess {
    // Source dev homes must not upgrade the packaged database. Keep XDG unchanged so provider
    // sign-ins (auth.json and mcp-auth.json) still use the developer's existing credentials.
    const useDevDatabase =
      input.launchPrefix.kind === "arena-source" &&
      Boolean(input.environment.PASEO_HOME) &&
      !input.environment.XDG_DATA_HOME &&
      input.environment.OPENCODE_DB === undefined;
    try {
      return this.spawnServerProcess(input.launchPrefix.command, input.serverArgs, {
        cwd: input.serverCwd,
        detached: process.platform !== "win32",
        stdio: [input.isArenaLaunch ? "pipe" : "ignore", "pipe", "pipe"],
        baseEnv: input.environment,
        // Kept out of `environment`, which sessions hand on as their harness environment.
        envOverlay: {
          ...(useDevDatabase ? { OPENCODE_DB: path.join(input.serverCwd, "opencode.db") } : {}),
          ...(this.getArenaDaemonUrls
            ? { PASEO_ARENA_PREVIEW_BASE_URL: this.getArenaDaemonUrls()?.previewBaseUrl }
            : {}),
          ...(input.isArenaLaunch
            ? {
                OPENROUTER_API_KEY: undefined,
                PASEO_ARENA_SESSION_TOKEN: undefined,
                PASEO_OPENROUTER_BASE_URL: undefined,
              }
            : {}),
          OPENCODE_LOG_FILE: resolveEngineLogPath(),
          // The engine loads the user's imported Claude Code and Codex plugins from here.
          AGENT_DUEL_IMPORTED_CONFIG: input.isArenaLaunch
            ? resolveAgentPluginsLayout(resolvePaseoHome()).imported
            : undefined,
          [OPENCODE_CONTROL_TOKEN_ENV]: input.isArenaLaunch ? undefined : this.controlToken,
        },
      });
    } catch (error) {
      if (input.arenaCredentials?.credentials.mode === "hosted") {
        revokeArenaRuntimeCredentials(input.arenaCredentials.credentials.token);
      }
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.lifecycleGeneration += 1;
    this.startupFailures = null;
    const servers = [
      ...(this.currentServer ? [this.currentServer] : []),
      ...Array.from(this.retiredServers),
      ...Array.from(this.allServers).filter(
        (server) => server !== this.currentServer && !this.retiredServers.has(server),
      ),
    ];
    for (const server of servers) {
      this.logger.info(generationLogContext(server), "OpenCode server generation stopping");
    }
    const shutdown = Promise.all(servers.map((server) => this.killServer(server))).then(() => {
      this.currentServer = null;
      this.retiredServers.clear();
      this.allServers.clear();
      return undefined;
    });
    let barrier: Promise<void>;
    barrier = shutdown.finally(() => {
      if (this.shutdownPromise === barrier) {
        this.shutdownPromise = null;
      }
    });
    this.shutdownPromise = barrier;
    return barrier;
  }

  private recordStartupFailure(error: Error): void {
    const count = (this.startupFailures?.count ?? 0) + 1;
    const delayMs =
      count < 2
        ? 0
        : Math.min(
            OPENCODE_STARTUP_RETRY_MAX_MS,
            OPENCODE_STARTUP_RETRY_BASE_MS * 2 ** (count - 2),
          );
    this.startupFailures = { count, retryAt: Date.now() + delayMs, error };
    if (delayMs > 0) {
      this.logger.warn({ failures: count, retryInMs: delayMs }, "OpenCode server start postponed");
    }
  }

  private ensureStartupRetryAllowed(): void {
    const failures = this.startupFailures;
    if (!failures) return;
    const waitMs = failures.retryAt - Date.now();
    if (waitMs <= 0) return;
    throw new Error(
      `${failures.error.message}\nThe engine failed to start ${failures.count} times; ` +
        `the next try is in ${Math.ceil(waitMs / 1000)} s.`,
    );
  }

  private async cleanupRetiredServers(): Promise<void> {
    const cleanup: Promise<void>[] = [];
    for (const server of Array.from(this.retiredServers)) {
      if (server.refCount === 0) {
        this.retiredServers.delete(server);
        cleanup.push(this.killServer(server));
      }
    }
    await Promise.all(cleanup);
  }

  private async killServer(server: OpenCodeServerGeneration): Promise<void> {
    server.stopping = true;
    server.databaseUpgrade = false;
    setArenaDatabaseUpgrade(server, null);
    if (server.arenaRuntimeToken) {
      revokeArenaRuntimeCredentials(server.arenaRuntimeToken);
      server.arenaRuntimeToken = undefined;
    }
    await server.events.close();
    if (
      (server.process.exitCode !== null && server.process.exitCode !== undefined) ||
      (server.process.signalCode !== null && server.process.signalCode !== undefined)
    ) {
      return;
    }
    const result = await this.terminateProcess(server.process, {
      gracefulTimeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS,
      onForceSignal: () => {
        this.logger.warn(
          { timeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          "OpenCode server did not exit after SIGTERM; sending SIGKILL",
        );
      },
    });
    if (result === "kill-timeout") {
      this.logger.warn(
        { timeoutMs: OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS },
        "OpenCode server did not report exit after SIGKILL",
      );
    }
    if (server.managedProcessId) {
      await this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      server.managedProcessRecord = undefined;
    } else {
      this.removeManagedServerRecord(server);
    }
  }

  private async recordManagedServerProcess(options: {
    process: ChildProcess;
    command: string;
    args: string[];
    port: number;
  }): Promise<{ id: string } | null> {
    const pid = options.process.pid;
    if (!this.managedProcesses || typeof pid !== "number" || pid <= 0) {
      return null;
    }

    try {
      return await this.managedProcesses.record({
        owner: { provider: "opencode", kind: "helper-server" },
        pid,
        command: options.command,
        args: options.args,
        metadata: { port: options.port },
      });
    } catch (error) {
      this.logger.warn(
        { err: error, pid, port: options.port },
        "Failed to record OpenCode helper process",
      );
      return null;
    }
  }

  private removeManagedProcessRecordWhenResolved(record: Promise<{ id: string } | null>): void {
    void record.then((resolved) => {
      if (resolved) {
        return this.removeManagedProcessId(resolved.id);
      }
      return undefined;
    });
  }

  private removeManagedServerRecord(server: OpenCodeServerGeneration): void {
    const record = server.managedProcessRecord;
    server.managedProcessRecord = undefined;
    if (server.managedProcessId) {
      void this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      return;
    }
    if (record) {
      this.removeManagedProcessRecordWhenResolved(record);
    }
  }

  private async removeManagedProcessId(id: string): Promise<void> {
    try {
      await this.managedProcesses?.remove(id);
    } catch (error) {
      this.logger.warn({ err: error, id }, "Failed to remove OpenCode helper process record");
    }
  }
}

/**
 * A BYOK daemon starts without its key, and the app hands it over just after connecting,
 * alongside the requests that reopen its chats. Wait for it before taking a port.
 */
async function waitForArenaCredentialsHandover(ensureCurrentGeneration: () => void): Promise<void> {
  const credentialsHandover = pendingArenaCredentialsHandover();
  if (credentialsHandover) {
    await credentialsHandover;
    ensureCurrentGeneration();
  }
}

function hostedArenaRuntimeToken(
  arenaCredentials: ArenaCredentialsSnapshot | null,
): string | undefined {
  return arenaCredentials?.credentials.mode === "hosted"
    ? arenaCredentials.credentials.token
    : undefined;
}

function generationLogContext(server: OpenCodeServerGeneration): Record<string, unknown> {
  return {
    pid: server.process.pid,
    port: server.port,
    url: server.url,
    refCount: server.refCount,
    retired: server.retired,
  };
}

async function waitForServerAcquisition<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await operation;
  let handleAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    handleAbort = () => reject(signal.reason);
    signal.addEventListener("abort", handleAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (handleAbort) signal.removeEventListener("abort", handleAbort);
  }
}

async function resolveOpenCodeBinary(): Promise<string> {
  const found = await findExecutable("opencode");
  if (!found) {
    throw new Error(
      "OpenCode binary not found. Install OpenCode (https://github.com/opencode-ai/opencode) and ensure it is available in your shell PATH.",
    );
  }

  if (process.platform === "win32" && path.extname(found).toLowerCase() === ".cmd") {
    const packageDirectories = [
      path.join(path.dirname(found), "node_modules", "opencode-ai"),
      path.join(path.dirname(found), "..", "opencode-ai"),
    ];
    for (const packageDirectory of packageDirectories) {
      const bundledBinary = path.join(packageDirectory, "bin", "opencode.exe");
      if (await pathExists(bundledBinary)) return bundledBinary;

      // Newer npm releases keep the executable in a platform dependency.
      // Resolve from the CLI package so nested installs and pnpm both work.
      try {
        const require = createRequire(path.join(packageDirectory, "package.json"));
        return require.resolve(`opencode-windows-${process.arch}/bin/opencode.exe`);
      } catch {
        // Try the other npm layout before retaining the original command.
      }
    }

    console.warn(
      "[opencode-server] Found opencode.cmd but could not resolve the real opencode.exe. " +
        "The process may not be properly terminated on exit. Path: %s",
      found,
    );
  }

  return found;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address) {
          resolve(address.port);
        } else {
          reject(new Error("Failed to allocate port"));
        }
      });
    });
    server.on("error", reject);
  });
}
