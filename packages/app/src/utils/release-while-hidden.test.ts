import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHiddenRelease } from "./release-while-hidden";

const SHOWN = { width: 400, height: 300 };
const HIDDEN = { width: 0, height: 0 };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup() {
  const calls: string[] = [];
  const hidden = createHiddenRelease({
    release: () => calls.push("release"),
    restore: () => calls.push("restore"),
  });
  return { calls, hidden };
}

it("releases once after ten seconds hidden and restores as soon as it shows", () => {
  const { calls, hidden } = setup();
  hidden.update(SHOWN);
  hidden.update(HIDDEN);
  hidden.update(HIDDEN);
  vi.advanceTimersByTime(9_999);
  expect(calls).toEqual([]);
  vi.advanceTimersByTime(60_000);
  expect(calls).toEqual(["release"]);
  expect(hidden.released()).toBe(true);
  hidden.update(SHOWN);
  hidden.update(SHOWN);
  expect(calls).toEqual(["release", "restore"]);
  expect(hidden.released()).toBe(false);
});

it("keeps everything through a quick switch and after it is disposed", () => {
  const { calls, hidden } = setup();
  hidden.update(HIDDEN);
  vi.advanceTimersByTime(5_000);
  hidden.update(SHOWN);
  vi.advanceTimersByTime(60_000);
  hidden.update(HIDDEN);
  hidden.dispose();
  vi.advanceTimersByTime(60_000);
  expect(calls).toEqual([]);
});
