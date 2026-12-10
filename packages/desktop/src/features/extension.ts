import { existsSync } from "node:fs";
import path from "node:path";
import { BrowserWindow, ipcMain, screen } from "electron";
import log from "electron-log/main";

const MAX_REQUEST_LENGTH = 16_384;

/** Helpers the native module calls back into for what only Electron knows. */
interface ExtensionHost {
  toScreenPoint(x: number, y: number): { x: number; y: number };
}

interface NativeExtension {
  start(): void;
  call(windowHandle: Buffer, request: string, host: ExtensionHost): unknown;
}

const host: ExtensionHost = {
  // Electron converts only on Windows and Linux; macOS already shares one coordinate space.
  toScreenPoint: (x, y) =>
    process.platform === "darwin" ? { x, y } : screen.dipToScreenPoint({ x, y }),
};

function loadExtension(): NativeExtension | null {
  // Only builds that ship one carry it; source and BYOK builds have none.
  const modulePath = path.join(__dirname, "../native/extension.node");
  if (!existsSync(modulePath)) return null;
  try {
    const loaded: NativeExtension = require(modulePath);
    loaded.start();
    return loaded;
  } catch (error) {
    log.warn("[extension] unavailable", error);
    return null;
  }
}

export function registerExtensionHandlers(): void {
  const extension = loadExtension();

  ipcMain.handle("paseo:extension:call", (event, request: unknown): string | null => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) {
      throw new Error("The extension is available only to an Agent Duel window");
    }
    if (event.senderFrame !== event.sender.mainFrame) {
      throw new Error("The extension requires the application frame");
    }
    if (typeof request !== "string" || request.length > MAX_REQUEST_LENGTH) {
      throw new Error("The extension request is invalid");
    }
    if (!extension) return null;
    const reply = extension.call(window.getNativeWindowHandle(), request, host);
    return typeof reply === "string" ? reply : null;
  });
}
