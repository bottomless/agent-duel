/**
 * @vitest-environment jsdom
 */
import React, { act, memo, useMemo } from "react";
import { cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { applyArenaChanges } from "@getpaseo/protocol/arena/stream";

vi.stubGlobal("React", React);

const noop = () => {};

const battleViews = vi.hoisted(() => [] as ArenaSnapshot[]);
// The stream the loopback check reads its refusal and answer time from, driven by the test.
const subscription = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const fake = {
    error: null as Error | null,
    answeredAt: 0,
    listen: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getError: () => fake.error,
    getAnsweredAt: () => fake.answeredAt,
    retain: () => () => {},
    refresh: () => Promise.resolve({ isError: false }),
    fail: (error: Error | null) => {
      fake.error = error;
      for (const listener of listeners) listener();
    },
    /** The daemon answers a subscribe with a snapshot. */
    answer: () => {
      fake.answeredAt = Date.now();
      for (const listener of listeners) listener();
    },
  };
  return fake;
});

// The workspace's chat is the one agent these readers ask about.
vi.mock("./chat-agent", () => ({ resolveWorkspaceChatAgentId: () => "agent" }));
vi.mock("./stream-subscription", () => ({ arenaSubscription: () => subscription }));
// The panes are drawn by the battle view; here it records the snapshot it was given.
vi.mock("./battle-view", () => ({
  ArenaBattleView: ({ snapshot }: { snapshot: ArenaSnapshot }) => {
    battleViews.push(snapshot);
    return null;
  },
}));

import { RetainedPanelActivity } from "@/components/retained-panel";
import { RetainedChatContent } from "@/panels/retained-chat-content.web";
import { useSessionStore } from "@/stores/session-store";
import { ArenaLiveBattle } from "./live-battle";
import { ArenaLoopbackRequiredError } from "./loopback-required";
import { arenaSessionQueryKey, useArenaSessionControl } from "./use-arena-session";
import { useArenaExplorerTarget } from "./use-explorer-target";
import { useArenaLoopbackHidesHistoryError } from "./use-loopback-history";

const SERVER = "server";
const AGENT = "agent";
const STARTED_AT = "2026-12-06T12:00:00.000Z";
const renders = { explorer: 0, loopback: 0, control: 0, host: 0 };
const views: (ArenaSnapshot | undefined)[] = [];
const loopback = { hidden: false, retries: 0 };
const retryHistory = () => {
  loopback.retries += 1;
};

function run(side: "a" | "b"): ArenaRun {
  return {
    id: `run-${side}`,
    side,
    sessionID: `session-${side}`,
    descendantSessionIDs: [],
    worktree: `/tmp/${side}`,
    worktreeName: side,
    worktreeActive: true,
    runState: "pending",
    durationMs: null,
    selectable: false,
    applicable: false,
    canRetry: false,
    startedAt: STARTED_AT,
    promptMessageID: `${side}-prompt`,
    messages: [
      { id: `${side}-prompt`, role: "user", sessionID: `session-${side}` },
      { id: `${side}-answer`, role: "assistant", sessionID: `session-${side}` },
    ],
    parts: {
      [`${side}-prompt`]: [{ id: `${side}-prompt-text`, type: "text", text: "Fix the build" }],
      [`${side}-answer`]: [{ id: `${side}-text`, type: "text", text: "Working" }],
    },
  };
}

function battle(): ArenaSnapshot {
  return {
    chat: {
      id: "chat",
      status: "battle_active",
      canonicalSessionID: "canonical",
      canonicalSHA: "sha",
      trunk: { worktreeName: "trunk" },
    },
    environment: {},
    turn: {
      id: "turn",
      index: 0,
      state: "running",
      prompt: "Fix the build",
      createdAt: STARTED_AT,
    },
    history: [],
    runs: [run("a"), run("b")],
    events: [],
  } as unknown as ArenaSnapshot;
}

function answerText(snapshot: ArenaSnapshot | undefined): string | undefined {
  const part = snapshot?.runs[1]?.parts?.["b-answer"]?.[0] as { text: string } | undefined;
  return part?.text;
}

/** A packet of the running side, as the stream applies it: more words, or a new call. */
function packet(snapshot: ArenaSnapshot, index: number): ArenaSnapshot {
  if (index % 2 === 0) {
    return applyArenaChanges(snapshot, [
      {
        kind: "text",
        runId: "run-b",
        messageId: "b-answer",
        partId: "b-text",
        offset: answerText(snapshot)?.length ?? 0,
        text: ` step ${index}`,
      },
    ]);
  }
  return applyArenaChanges(snapshot, [
    {
      kind: "part",
      runId: "run-b",
      part: {
        id: `b-call-${index}`,
        messageID: "b-answer",
        sessionID: "session-b",
        type: "tool",
        tool: "bash",
        state: { status: "completed", input: { command: "npm test" }, output: "ok" },
      },
    },
  ]);
}

/** Side B finishes: a state change, which carries no transcript. */
function finishB(snapshot: ArenaSnapshot): ArenaSnapshot {
  const runs = snapshot.runs.map(({ messages: _messages, parts: _parts, ...control }) =>
    control.side === "b" ? { ...control, runState: "complete" as const } : control,
  );
  return applyArenaChanges(snapshot, [
    { kind: "state", snapshot: { ...snapshot, runs } as ArenaSnapshot },
  ]);
}

function ExplorerProbe() {
  renders.explorer += 1;
  useArenaExplorerTarget({ serverId: SERVER, workspaceId: "workspace" });
  return null;
}

function LoopbackProbe() {
  renders.loopback += 1;
  loopback.hidden = useArenaLoopbackHidesHistoryError({
    serverId: SERVER,
    agentId: AGENT,
    historyFailed: true,
    retryHistory,
  });
  return null;
}

function ControlProbe() {
  renders.control += 1;
  views.push(useArenaSessionControl(SERVER, AGENT).data);
  return null;
}

/** The chat's shape: it reads the control view and hands its stream one battle element. */
const StreamProbe = memo(function StreamProbe({ live }: { live: React.ReactNode }) {
  return <div>{live}</div>;
});

function ChatHost() {
  renders.host += 1;
  const loaded = useArenaSessionControl(SERVER, AGENT).data !== undefined;
  const live = useMemo(
    () =>
      loaded ? (
        <ArenaLiveBattle
          serverId={SERVER}
          workspaceId="ws"
          agentId={AGENT}
          ruled
          onEditQueuedSteer={noop}
        />
      ) : null,
    [loaded],
  );
  return <StreamProbe live={live} />;
}

function mount(children: React.ReactNode, initial = battle()) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(arenaSessionQueryKey(SERVER, AGENT), initial);
  const view = render(<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>);
  // Query notifies its observers on a timer, so each write waits for it, as the app does.
  const write = async (next: (snapshot: ArenaSnapshot) => ArenaSnapshot) => {
    await act(async () => {
      queryClient.setQueryData<ArenaSnapshot>(arenaSessionQueryKey(SERVER, AGENT), (current) =>
        current ? next(current) : current,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const stream = async (count: number) => {
    for (let index = 0; index < count; index += 1) {
      await write((snapshot) => packet(snapshot, index));
    }
  };
  const rerender = (next: React.ReactNode) =>
    view.rerender(<QueryClientProvider client={queryClient}>{next}</QueryClientProvider>);
  return { queryClient, stream, write, rerender };
}

beforeEach(() => {
  renders.explorer = 0;
  renders.loopback = 0;
  renders.control = 0;
  renders.host = 0;
  views.length = 0;
  battleViews.length = 0;
  loopback.hidden = false;
  loopback.retries = 0;
  subscription.error = null;
  subscription.answeredAt = 0;
});

afterEach(() => {
  cleanup();
  useSessionStore.setState({ sessions: {} } as never);
});

// A running contestant sends a packet about every 100 ms. Readers of the chat's state that draw
// no transcript have nothing new to draw for one.
describe("readers of the chat's state while a contestant streams", () => {
  it("leaves the explorer's worktree targets alone", async () => {
    const { stream } = mount(<ExplorerProbe />);
    const before = renders.explorer;
    await stream(10);
    expect(renders.explorer - before).toBe(0);
  });

  it("leaves the history banner's loopback check alone", async () => {
    const { stream } = mount(<LoopbackProbe />);
    const before = renders.loopback;
    await stream(10);
    expect(renders.loopback - before).toBe(0);
  });

  it("renders a control reader again when the battle's state changes", async () => {
    const { stream, write } = mount(<ControlProbe />);
    const before = renders.control;
    await stream(10);
    expect(renders.control - before).toBe(0);
    await write(finishB);
    expect(renders.control - before).toBe(1);
    expect(views.at(-1)?.runs[1]?.runState).toBe("complete");
  });
});

describe("the control view", () => {
  it("leaves the transcripts out", () => {
    mount(<ControlProbe />);
    const view = views.at(-1);
    expect(view?.runs.map((entry) => [entry.id, entry.messages, entry.parts])).toEqual([
      ["run-a", undefined, undefined],
      ["run-b", undefined, undefined],
    ]);
    expect(view?.chat.status).toBe("battle_active");
  });

  it("does not count a run's first message and part as a change", async () => {
    const snapshot = battle();
    const { messages: _messages, parts: _parts, ...fresh } = snapshot.runs[1] as ArenaRun;
    const { write } = mount(<ControlProbe />, { ...snapshot, runs: [snapshot.runs[0], fresh] });
    const before = renders.control;
    await write((current) =>
      applyArenaChanges(current, [
        {
          kind: "message",
          runId: "run-b",
          message: { id: "b-answer", role: "assistant", sessionID: "session-b" },
        },
        {
          kind: "part",
          runId: "run-b",
          part: {
            id: "b-text",
            messageID: "b-answer",
            sessionID: "session-b",
            type: "text",
            text: "Working",
          },
        },
      ]),
    );
    expect(renders.control - before).toBe(0);
  });

  it("keeps the view of a run the state change did not touch", async () => {
    const { write } = mount(<ControlProbe />);
    const first = views.at(-1);
    await write(finishB);
    const next = views.at(-1);
    expect(next).not.toBe(first);
    expect(next?.runs[0]).toBe(first?.runs[0]);
    expect(next?.runs[1]).not.toBe(first?.runs[1]);
  });
});

describe("the live battle in the chat", () => {
  it("draws each packet without drawing the chat around it", async () => {
    const { stream } = mount(<ChatHost />);
    const hostBefore = renders.host;
    const battleBefore = battleViews.length;
    await stream(10);
    expect(renders.host - hostBefore).toBe(0);
    expect(battleViews.length - battleBefore).toBe(10);
    expect(answerText(battleViews.at(-1))).toBe("Working step 0 step 2 step 4 step 6 step 8");
  });

  it("draws nothing for packets while its chat is hidden", async () => {
    const chat = (active: boolean) => (
      <RetainedPanelActivity active={active}>
        <RetainedChatContent>
          <ChatHost />
        </RetainedChatContent>
      </RetainedPanelActivity>
    );
    const { stream, rerender } = mount(chat(true));
    rerender(chat(false));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const battleBefore = battleViews.length;
    await stream(10);
    expect(battleViews.length - battleBefore).toBe(0);
    rerender(chat(true));
    expect(answerText(battleViews.at(-1))).toBe("Working step 0 step 2 step 4 step 6 step 8");
  });
});

describe("the history banner after a loopback refusal", () => {
  it("waits for the stream's next snapshot, then fetches history once", async () => {
    useSessionStore.setState({
      sessions: { [SERVER]: { client: {}, serverInfo: { features: { arena: true } } } },
    } as never);
    const { stream } = mount(<LoopbackProbe />);
    await act(async () => {
      subscription.fail(new ArenaLoopbackRequiredError("Arena needs the loopback listener"));
    });
    expect(loopback.hidden).toBe(true);
    // Retry clears the refusal before the stream reconnects.
    await act(async () => {
      subscription.fail(null);
    });
    expect(loopback.hidden).toBe(true);
    expect(loopback.retries).toBe(0);
    await act(async () => {
      subscription.answer();
    });
    expect(loopback.hidden).toBe(false);
    expect(loopback.retries).toBe(1);
    const before = renders.loopback;
    await stream(10);
    expect(renders.loopback - before).toBe(0);
  });
});
