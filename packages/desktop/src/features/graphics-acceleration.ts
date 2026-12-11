import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readHardwareAcceleration } from "../settings/desktop-settings.js";

// Chromium only takes this choice before the app is ready, so it is read synchronously at start, and
// a crash that should change it is written synchronously too: Chromium ends the whole app when it
// runs out of ways to start a graphics process.

const CRASHES_FILENAME = "gpu-crashes.json";

/** Chromium starts a new graphics process after a crash, so one is harmless and only several count. */
const CRASHES_BEFORE_FALLBACK = 3;
const CRASH_WINDOW_MS = 24 * 60 * 60 * 1000;

const CrashesSchema = z.array(z.number()).catch([]);

function readCrashes(userDataPath: string, now: number): number[] {
  try {
    const raw = readFileSync(path.join(userDataPath, CRASHES_FILENAME), "utf8");
    return CrashesSchema.parse(JSON.parse(raw)).filter(
      (at) => Math.abs(now - at) < CRASH_WINDOW_MS,
    );
  } catch {
    return [];
  }
}

/** Remembers that the graphics process ended on its own. */
export function recordGraphicsCrash(userDataPath: string, now = Date.now()): void {
  try {
    const crashes = [...readCrashes(userDataPath, now), now].slice(-CRASHES_BEFORE_FALLBACK);
    writeFileSync(path.join(userDataPath, CRASHES_FILENAME), JSON.stringify(crashes));
  } catch {
    // A full disk costs the fallback, not the app.
  }
}

/** Forgets earlier crashes, so turning acceleration back on gets a fresh start. */
export function clearGraphicsCrashes(userDataPath: string): void {
  rmSync(path.join(userDataPath, CRASHES_FILENAME), { force: true });
}

export type GraphicsStart = "accelerated" | "off" | "crashed";

/**
 * How this launch draws: `off` when the user turned acceleration off, and `crashed` when it is on but
 * the graphics process kept crashing, which the caller saves as the user's setting.
 */
export function graphicsStart(userDataPath: string, now = Date.now()): GraphicsStart {
  if (!readHardwareAcceleration(userDataPath)) return "off";
  return readCrashes(userDataPath, now).length >= CRASHES_BEFORE_FALLBACK
    ? "crashed"
    : "accelerated";
}
