import os from "node:os";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metrics: [] as unknown[],
  features: {} as Record<string, string>,
  gpuInfo: {} as unknown,
  on: vi.fn(),
}));
vi.mock("electron", () => ({
  app: {
    getAppMetrics: () => mocks.metrics,
    getGPUFeatureStatus: () => mocks.features,
    getGPUInfo: () => Promise.resolve(mocks.gpuInfo),
    on: mocks.on,
  },
}));
vi.mock("@getpaseo/server", () => ({
  formatBytes: (bytes: number) => `${bytes / 1024 ** 2} MiB`,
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

function gpuInfoUpdate(): () => void {
  const listener = mocks.on.mock.calls.find(([event]) => event === "gpu-info-update")?.[1];
  if (typeof listener !== "function") throw new Error("no gpu-info-update listener");
  return listener;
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
  // A GPU Chromium stopped compositing with: WebGL still runs on it, read back to the CPU.
  mocks.features = {
    gpu_compositing: "disabled_software",
    webgl: "enabled_readback",
    webgpu: "unavailable_off",
    // Off by default on a healthy machine.
    trees_in_viz: "disabled_off",
    raw_draw: "disabled_off_ok",
  };
  mocks.metrics = [
    metric("Browser", 200),
    metric("GPU", 900),
    metric("Tab", 300),
    metric("Tab", 100),
    metric("Utility", 40, { name: "Network Service" }),
  ];

  startElectronStateSampling();
  await vi.waitFor(() =>
    expect(describeElectronState().lines).toContainEqual(expect.stringMatching(/^gpu: 0x/)),
  );
  gpuInfoUpdate()();
  // The GPU process dies; only the sample remembers it.
  mocks.metrics = [metric("Browser", 200)];

  const state = describeElectronState(23_000);

  expect(state.title).toBe("electron");
  expect(state.lines).toEqual([
    expect.stringMatching(/^(commit|swap): 1 MiB free of 32 MiB$/),
    "processes now: Browser 200 MiB (peak 400 MiB, private 200 MiB)",
    "processes 23s before: GPU 900 MiB (peak 1800 MiB, private 900 MiB); Tab x2 400 MiB (peak 800 MiB, private 400 MiB); Browser 200 MiB (peak 400 MiB, private 200 MiB); Network Service 40 MiB (peak 80 MiB, private 40 MiB)",
    "gpu: 0x10de:0x2484, driver 31.0.15.5222 (active)",
    "gpu features degraded: gpu_compositing disabled_software, webgl enabled_readback, webgpu unavailable_off",
  ]);
});

test("a report written before the GPU reports does not read Chromium's software defaults", async () => {
  vi.resetModules();
  const fresh = await import("./crash-report-electron.js");
  // Basic GPU info arrives at once; the feature status still reads as Chromium's defaults.
  mocks.gpuInfo = { gpuDevice: [{ active: true, vendorId: 0x10de, deviceId: 0x2484 }] };
  mocks.features = { gpu_compositing: "disabled_software", rasterization: "disabled_software" };
  mocks.metrics = [metric("Browser", 200)];
  mocks.on.mockClear();

  fresh.startElectronStateSampling();
  await vi.waitFor(() =>
    expect(fresh.describeElectronState().lines).toContain("gpu: 0x10de:0x2484 (active)"),
  );

  const early = fresh.describeElectronState().lines;
  expect(early).toContain("gpu features: not reported yet");
  expect(early).not.toContainEqual(expect.stringMatching(/^gpu features (off|degraded)/));

  // A GPU that falls back to software after it reports is described as it is.
  gpuInfoUpdate()();
  expect(fresh.describeElectronState().lines).toContain(
    "gpu features degraded: gpu_compositing disabled_software, rasterization disabled_software",
  );
});

test("an Apple silicon GPU is named by its chip", async () => {
  vi.resetModules();
  const fresh = await import("./crash-report-electron.js");
  // What Electron reports on a healthy M4 Mac.
  mocks.gpuInfo = { gpuDevice: [{ active: true, vendorId: 0x106b, deviceId: 0 }] };
  mocks.features = {
    gpu_compositing: "enabled",
    direct_rendering_display_compositor: "disabled_off_ok",
    raw_draw: "disabled_off_ok",
    trees_in_viz: "disabled_off",
    webnn: "disabled_off",
  };
  mocks.metrics = [metric("Browser", 200)];
  mocks.on.mockClear();

  fresh.startElectronStateSampling();

  await vi.waitFor(() =>
    expect(fresh.describeElectronState().lines).toContain(
      `gpu: 0x106b:0x0000 ${os.cpus()[0].model} (active)`,
    ),
  );
  // The GPU reported before the listener was added; its compositing says so.
  expect(fresh.describeElectronState().lines).toContain("gpu features: hardware accelerated");
});
