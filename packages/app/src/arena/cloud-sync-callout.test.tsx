/** @vitest-environment jsdom */
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaProjectCloudSync } from "@getpaseo/protocol/arena/rpc-schemas";

const { theme } = vi.hoisted(() => ({
  theme: {
    spacing: { 0: 0, 1: 4, 2: 8, 3: 12, 4: 16 },
    iconSize: { sm: 14, md: 18 },
    borderWidth: { 1: 1 },
    borderRadius: { sm: 4, md: 6, lg: 8, xl: 12, "2xl": 16, full: 999 },
    fontSize: { xs: 11, sm: 13, base: 15 },
    fontWeight: { normal: "400", medium: "500", semibold: "600" },
    opacity: { 50: 0.5 },
    shadow: { md: {} },
    colors: {
      surfaceSidebar: "#111",
      surface0: "#000",
      surface1: "#111",
      surface2: "#222",
      surface3: "#333",
      foreground: "#fff",
      foregroundMuted: "#aaa",
      border: "#555",
      borderAccent: "#666",
      accent: "#0a84ff",
      accentForeground: "#fff",
      destructive: "#ff4444",
      primary: "#0a84ff",
      palette: { white: "#fff" },
    },
  },
}));

// The dismissals outlive a test's render, as they outlive an app restart.
const storage = vi.hoisted(() => new Map<string, string>());
const runtime = vi.hoisted(() => ({
  connected: true,
  getArenaProjectCloudSync: (async () => null) as (
    cwd: string,
  ) => Promise<ArenaProjectCloudSync | null>,
  asked: [] as string[],
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value);
    },
  },
}));
vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) =>
      typeof factory === "function" ? (factory as (t: typeof theme) => unknown)(theme) : factory,
  },
  useUnistyles: () => ({ theme }),
  withUnistyles: <T,>(component: T) => component,
}));
vi.mock("lucide-react-native", () => ({
  X: (props: Record<string, unknown>) => React.createElement("span", props),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => ({
    getArenaProjectCloudSync: (cwd: string) => {
      runtime.asked.push(cwd);
      return runtime.getArenaProjectCloudSync(cwd);
    },
  }),
  useHostRuntimeIsConnected: () => runtime.connected,
}));

vi.stubGlobal("React", React);

import { i18n } from "@/i18n/i18next";
import { SidebarCalloutProvider, SidebarCalloutViewport } from "@/contexts/sidebar-callout-context";
import { ProjectCloudSyncCallout } from "./cloud-sync-callout";

const SYNCED_ROOT = "C:\\Users\\me\\OneDrive\\Desktop\\app";
const LOCAL_ROOT = "C:\\Users\\me\\dev\\app";
const ONEDRIVE: ArenaProjectCloudSync = {
  provider: "OneDrive - Personal",
  suggestedFolder: "C:\\Users\\me\\dev",
};

function renderCallout(projectRoot: string, queryClient = newQueryClient()) {
  render(
    <QueryClientProvider client={queryClient}>
      <SidebarCalloutProvider>
        <ProjectCloudSyncCallout serverId="srv_test" projectRoot={projectRoot} />
        <SidebarCalloutViewport />
      </SidebarCalloutProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

/** Waits until the check has answered and the sidebar has had its chance to show the card. */
async function settled(queryClient: QueryClient, projectRoot: string) {
  await waitFor(() =>
    expect(queryClient.getQueryState(cloudSyncKey(projectRoot))?.status).toBe("success"),
  );
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function cloudSyncKey(projectRoot: string) {
  return ["arena", "project", "cloud-sync", "srv_test", projectRoot];
}

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe("ProjectCloudSyncCallout", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    storage.clear();
    runtime.connected = true;
    runtime.asked = [];
    runtime.getArenaProjectCloudSync = async (cwd) => (cwd === SYNCED_ROOT ? ONEDRIVE : null);
  });

  afterEach(() => {
    cleanup();
  });

  it("asks the user to move a project out of OneDrive", async () => {
    renderCallout(SYNCED_ROOT);

    const callout = await screen.findByTestId("cloud-sync-callout");
    expect(callout.textContent).toContain("This project is in OneDrive");
    expect(callout.textContent).toContain(
      "Battles write thousands of files that OneDrive syncs, which can make them fail or run " +
        "slowly. Quit Agent Duel, move the project to a folder OneDrive doesn't sync, such as " +
        "C:\\Users\\me\\dev, then open it from there.",
    );
    expect(screen.getByTestId("cloud-sync-callout-continue").textContent).toBe("Continue anyway");
    expect(screen.queryByTestId("cloud-sync-callout-dismiss")).toBeNull();
    expect(runtime.asked).toEqual([SYNCED_ROOT]);
  });

  it("names no provider when the sync client gives none", async () => {
    runtime.getArenaProjectCloudSync = async () => ({ ...ONEDRIVE, provider: null });

    renderCallout(SYNCED_ROOT);

    const callout = await screen.findByTestId("cloud-sync-callout");
    expect(callout.textContent).toContain("This project is in a cloud-synced folder");
    expect(callout.textContent).toContain("such as C:\\Users\\me\\dev");
  });

  it("shows nothing for a project outside a synced folder", async () => {
    await settled(renderCallout(LOCAL_ROOT), LOCAL_ROOT);

    expect(runtime.asked).toEqual([LOCAL_ROOT]);
    expect(screen.queryByTestId("cloud-sync-callout")).toBeNull();
  });

  it("does not ask a disconnected host", async () => {
    runtime.connected = false;

    renderCallout(SYNCED_ROOT);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(runtime.asked).toEqual([]);
    expect(screen.queryByTestId("cloud-sync-callout")).toBeNull();
  });

  it("stays hidden for that project after Continue anyway, across a restart", async () => {
    renderCallout(SYNCED_ROOT);
    fireEvent.click(await screen.findByTestId("cloud-sync-callout-continue"));
    await waitFor(() => expect(screen.queryByTestId("cloud-sync-callout")).toBeNull());
    cleanup();

    // A restart: a new cache and a fresh provider that reads the dismissals back.
    await settled(renderCallout(SYNCED_ROOT), SYNCED_ROOT);
    expect(runtime.asked).toEqual([SYNCED_ROOT, SYNCED_ROOT]);
    expect(screen.queryByTestId("cloud-sync-callout")).toBeNull();
    cleanup();

    // Another synced project still gets its own warning.
    const otherRoot = "C:\\Users\\me\\OneDrive\\Documents\\other";
    runtime.getArenaProjectCloudSync = async () => ONEDRIVE;
    renderCallout(otherRoot);
    expect(await screen.findByTestId("cloud-sync-callout")).not.toBeNull();
  });

  it("asks again the next time the project is on screen after a failed check", async () => {
    const queryClient = newQueryClient();
    const failed = deferred<ArenaProjectCloudSync | null>();
    runtime.getArenaProjectCloudSync = () => failed.promise;
    renderCallout(SYNCED_ROOT, queryClient);
    failed.reject(new Error("Arena credentials are unavailable"));
    await waitFor(() =>
      expect(queryClient.getQueryState(cloudSyncKey(SYNCED_ROOT))?.status).toBe("error"),
    );
    expect(screen.queryByTestId("cloud-sync-callout")).toBeNull();
    cleanup();

    // The user signed in and comes back to the project in the same app session.
    runtime.getArenaProjectCloudSync = async () => ONEDRIVE;
    renderCallout(SYNCED_ROOT, queryClient);

    expect(await screen.findByTestId("cloud-sync-callout")).not.toBeNull();
    expect(runtime.asked).toEqual([SYNCED_ROOT, SYNCED_ROOT]);
  });

  it("does not ask again once it has an answer", async () => {
    const queryClient = newQueryClient();
    await settled(renderCallout(LOCAL_ROOT, queryClient), LOCAL_ROOT);
    cleanup();

    await settled(renderCallout(LOCAL_ROOT, queryClient), LOCAL_ROOT);

    expect(runtime.asked).toEqual([LOCAL_ROOT]);
  });
});
