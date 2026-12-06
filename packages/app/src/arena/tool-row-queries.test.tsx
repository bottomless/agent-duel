/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";

vi.stubGlobal("React", React);

// Each call of the hook is a subscription whose selector runs on every session store update.
const store = vi.hoisted(() => ({ subscriptions: 0 }));
const arenaRunPart = vi.hoisted(() => vi.fn());

vi.mock("@/stores/session-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/session-store")>();
  const subscribe = actual.useSessionStore as unknown as (...args: unknown[]) => unknown;
  return {
    ...actual,
    useSessionStore: Object.assign((...args: unknown[]) => {
      store.subscriptions += 1;
      return subscribe(...args);
    }, actual.useSessionStore),
  };
});
vi.mock("@/components/message", async () => {
  const { useCallback } = await import("react");
  // A call's row, with its result and the controls that open and close it.
  function ToolCall({
    result,
    onInlineDetailsExpandedChange,
  }: {
    result?: unknown;
    onInlineDetailsExpandedChange?: (expanded: boolean) => void;
  }) {
    const open = useCallback(
      () => onInlineDetailsExpandedChange?.(true),
      [onInlineDetailsExpandedChange],
    );
    const close = useCallback(
      () => onInlineDetailsExpandedChange?.(false),
      [onInlineDetailsExpandedChange],
    );
    return (
      <div data-testid="tool-call" data-result={String(result)}>
        <button type="button" onClick={open}>
          open
        </button>
        <button type="button" onClick={close}>
          close
        </button>
      </div>
    );
  }
  return {
    AssistantMarkdown: () => null,
    EXPANDABLE_BADGE_DETAIL_INSET: 13,
    ExpandableBadge: ({ testID, label }: { testID: string; label: string }) => (
      <div data-testid={testID}>{label}</div>
    ),
    ToolCall,
    UserMessage: () => null,
  };
});
vi.mock("@/components/question-form-card", () => ({ QuestionFormCard: () => null }));
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("./permission", () => ({
  ArenaPermissionCard: () => null,
  arenaPendingPermissions: () => [],
}));
vi.mock("./task-progress-card", () => ({ ArenaTaskProgressCard: () => null }));
vi.mock("./prompt-attachment-pills", () => ({ arenaMessageAttachmentPills: () => [] }));
vi.mock("./run-turns", () => ({
  ArenaMessageAnchor: ({ children }: { children: React.ReactNode }) => children,
  useArenaPauseFollow: () => null,
}));

import { ArenaPartSourceContext } from "./full-tool-part";
import { ArenaRunThread } from "./run-thread";

const STEPS = 1_000;
const PREVIEW = "start … 36000 more characters … end";
const WHOLE = "x".repeat(40_000);

/** A finished call whose long output the snapshot shortened. */
function bash(step: number) {
  return {
    id: `bash-${step}`,
    callID: `bash-${step}`,
    sessionID: "session-b",
    messageID: `m-${step}`,
    type: "tool",
    tool: "bash",
    state: {
      status: "completed",
      input: { command: `npm test -- ${step}` },
      output: PREVIEW,
      previewed: ["output"],
    },
  };
}

/** A running side whose every step is a short update and one call. */
function longRun(): ArenaRun {
  const messages: unknown[] = [{ id: "prompt", role: "user", sessionID: "session-b" }];
  const parts: Record<string, unknown[]> = {
    prompt: [{ id: "prompt-text", type: "text", text: "Fix the build" }],
  };
  for (let step = 0; step < STEPS; step += 1) {
    messages.push({ id: `m-${step}`, role: "assistant", sessionID: "session-b" });
    parts[`m-${step}`] = [{ id: `t-${step}`, type: "text", text: `Step ${step}` }, bash(step)];
  }
  return {
    id: "run-b",
    side: "b",
    sessionID: "session-b",
    descendantSessionIDs: [],
    worktree: "/tmp/b",
    worktreeName: "b",
    worktreeActive: true,
    runState: "pending",
    durationMs: 10,
    selectable: false,
    applicable: false,
    canRetry: false,
    startedAt: "2026-12-06T12:00:00.000Z",
    promptMessageID: "prompt",
    messages,
    parts,
  } as ArenaRun;
}

const RUN = longRun();
const SOURCE = {
  serverId: "server",
  agentId: "agent",
  client: { arenaRunPart } as unknown as DaemonClient,
};

function renderPane(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ArenaPartSourceContext.Provider value={SOURCE}>
        <ArenaRunThread run={RUN} />
      </ArenaPartSourceContext.Provider>
    </QueryClientProvider>,
  );
}

function partQueries(queryClient: QueryClient): number {
  return queryClient.getQueryCache().findAll({ queryKey: ["arena", "run-part"] }).length;
}

/** Rows that hold a part query; a kept entry with no row holding it counts for none. */
function partObservers(queryClient: QueryClient): number {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: ["arena", "run-part"] })
    .reduce((total, query) => total + query.getObserversCount(), 0);
}

function row(view: ReturnType<typeof render>, step: number): HTMLElement {
  const found = view.getAllByTestId("tool-call")[step];
  if (!found) throw new Error(`The pane drew no call for step ${step}`);
  return found;
}

beforeEach(() => {
  store.subscriptions = 0;
  arenaRunPart.mockReset().mockImplementation(async (_agent, _run, partId: string) => ({
    ...bash(Number(partId.replace("bash-", ""))),
    state: { status: "completed", output: WHOLE },
  }));
});
afterEach(cleanup);

describe("a long pane's tool rows", () => {
  it("hold no query and no store subscription until a call is opened", async () => {
    const queryClient = new QueryClient();
    const view = renderPane(queryClient);
    expect(view.getAllByTestId("tool-call")).toHaveLength(STEPS);

    expect(partQueries(queryClient)).toBe(0);
    expect(store.subscriptions).toBe(0);

    fireEvent.click(within(row(view, 7)).getByText("open"));
    await waitFor(() => expect(row(view, 7).dataset.result).toBe(WHOLE));
    expect(partQueries(queryClient)).toBe(1);
    expect(arenaRunPart).toHaveBeenCalledTimes(1);
    expect(arenaRunPart).toHaveBeenCalledWith("agent", "run-b", "bash-7", {
      sessionId: "session-b",
      messageId: "m-7",
    });
  });

  it("keeps showing what an opened call loaded once it is closed", async () => {
    const queryClient = new QueryClient();
    const view = renderPane(queryClient);
    fireEvent.click(within(row(view, 3)).getByText("open"));
    await waitFor(() => expect(row(view, 3).dataset.result).toBe(WHOLE));

    fireEvent.click(within(row(view, 3)).getByText("close"));
    expect(row(view, 3).dataset.result).toBe(WHOLE);
    expect(partObservers(queryClient)).toBe(1);

    fireEvent.click(within(row(view, 3)).getByText("open"));

    expect(row(view, 3).dataset.result).toBe(WHOLE);
    expect(row(view, 4).dataset.result).toBe(PREVIEW);
    expect(arenaRunPart).toHaveBeenCalledTimes(1);
  });
});
