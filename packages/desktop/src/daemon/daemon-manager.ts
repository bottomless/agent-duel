import { readFileSync } from "node:fs";
import path from "node:path";
import { app, ipcMain, powerMonitor } from "electron";
import log from "electron-log/main";
import { normalizeLoopbackToLocalhost } from "@getpaseo/protocol/daemon-endpoints";
import {
  resolvePaseoHome,
  startDaemonInstance,
  DaemonInstanceError,
  stopDaemonInstance,
  readDaemonInstance,
  isSameDaemonInstance,
  readLocalCredentialForTarget,
  TerminalCleanupNotConfirmedError,
  type DaemonInstance,
} from "@getpaseo/server/daemon-control";
import { releaseStoppedMarker } from "@getpaseo/server/crash-reports";
import {
  copyAttachmentFileToManagedStorage,
  deleteManagedAttachmentFile,
  garbageCollectManagedAttachmentFiles,
  readManagedFileBase64,
  writeAttachmentBase64,
  writeAttachmentBytes,
} from "../features/attachments.js";
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  type AppUpdateCheckIntent,
  type AppReleaseChannel,
} from "../features/auto-updater.js";
import {
  getBundledCliShimPath,
  getCliInstallStatus,
  installCli,
  uninstallCli,
} from "../integrations/cli-install/index.js";
import {
  openLocalTransportSession,
  sendLocalTransportMessage,
  closeLocalTransportSession,
} from "./local-transport.js";
import { createNodeEntrypointInvocation, resolveDaemonRunnerEntrypoint } from "./runtime-paths.js";
import {
  ExternalCliCommandError,
  runExternalCliJsonCommand,
  runExternalCliTextCommand,
} from "./cli/external.js";
import {
  createDesktopSettingsCommandHandlers,
  type DesktopCommandHandler,
} from "../settings/desktop-settings-commands.js";
import type { DesktopSettings } from "../settings/desktop-settings.js";
import { getDesktopSettingsStore } from "../settings/desktop-settings-electron.js";
import { isRunningUnderARM64Translation } from "../system/arm64-translation.js";
import { listSystemSleeps } from "../system/sleeps.js";
import { describeSandbox } from "../diagnostics/sandbox.js";
import { getDesktopAppLogs } from "../diagnostics/app-logs.js";
import { getDesktopUpdaterDiagnostics } from "../diagnostics/updater.js";
import {
  deleteLegacySkillSelection,
  readLegacySkillSelection,
} from "../integrations/legacy-skill-selection.js";
import { tailFile } from "../diagnostics/tail-file.js";
import { readPackagedDeploymentConfig } from "../deployment-config.js";

const DAEMON_LOG_FILENAME = "daemon.log";
const DAEMON_WORK_PROBE_MS = 2_000;
let ownedLaunch: { home: string; instance: DaemonInstance } | null = null;

function packagedArenaEnvironment(): NodeJS.ProcessEnv {
  if (!app.isPackaged) return {};
  const { controlPlane, arenaBuildSha } = readPackagedDeploymentConfig();
  return {
    PASEO_ARENA_BACKEND_EXECUTABLE: path.join(
      process.resourcesPath,
      "arena",
      process.platform === "win32" ? "agent-duel-arena.exe" : "agent-duel-arena",
    ),
    // A bring-your-own-key build overrides values inherited from the login shell with undefined,
    // which spawn drops, so its daemon never requires sign-in.
    PASEO_CONTROL_PLANE_URL: controlPlane?.url,
    PASEO_SESSION_PUBLIC_KEY: controlPlane?.sessionPublicKey,
    OPENCODE_ARENA_BUILD_SHA: arenaBuildSha,
  };
}

type DesktopDaemonState = "starting" | "running" | "stopped" | "errored";
const DESKTOP_DAEMON_STOP_REASON_VALUES = [
  "manual_ipc",
  "settings",
  "host_remove",
  "quit",
  "app_update",
  "version_mismatch",
  "restart",
] as const;
export type DesktopDaemonStopReason = (typeof DESKTOP_DAEMON_STOP_REASON_VALUES)[number];

const DESKTOP_DAEMON_STOP_REASONS = new Set<string>(DESKTOP_DAEMON_STOP_REASON_VALUES);
const DEFAULT_DESKTOP_DAEMON_STOP_REASON: DesktopDaemonStopReason = "manual_ipc";

export interface DesktopDaemonStatus {
  serverId: string;
  status: DesktopDaemonState;
  listen: string | null;
  hostname: string | null;
  pid: number | null;
  home: string;
  version: string | null;
  desktopManaged: boolean;
  ownedByDesktop: boolean;
  startedAt: string | null;
  error: string | null;
}

interface DesktopDaemonLogs {
  logPath: string;
  contents: string;
}

function parseReleaseChannel(
  args: Record<string, unknown> | undefined,
): AppReleaseChannel | undefined {
  if (args?.releaseChannel === "beta") {
    return "beta";
  }
  if (args?.releaseChannel === "stable") {
    return "stable";
  }
  return undefined;
}

function parseAppUpdateCheckIntent(
  args: Record<string, unknown> | undefined,
): AppUpdateCheckIntent {
  return args?.intent === "manual" ? "manual" : "automatic";
}

function parseDesktopDaemonStopReason(
  args: Record<string, unknown> | undefined,
): DesktopDaemonStopReason {
  const reason = args?.reason;
  if (typeof reason === "string" && DESKTOP_DAEMON_STOP_REASONS.has(reason)) {
    return reason as DesktopDaemonStopReason;
  }
  return DEFAULT_DESKTOP_DAEMON_STOP_REASON;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function getPaseoHome(): string {
  return resolvePaseoHome(process.env);
}

function logFilePath(): string {
  return path.join(getPaseoHome(), DAEMON_LOG_FILENAME);
}

export function isDesktopManagedDaemonRunningSync(): boolean {
  if (!ownedLaunch) return false;
  try {
    const lock = JSON.parse(readFileSync(path.join(ownedLaunch.home, "paseo.pid"), "utf8"));
    return isSameDaemonInstance(lock, ownedLaunch.instance) && isProcessRunning(lock.pid);
  } catch {
    return false;
  }
}

export async function stopDesktopDaemonViaCli(
  reason: DesktopDaemonStopReason = DEFAULT_DESKTOP_DAEMON_STOP_REASON,
): Promise<void> {
  await stopDesktopDaemon(reason);
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function logDesktopDaemonLifecycle(message: string, details?: Record<string, unknown>): void {
  log.info("[desktop daemon]", message, {
    pid: process.pid,
    ...details,
  });
}

function statusFromDaemonProbe(
  payload: Record<string, unknown>,
  home: string,
): DesktopDaemonStatus {
  const local = typeof payload.localDaemon === "string" ? payload.localDaemon : "stopped";
  const processAlive = local === "running" || local === "not_ready";
  let status: DesktopDaemonState = "stopped";
  if (local === "not_ready") status = "starting";
  if (local === "running") status = "running";
  return {
    serverId: typeof payload.serverId === "string" ? payload.serverId : "",
    status,
    listen: typeof payload.listen === "string" ? payload.listen : null,
    hostname:
      status === "running" && typeof payload.hostname === "string" ? payload.hostname : null,
    pid: processAlive && typeof payload.pid === "number" ? payload.pid : null,
    home,
    version: typeof payload.daemonVersion === "string" ? payload.daemonVersion : null,
    desktopManaged: payload.desktopManaged === true,
    startedAt: typeof payload.startedAt === "string" ? payload.startedAt : null,
    ownedByDesktop: Boolean(
      ownedLaunch &&
      ownedLaunch.home === home &&
      payload.pid === ownedLaunch.instance.pid &&
      payload.startedAt === ownedLaunch.instance.startedAt,
    ),
    error: null,
  };
}

function resolveDesktopAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion();
  }

  try {
    const packageJsonPath = path.join(__dirname, "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to Electron's default version if the package metadata is unavailable.
  }

  return app.getVersion();
}

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

export async function resolveDesktopDaemonStatus(): Promise<DesktopDaemonStatus> {
  const home = getPaseoHome();

  try {
    // The app polls this while no local daemon runs. Answer that case in-process,
    // since launching the CLI once per poll keeps spawning processes while idle.
    if (!(await readDaemonInstance(home))) {
      return statusFromDaemonProbe({ localDaemon: "stopped" }, home);
    }

    const payload = (await runExternalCliJsonCommand([
      "daemon",
      "status",
      "--home",
      home,
      "--json",
    ])) as Record<string, unknown>;
    return statusFromDaemonProbe(payload, home);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logDesktopDaemonLifecycle("resolveStatus failed", { error: errorMessage });
    return {
      serverId: "",
      status: "errored",
      listen: null,
      hostname: null,
      pid: null,
      home,
      version: null,
      desktopManaged: false,
      ownedByDesktop: false,
      startedAt: null,
      error: errorMessage,
    };
  }
}

function normalizeVersion(version: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^v/i, "");
}

/**
 * The CLI cannot read the version from a daemon that requires sign-in (the signed-in official
 * build), so `/api/status`, which that daemon answers without a session, stands in. The answer is
 * trusted only when it names the same server id and listen address the CLI reported for this
 * daemon, so a different process on that port is never mistaken for it.
 */
async function readVersionFromHttpStatus(current: DesktopDaemonStatus): Promise<string | null> {
  if (!current.listen || !current.serverId) return null;
  try {
    // Throws for a Unix socket or a named pipe: `http:///tmp/paseo.sock` would ask a host named "tmp".
    const endpoint = normalizeLoopbackToLocalhost(current.listen);
    // A daemon with a password answers 401 without this. Sent only to this computer, since on another
    // network a LAN address can belong to a different machine.
    const credential = endpoint.startsWith("localhost:")
      ? readLocalCredentialForTarget(current.home, current.listen)
      : null;
    const response = await fetch(`http://${current.listen}/api/status`, {
      headers: credential ? { Authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    if (body.serverId !== current.serverId || body.listen !== current.listen) return null;
    return typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

function shouldRestartForVersion(current: DesktopDaemonStatus): boolean {
  if (!current.ownedByDesktop) return false;
  const appVersion = normalizeVersion(resolveDesktopAppVersion());
  const daemonVersion = normalizeVersion(current.version);
  return Boolean(appVersion && daemonVersion && appVersion !== daemonVersion);
}

function assertBuiltInDaemonManagementEnabled(settings: DesktopSettings): void {
  if (!settings.daemon.manageBuiltInDaemon) {
    throw new Error("Built-in daemon management is disabled.");
  }
}

/**
 * A daemon a desktop launched in this home, still running from before this launch: kept through a
 * quit so its agents and battles could finish (`quit-lifecycle.ts`). Taking it over lets this
 * launch's quit and version check stop it again; without that it ran until the machine restarted.
 * A daemon started from the CLI never carries `desktopManaged`, so it stays its owner's.
 */
async function adoptKeptDaemon(current: DesktopDaemonStatus): Promise<boolean> {
  if (ownedLaunch || !current.desktopManaged) return false;
  if (current.status !== "running" && current.status !== "starting") return false;
  const instance = await readDaemonInstance(current.home);
  if (!instance?.desktopManaged || instance.pid !== current.pid) return false;
  ownedLaunch = { home: current.home, instance };
  logDesktopDaemonLifecycle("took over a daemon kept running after quit", {
    pid: instance.pid,
    startedAt: instance.startedAt,
  });
  return true;
}

/**
 * Whether a daemon already running at launch would lose work if an update stopped it: one kept
 * through a quit can still be finishing a battle. A daemon that cannot say, or that the desktop did
 * not launch, counts as working.
 */
export async function isRunningDaemonWorking(): Promise<boolean> {
  const home = getPaseoHome();
  const instance = await readDaemonInstance(home);
  if (!instance) return false;
  if (!instance.desktopManaged || !instance.listen) return true;
  // A daemon with a password refuses the request without this.
  const credential = readLocalCredentialForTarget(home, instance.listen);
  try {
    const response = await fetch(`http://${instance.listen}/api/status`, {
      headers: credential ? { Authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.timeout(DAEMON_WORK_PROBE_MS),
    });
    const status = (await response.json()) as { working?: unknown };
    return status.working !== false;
  } catch {
    return true;
  }
}

/** Stops a daemon kept through the last quit, before an update replaces the app it runs from. */
export async function stopKeptDaemonForUpdate(): Promise<void> {
  const home = getPaseoHome();
  const instance = await readDaemonInstance(home);
  if (!instance?.desktopManaged) return;
  ownedLaunch = { home, instance };
  await stopDesktopDaemon("app_update");
}

async function startDaemon(): Promise<DesktopDaemonStatus> {
  assertBuiltInDaemonManagementEnabled(await getDesktopSettingsStore().get());

  const current = await resolveDesktopDaemonStatus();
  logDesktopDaemonLifecycle("initial status check before start", {
    status: current.status,
    pid: current.pid,
    listen: current.listen,
    serverId: current.serverId || null,
    error: current.error,
    desktopManaged: current.desktopManaged,
  });
  // `current` was read before the takeover, so it still says the daemon is not ours.
  const adopted = await adoptKeptDaemon(current);
  let status = adopted ? { ...current, ownedByDesktop: true } : current;
  if (status.status === "running" && status.ownedByDesktop && !normalizeVersion(status.version)) {
    status = { ...status, version: await readVersionFromHttpStatus(status) };
  }
  if (status.status === "running" || status.status === "starting") {
    if (shouldRestartForVersion(status)) {
      logDesktopDaemonLifecycle("daemon version mismatch, restarting", {
        appVersion: normalizeVersion(resolveDesktopAppVersion()),
        daemonVersion: normalizeVersion(status.version),
      });
      await stopDesktopDaemon("version_mismatch");
    } else {
      return status;
    }
  }

  const home = getPaseoHome();
  const invocation = createNodeEntrypointInvocation({
    entrypoint: resolveDaemonRunnerEntrypoint(),
    argvMode: "node-script",
    args: [],
    baseEnv: process.env,
  });
  try {
    await startDaemonInstance({
      home,
      timeoutMs: 30_000,
      ...invocation,
      env: {
        ...invocation.env,
        PASEO_CLI: getBundledCliShimPath(),
        ...packagedArenaEnvironment(),
      },
      mode: "managed",
      desktopManaged: true,
      onAcquired: (instance) => {
        ownedLaunch = { home, instance };
      },
    });
  } catch (error) {
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) throw error;
  }
  return resolveDesktopDaemonStatus();
}

export async function stopDesktopDaemon(
  reason: DesktopDaemonStopReason = DEFAULT_DESKTOP_DAEMON_STOP_REASON,
  confirmedInstance?: { pid: number; startedAt: string },
): Promise<DesktopDaemonStatus> {
  const home = getPaseoHome();
  const instance = await readDaemonInstance(home);
  const owned = Boolean(
    instance &&
    ownedLaunch &&
    ownedLaunch.home === home &&
    isSameDaemonInstance(instance, ownedLaunch.instance),
  );
  const explicit =
    reason === "manual_ipc" &&
    confirmedInstance &&
    instance &&
    instance.pid === confirmedInstance.pid &&
    instance.startedAt === confirmedInstance.startedAt;
  if (confirmedInstance && !explicit)
    throw new Error(
      "Daemon changed since confirmation; inspect its current home and PID before stopping it.",
    );
  if (!instance || (!owned && !explicit)) return resolveDesktopDaemonStatus();
  const keepTerminals = keepsTerminalsOnStop(reason, process.platform);
  logDesktopDaemonLifecycle("stopping captured supervisor", {
    reason,
    pid: instance.pid,
    owned,
    keepTerminals,
  });
  const result = await stopCapturedDaemon({ home, instance, reason, keepTerminals });
  if (result.forced && !result.usedLifecycleRpc) {
    // Asked for, not a crash: release its marker so the next start shows no crash report. A daemon
    // that took the RPC and then hung is still reported.
    releaseStoppedMarker({ home, name: "daemon" });
    logDesktopDaemonLifecycle("ended the daemon's process tree after the stop request failed", {
      reason,
      pid: instance.pid,
    });
  }
  if (owned) ownedLaunch = null;
  return resolveDesktopDaemonStatus();
}

export interface StopCapturedDaemonInput {
  home: string;
  instance: DaemonInstance;
  reason: DesktopDaemonStopReason;
  keepTerminals: boolean;
  platform?: NodeJS.Platform;
  stopInstance?: typeof stopDaemonInstance;
  runCliJson?: typeof runExternalCliJsonCommand;
  log?: typeof logDesktopDaemonLifecycle;
  /** How long a failed forced stop waits for the supervisor to be gone before it gives up. */
  exitConfirmMs?: number;
}

const FORCED_STOP_EXIT_CONFIRM_MS = 5_000;

/** Stops the supervisor desktop captured, keeping its terminals when asked and supported. */
export async function stopCapturedDaemon(
  input: StopCapturedDaemonInput,
): Promise<Awaited<ReturnType<typeof stopDaemonInstance>>> {
  const stopInstance = input.stopInstance ?? stopDaemonInstance;
  const runCliJson = input.runCliJson ?? runExternalCliJsonCommand;
  const logLifecycle = input.log ?? logDesktopDaemonLifecycle;
  // Windows has no signal a daemon can handle, so the stop goes through the CLI's lifecycle RPC. A
  // daemon with accounts refuses every connection without a signed-in session, and the CLI never
  // has one, so the RPC fails signed in or not. Without force that failure left the daemon running
  // after quit and failed every Install & restart. The instance is pinned by the caller and checked
  // again before the kill, so ending its process tree is the same stop, not a guess.
  const force = (input.platform ?? process.platform) === "win32";
  const stop = (keep: boolean) =>
    stopInstance(input.home, {
      instance: input.instance,
      timeoutMs: 15_000,
      force,
      keepTerminals: keep,
      requestShutdown: async (ready) => {
        await runCliJson([
          "daemon",
          "stop",
          "--host",
          ready.listen,
          ...(keep ? ["--keep-terminals"] : []),
          "--json",
        ]);
      },
    });
  // The forced stop ends the process tree with `taskkill /T /F`, which exits non-zero when it cannot
  // end some descendant, and the stop then throws though the tree is gone a moment later. On a
  // beta.23 update that aborted Install & restart and left the app without a daemon. What matters is
  // whether the supervisor exited: asked again without force or the CLI, a supervisor that is gone
  // comes back as not running, with its pid lock released and its terminals closed.
  const confirmExited = async () => {
    const deadline = Date.now() + (input.exitConfirmMs ?? FORCED_STOP_EXIT_CONFIRM_MS);
    for (;;) {
      try {
        const result = await stopInstance(input.home, {
          instance: input.instance,
          timeoutMs: 0,
          force: false,
          keepTerminals: false,
        });
        return result.action === "not_running";
      } catch (error) {
        // The stop runs its terminal cleanup only once the supervisor is gone, so this error means
        // it exited. A terminal cleanup it could not confirm is no reason to keep the crash marker
        // or abort Install & restart: the installer ends anything still running from the install
        // folder. On a plain quit a leftover worker waits for the next daemon's cleanup, and the
        // log line below records the error.
        if (error instanceof TerminalCleanupNotConfirmedError) return true;
        // Still running: Windows has no other way to ask it, so it refuses without force.
        const running =
          error instanceof DaemonInstanceError && error.code === "STOP_NO_GRACEFUL_CHANNEL";
        if (!running || Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  const stopOrConfirm = async (keep: boolean) => {
    try {
      return await stop(keep);
    } catch (error) {
      if (!force || !(await confirmExited())) throw error;
      logLifecycle("the forced stop reported an error, but the daemon exited", {
        reason: input.reason,
        pid: input.instance.pid,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        action: "stopped" as const,
        pid: input.instance.pid,
        forced: true,
        usedLifecycleRpc: false,
      };
    }
  };
  try {
    return await stopOrConfirm(input.keepTerminals);
  } catch (error) {
    // Keeping terminals only goes over the CLI's lifecycle RPC. Each refusal below comes before
    // anything reaches the daemon, so it is still running and a plain stop (SIGTERM off Windows)
    // closes it with its terminals, as every upgrade did before terminals could survive one.
    const refusal =
      input.keepTerminals && error instanceof ExternalCliCommandError
        ? describeKeepStopRefusal(error)
        : null;
    if (!refusal) throw error;
    logLifecycle(`${refusal}; stopping it and closing its terminals`, {
      reason: input.reason,
      pid: input.instance.pid,
    });
    return await stopOrConfirm(false);
  }
}

function describeKeepStopRefusal(error: ExternalCliCommandError): string | null {
  switch (error.code) {
    case "TERMINALS_KEEP_UNSUPPORTED": {
      // The daemon predates the feature.
      const version = typeof error.error?.version === "string" ? error.error.version : "unknown";
      return `daemon v${version} cannot keep terminals`;
    }
    // A daemon with accounts refuses the CLI, which never has a signed-in session, and refuses it
    // differently while its accounts service starts. Without this every macOS app update and
    // version-mismatch restart failed from beta.21 on (#210 made them keep terminals).
    case "SIGN_IN_REQUIRED":
    case "ACCOUNTS_UNAVAILABLE":
      return `daemon refused the CLI's keep stop (${error.code})`;
    default:
      return null;
  }
}

/**
 * Whether a desktop stop keeps the daemon's terminals running for the daemon that replaces it.
 * Only when one comes straight back (an app update, a version-mismatch restart), and never on
 * Windows: a surviving terminal worker runs Paseo.exe and would lock the install folder the
 * update replaces. Quit, Settings, host removal and manual stops close terminals.
 */
export function keepsTerminalsOnStop(
  reason: DesktopDaemonStopReason,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") return false;
  return reason === "app_update" || reason === "version_mismatch";
}

async function restartDaemon(): Promise<DesktopDaemonStatus> {
  await runExternalCliJsonCommand(["daemon", "restart", "--home", getPaseoHome(), "--json"]);
  return resolveDesktopDaemonStatus();
}

function getDaemonLogs(): DesktopDaemonLogs {
  const logPath = logFilePath();
  return {
    logPath,
    contents: tailFile(logPath, 100),
  };
}

async function getCliDaemonStatus(): Promise<string> {
  return await runExternalCliTextCommand(["daemon", "status", "--home", getPaseoHome()]);
}

async function getLocalDaemonVersion(): Promise<{ version: string | null; error: string | null }> {
  const status = await resolveDesktopDaemonStatus();
  if (status.status !== "running") {
    return { version: null, error: "Daemon is not running." };
  }
  return {
    version: status.version,
    error: status.version ? null : "Running daemon did not report a version.",
  };
}

async function resolveRequestedReleaseChannel(
  args: Record<string, unknown> | undefined,
): Promise<AppReleaseChannel> {
  return parseReleaseChannel(args) ?? (await getDesktopSettingsStore().get()).releaseChannel;
}

// ---------------------------------------------------------------------------
// IPC registration
// ---------------------------------------------------------------------------

export function createDaemonCommandHandlers(): Record<string, DesktopCommandHandler> {
  return {
    ...createDesktopSettingsCommandHandlers({ settingsStore: getDesktopSettingsStore() }),
    desktop_get_runtime_info: () => ({
      appVersion: resolveDesktopAppVersion(),
      runningUnderARM64Translation: isRunningUnderARM64Translation(),
    }),
    desktop_daemon_status: () => resolveDesktopDaemonStatus(),
    desktop_local_credential: async (args) => {
      const instance = await readDaemonInstance(getPaseoHome());
      if (!instance?.desktopManaged || typeof args?.listen !== "string") return null;
      return readLocalCredentialForTarget(getPaseoHome(), args.listen);
    },
    start_desktop_daemon: () => startDaemon(),
    stop_desktop_daemon: (args) =>
      stopDesktopDaemon(
        parseDesktopDaemonStopReason(args),
        typeof args?.pid === "number" && typeof args.startedAt === "string"
          ? { pid: args.pid, startedAt: args.startedAt }
          : undefined,
      ),
    restart_desktop_daemon: () => restartDaemon(),
    desktop_daemon_logs: () => getDaemonLogs(),
    desktop_sandbox_diagnostics: () =>
      describeSandbox({
        disabled: app.commandLine.hasSwitch("no-sandbox"),
        launcherReason: process.env.PASEO_DESKTOP_SANDBOX_REASON,
      }),
    desktop_app_logs: () => getDesktopAppLogs(),
    desktop_update_diagnostics: () => getDesktopUpdaterDiagnostics(),
    desktop_get_system_idle_time: () => powerMonitor.getSystemIdleTime() * 1000,
    desktop_get_system_sleeps: () => listSystemSleeps(),
    cli_daemon_status: () => getCliDaemonStatus(),
    write_attachment_base64: (args, windowId) => writeAttachmentBase64(args ?? {}, windowId),
    write_attachment_bytes: (args, windowId) => writeAttachmentBytes(args ?? {}, windowId),
    copy_attachment_file: (args, windowId) =>
      copyAttachmentFileToManagedStorage(args ?? {}, windowId),
    read_file_base64: (args, windowId) => readManagedFileBase64(args ?? {}, windowId),
    delete_attachment_file: (args, windowId) => deleteManagedAttachmentFile(args ?? {}, windowId),
    garbage_collect_attachment_files: (args, windowId) =>
      garbageCollectManagedAttachmentFiles(args ?? {}, windowId),
    open_local_daemon_transport: async (args) => await openLocalTransportSession(args),
    send_local_daemon_transport_message: async (args) => {
      await sendLocalTransportMessage(
        args as { sessionId: string; text?: string; binaryBase64?: string },
      );
    },
    close_local_daemon_transport: (args) => {
      const sessionId =
        typeof args === "object" && args !== null && "sessionId" in args
          ? (args as { sessionId: string }).sessionId
          : "";
      if (sessionId) closeLocalTransportSession(sessionId);
    },
    check_app_update: async (args) => {
      const currentVersion = resolveDesktopAppVersion();
      return checkForAppUpdate({
        currentVersion,
        releaseChannel: await resolveRequestedReleaseChannel(args),
        intent: parseAppUpdateCheckIntent(args),
      });
    },
    install_app_update: async (args) => {
      const currentVersion = resolveDesktopAppVersion();
      return downloadAndInstallUpdate(
        { currentVersion, releaseChannel: await resolveRequestedReleaseChannel(args) },
        async () => {
          await stopDesktopDaemon("app_update");
        },
      );
    },
    get_local_daemon_version: () => getLocalDaemonVersion(),
    install_cli: () => installCli(),
    uninstall_cli: () => uninstallCli(),
    get_cli_install_status: () => getCliInstallStatus(),
    read_legacy_skill_selection: () => readLegacySkillSelection(),
    delete_legacy_skill_selection: () => deleteLegacySkillSelection(),
  };
}

export function registerDaemonManager(): void {
  const handlers = createDaemonCommandHandlers();

  ipcMain.handle("paseo:invoke", async (event, command: string, args?: Record<string, unknown>) => {
    const handler = handlers[command];
    if (!handler) {
      throw new Error(`Unknown desktop command: ${command}`);
    }
    return await handler(args, event.sender.id);
  });
}
