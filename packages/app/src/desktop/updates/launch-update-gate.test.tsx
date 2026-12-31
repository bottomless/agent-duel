/**
 * @vitest-environment jsdom
 */
import React, { type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopLaunchUpdateBridge } from "@/desktop/host";

vi.stubGlobal("React", React);

const mocks = vi.hoisted(() => ({
  launchUpdate: undefined as DesktopLaunchUpdateBridge | undefined,
}));

vi.mock("@/desktop/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/desktop/host")>()),
  getDesktopHost: () => ({ launchUpdate: mocks.launchUpdate }),
}));
vi.mock("@/appearance/provider", () => ({
  AppearanceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/accounts/gate-window-chrome", () => ({
  GateWindowChrome: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/ui/loading-spinner", () => ({ LoadingSpinner: () => null }));

import { LaunchUpdateGate } from "./launch-update-gate";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderGate() {
  const onWorkspaceMount = vi.fn();
  function Workspace() {
    React.useEffect(onWorkspaceMount, []);
    return <div>workspace</div>;
  }
  return {
    ...render(
      <LaunchUpdateGate>
        <Workspace />
      </LaunchUpdateGate>,
    ),
    onWorkspaceMount,
  };
}

describe("LaunchUpdateGate", () => {
  let version: ReturnType<typeof deferred<string | null>>;
  let finished: ReturnType<typeof deferred<void>>;

  beforeEach(() => {
    version = deferred();
    finished = deferred();
    mocks.launchUpdate = { version: () => version.promise, finished: () => finished.promise };
  });
  afterEach(cleanup);

  it("mounts the workspace at once outside the desktop app", () => {
    mocks.launchUpdate = undefined;
    expect(renderGate().queryByText("workspace")).not.toBeNull();
  });

  it("does not mount the workspace while the release check runs", async () => {
    const gate = renderGate();
    expect(gate.queryByTestId("launch-update-check")).not.toBeNull();
    await act(async () => {
      version.resolve(null);
      finished.resolve();
    });
    expect(gate.queryByText("workspace")).not.toBeNull();
  });

  it("names the version while it updates, without mounting the workspace", async () => {
    const gate = renderGate();
    await act(async () => version.resolve("1.2.4"));
    expect(gate.queryByText("Updating to v1.2.4")).not.toBeNull();
    expect(gate.onWorkspaceMount).not.toHaveBeenCalled();
    await act(async () => finished.resolve());
    expect(gate.queryByText("workspace")).not.toBeNull();
  });

  it("opens the workspace when the desktop cannot answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gate = renderGate();
    await act(async () => {
      version.reject(new Error("no handler"));
      finished.reject(new Error("no handler"));
    });
    expect(gate.queryByText("workspace")).not.toBeNull();
    warn.mockRestore();
  });
});
