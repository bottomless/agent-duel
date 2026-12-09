// @vitest-environment jsdom
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildTerminalsQueryKey, type ListTerminalsPayload } from "./state";
import { useWorkspaceTerminals } from "./use-workspace-terminals";

const TEN_MINUTES_MS = 10 * 60_000;
const queryKey = buildTerminalsQueryKey("server", "/repo", "workspace");

function createClient() {
  const listTerminals = vi.fn(
    async (): Promise<ListTerminalsPayload> => ({
      cwd: "/repo",
      terminals: [],
      requestId: "list",
    }),
  );
  return { client: { listTerminals } as unknown as DaemonClient, listTerminals };
}

function openWorkspace(queryClient: QueryClient, client: DaemonClient) {
  return renderHook(
    () =>
      useWorkspaceTerminals({
        client,
        isConnected: true,
        isRouteFocused: true,
        normalizedServerId: "server",
        normalizedWorkspaceId: "workspace",
        workspaceDirectory: "/repo",
        workspaceScripts: [],
        hasHydratedWorkspaces: true,
        isMissingWorkspaceDirectory: false,
        onTerminalCreated: vi.fn(),
        onScriptTerminalSelected: vi.fn(),
        onWorkspacePathUnavailable: vi.fn(),
        onTerminalCreateQueued: vi.fn(),
        onTerminalCreateFailed: vi.fn(),
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
}

describe("useWorkspaceTerminals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // The cached query keeps the queryFn of the last render, and through it whatever the workspace
  // screen held then, its arena snapshot included.
  it("drops a closed workspace's terminal list ten minutes after it closes", async () => {
    const queryClient = new QueryClient();
    const { client } = createClient();
    const workspace = openWorkspace(queryClient, client);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(queryClient.getQueryData(queryKey)).toEqual({
      cwd: "/repo",
      terminals: [],
      requestId: "list",
    });

    workspace.unmount();
    vi.advanceTimersByTime(TEN_MINUTES_MS);

    expect(queryClient.getQueryCache().find({ queryKey, exact: true })).toBeUndefined();
  });

  it("loads the terminal list again when a dropped workspace opens", async () => {
    const queryClient = new QueryClient();
    const { client, listTerminals } = createClient();
    openWorkspace(queryClient, client).unmount();
    await act(() => vi.advanceTimersByTimeAsync(TEN_MINUTES_MS));

    const reopened = openWorkspace(queryClient, client);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(listTerminals).toHaveBeenCalledTimes(2);
    expect(reopened.result.current.terminals).toEqual([]);
    expect(reopened.result.current.query.isSuccess).toBe(true);
  });
});
