import inspector from "node:inspector";
import { app, dialog } from "electron";
import log from "electron-log/main";
import { readPackagedDeploymentConfig } from "../deployment-config.js";

const DEBUGGER_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "inspect",
  "inspect-brk",
  "inspect-port",
  "inspect-wait",
] as const;

interface DebuggerProbe {
  hasSwitch: (name: string) => boolean;
  inspectorUrl: () => string | undefined;
}

/** What would let a debugger attach: a debugging switch, or an inspector already listening. */
export function attachedDebuggers({ hasSwitch, inspectorUrl }: DebuggerProbe): string[] {
  const switches = DEBUGGER_SWITCHES.filter((name) => hasSwitch(name)).map((name) => `--${name}`);
  return inspectorUrl() === undefined ? switches : [...switches, "inspector"];
}

/** False only in a release build. */
export function isDebuggingAllowed(): boolean {
  return !app.isPackaged || readPackagedDeploymentConfig().debuggingAllowed;
}

/** Call after every Chromium switch, including `PASEO_ELECTRON_FLAGS`, and before any window exists. */
export function refuseDebuggersInRelease(): void {
  if (isDebuggingAllowed()) return;
  const attached = attachedDebuggers({
    hasSwitch: (name) => app.commandLine.hasSwitch(name),
    inspectorUrl: () => inspector.url(),
  });
  if (attached.length === 0) return;
  log.error("[debugging] refused a release launch with a debugger", { attached });
  dialog.showErrorBox(
    "Agent Duel can't start",
    `This build doesn't run with a debugger attached. Start it without ${attached.join(", ")}.`,
  );
  process.exit(1);
}
