import os from "node:os";
import { app } from "electron";
import { z } from "zod";
import { formatBytes, formatDuration, type CrashReportSection } from "@getpaseo/server";

// What Electron knows that the daemon cannot: Windows' commit charge, the memory of each Chromium
// process, and the GPU. A dead process's memory is gone by the time its exit is reported, so the
// last sample before the crash rides along with the current one.
const SAMPLE_INTERVAL_MS = 30_000;
// Apple silicon's GPU reports device 0 and no name: it is part of the chip the CPU names.
const APPLE_VENDOR_ID = 0x106b;

const gpuInfoSchema = z.object({
  gpuDevice: z
    .array(
      z.object({
        active: z.boolean().optional(),
        vendorId: z.number().optional(),
        deviceId: z.number().optional(),
        deviceString: z.string().optional(),
        driverVersion: z.string().optional(),
      }),
    )
    .optional(),
});
type GpuDevice = NonNullable<z.infer<typeof gpuInfoSchema>["gpuDevice"]>[number];

let gpuLines: string[] = [];
// Until the GPU process reports, Chromium's feature status reads as software rendering, so a
// report written that early would blame a GPU that is fine. Basic GPU info does not wait for that
// report: on an M4 it arrived 1 ms after ready, and the GPU process reported 29 ms later.
let gpuReported = false;
let lastSample: { readonly at: number; readonly processes: string } | null = null;

function attempt(read: () => string | null): string[] {
  try {
    const value = read();
    return value ? [value] : [];
  } catch {
    return [];
  }
}

function kilobytes(value: number): string {
  return formatBytes(value * 1024);
}

function hex(value: number | undefined): string {
  return `0x${(value ?? 0).toString(16).padStart(4, "0")}`;
}

/** Each kind of Chromium process with its memory, largest first. */
function describeProcesses(): string {
  const groups = new Map<
    string,
    { count: number; workingSet: number; peak: number; private: number | null }
  >();
  for (const metric of app.getAppMetrics()) {
    const label =
      metric.type === "Utility" ? (metric.name ?? metric.serviceName ?? "Utility") : metric.type;
    const group = groups.get(label) ?? { count: 0, workingSet: 0, peak: 0, private: null };
    group.count += 1;
    group.workingSet += metric.memory.workingSetSize;
    group.peak += metric.memory.peakWorkingSetSize;
    if (metric.memory.privateBytes !== undefined) {
      group.private = (group.private ?? 0) + metric.memory.privateBytes;
    }
    groups.set(label, group);
  }
  return [...groups.entries()]
    .sort(([, left], [, right]) => right.workingSet - left.workingSet)
    .map(([label, group]) => {
      const name = group.count > 1 ? `${label} x${group.count}` : label;
      const detail = [`peak ${kilobytes(group.peak)}`];
      if (group.private !== null) detail.push(`private ${kilobytes(group.private)}`);
      return `${name} ${kilobytes(group.workingSet)} (${detail.join(", ")})`;
    })
    .join("; ");
}

function describeCommit(): string | null {
  const memory = process.getSystemMemoryInfo();
  if (memory.swapTotal === undefined || memory.swapFree === undefined) return null;
  // Windows reports its commit limit, memory plus page file, as swap.
  const label = process.platform === "win32" ? "commit" : "swap";
  return `${label}: ${kilobytes(memory.swapFree)} free of ${kilobytes(memory.swapTotal)}`;
}

// A GPU in trouble shows as features drawn in software, unavailable, or accelerated at reduced
// performance (`enabled_readback`). Chromium keeps others off on a healthy machine (`disabled_off`,
// `disabled_off_ok`), so those are left out.
function isGpuDegraded(status: string): boolean {
  return (
    status.includes("software") || status.startsWith("unavailable") || status.endsWith("readback")
  );
}

function describeGpuFeatures(): string {
  const degraded = Object.entries(app.getGPUFeatureStatus())
    .filter(([, status]) => typeof status === "string" && isGpuDegraded(status))
    .map(([feature, status]) => `${feature} ${status}`);
  return degraded.length > 0
    ? `gpu features degraded: ${degraded.join(", ")}`
    : "gpu features: hardware accelerated";
}

function gpuHasReported(): boolean {
  // The report can come before the listener; GPU compositing reads enabled only after it.
  return gpuReported || app.getGPUFeatureStatus().gpu_compositing.startsWith("enabled");
}

function gpuName(device: GpuDevice): string | undefined {
  if (device.deviceString) return device.deviceString;
  if (device.vendorId === APPLE_VENDOR_ID) return os.cpus()[0]?.model;
  return undefined;
}

function describeGpuDevices(info: unknown): string[] {
  const devices = gpuInfoSchema.parse(info).gpuDevice ?? [];
  return devices.map((device) => {
    const deviceName = gpuName(device);
    const name = deviceName ? ` ${deviceName}` : "";
    const driver = device.driverVersion ? `, driver ${device.driverVersion}` : "";
    const active = device.active ? " (active)" : "";
    return `gpu: ${hex(device.vendorId)}:${hex(device.deviceId)}${name}${driver}${active}`;
  });
}

/** Starts the samples a later crash report reads. Call after the app is ready. */
export function startElectronStateSampling(): void {
  try {
    void app
      .getGPUInfo("basic")
      .then((info) => {
        gpuLines = describeGpuDevices(info);
        return undefined;
      })
      .catch(() => undefined);
    app.on("gpu-info-update", () => {
      gpuReported = true;
    });
  } catch {
    // A report without the GPU still has everything else.
  }
  const sample = () => {
    try {
      lastSample = { at: Date.now(), processes: describeProcesses() };
    } catch {
      // The previous sample stays.
    }
  };
  sample();
  setInterval(sample, SAMPLE_INTERVAL_MS).unref();
}

/** Electron's view of the machine for a crash report, read synchronously. */
export function describeElectronState(now = Date.now()): CrashReportSection {
  return {
    title: "electron",
    lines: [
      ...attempt(describeCommit),
      ...attempt(() => `processes now: ${describeProcesses()}`),
      ...attempt(() =>
        // A sample taken this moment repeats the line above.
        lastSample && now - lastSample.at >= 1000
          ? `processes ${formatDuration((now - lastSample.at) / 1000)} before: ${lastSample.processes}`
          : null,
      ),
      ...gpuLines,
      ...attempt(() =>
        gpuHasReported() ? describeGpuFeatures() : "gpu features: not reported yet",
      ),
    ],
  };
}
