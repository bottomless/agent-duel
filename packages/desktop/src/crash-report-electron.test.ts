import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metrics: [] as unknown[],
  features: {} as Record<string, string>,
  gpuInfo: {} as unknown,
}));
vi.mock("electron", () => ({
  app: {
    getAppMetrics: () => mocks.metrics,
    getGPUFeatureStatus: () => mocks.features,
    getGPUInfo: () => Promise.resolve(mocks.gpuInfo),
  },
}));
vi.mock("@getpaseo/server", () => ({
  formatBytes: (bytes: number) => `${bytes / 1024 ** 2} MB`,
  formatDuration: (seconds: number) => `${seconds}s`,
}));

import { describeElectronState, startElectronStateSampling } from "./crash-report-electron.js";

function metric(type: string, megabytes: number, extra: Record<string, unknown> = {}) {
  const kilobytes = megabytes * 1024;
  return {
    type,
    memory: {
      workingSetSize: kilobytes,
      peakWorkingSetSize: kilobytes * 2,
      privateBytes: kilobytes,
    },
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(process, "getSystemMemoryInfo");
});

test("a crash report carries Electron's processes, the sample before the crash, and the GPU", async () => {
  vi.useFakeTimers({ now: 0 });
  Object.assign(process, {
    getSystemMemoryInfo: () => ({ total: 0, free: 0, swapTotal: 32 * 1024, swapFree: 1024 }),
  });
  mocks.gpuInfo = {
    gpuDevice: [
      { active: true, vendorId: 0x10de, deviceId: 0x2484, driverVersion: "31.0.15.5222" },
    ],
  };
  mocks.features = { gpu_compositing: "enabled", webgl: "unavailable_software" };
  mocks.metrics = [
    metric("Browser", 200),
    metric("GPU", 900),
    metric("Tab", 300),
    metric("Tab", 100),
    metric("Utility", 40, { name: "Network Service" }),
  ];

  startElectronStateSampling();
  await vi.waitFor(() =>
    expect(describeElectronState().lines).toContainEqual(expect.stringMatching(/^gpu: /)),
  );
  // The GPU process dies; only the sample remembers it.
  mocks.metrics = [metric("Browser", 200)];

  const state = describeElectronState(23_000);

  expect(state.title).toBe("electron");
  expect(state.lines).toEqual([
    expect.stringMatching(/^(commit|swap): 1 MB free of 32 MB$/),
    "processes now: Browser 200 MB (peak 400 MB, private 200 MB)",
    "processes 23s before: GPU 900 MB (peak 1800 MB, private 900 MB); Tab x2 400 MB (peak 800 MB, private 400 MB); Browser 200 MB (peak 400 MB, private 200 MB); Network Service 40 MB (peak 80 MB, private 40 MB)",
    "gpu: 0x10de:0x2484, driver 31.0.15.5222 (active)",
    "gpu features off: webgl unavailable_software",
  ]);
});
