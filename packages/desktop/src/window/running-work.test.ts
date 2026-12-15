import { describe, expect, it } from "vitest";

import { createRunningWork } from "./running-work";

describe("running-work", () => {
  it("reports running work while any open window reports it", () => {
    const runningWork = createRunningWork();
    expect(runningWork.hasRunningWork()).toBe(false);

    runningWork.report(1, false);
    runningWork.report(2, true);
    expect(runningWork.hasRunningWork()).toBe(true);

    runningWork.closed(2);
    expect(runningWork.hasRunningWork()).toBe(false);
  });

  it("keeps the last window's report after it closes, until a new window reports", () => {
    const runningWork = createRunningWork();
    runningWork.report(1, true);
    runningWork.closed(1);
    expect(runningWork.hasRunningWork()).toBe(true);

    runningWork.report(2, false);
    expect(runningWork.hasRunningWork()).toBe(false);
  });
});
