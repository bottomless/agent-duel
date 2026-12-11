import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDesktopSettingsStore } from "../settings/desktop-settings";
import { clearGraphicsCrashes, graphicsStart, recordGraphicsCrash } from "./graphics-acceleration";

const HOUR = 60 * 60 * 1000;
let userData: string;

beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), "graphics-acceleration-"));
});
afterEach(() => rmSync(userData, { recursive: true, force: true }));

it("stays on for a fresh install, an unreadable settings file and a few crashes", () => {
  expect(graphicsStart(userData)).toBe("accelerated");
  writeFileSync(path.join(userData, "desktop-settings.json"), "{");
  writeFileSync(path.join(userData, "gpu-crashes.json"), "{");
  expect(graphicsStart(userData)).toBe("accelerated");
  recordGraphicsCrash(userData);
  recordGraphicsCrash(userData);
  expect(graphicsStart(userData)).toBe("accelerated");
});

it("falls back after three crashes within a day, not after three spread over days", () => {
  const now = Date.now();
  for (const ago of [60, 30, 0]) recordGraphicsCrash(userData, now - ago * HOUR);
  expect(graphicsStart(userData, now)).toBe("accelerated");
  for (const ago of [2, 1]) recordGraphicsCrash(userData, now - ago * HOUR);
  expect(graphicsStart(userData, now)).toBe("crashed");
});

it("follows the saved setting, and turning it back on starts over", async () => {
  const store = createDesktopSettingsStore({ userDataPath: userData });
  expect((await store.get()).hardwareAcceleration).toBe(true);
  await store.patch({ hardwareAcceleration: false });
  expect(graphicsStart(userData)).toBe("off");

  for (let crash = 0; crash < 3; crash += 1) recordGraphicsCrash(userData);
  await store.patch({ hardwareAcceleration: true });
  clearGraphicsCrashes(userData);
  expect(graphicsStart(userData)).toBe("accelerated");
});
