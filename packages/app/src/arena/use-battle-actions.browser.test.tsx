import React, { act, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ToastApi } from "@/components/toast-host";
import { ComposerSendError } from "@/composer/send-error";
import { submitAgentInput } from "@/composer/submit";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import {
  answerConfirmDialog,
  registerConfirmDialogHost,
  selectActiveConfirmDialog,
  useConfirmDialogStore,
} from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { ArenaDecisionBar } from "./decision-bar";
import {
  arenaTurnActionError,
  arenaTurnMutationKey,
  type ArenaTurnAction,
} from "./use-arena-session";
import { useArenaBattleActions } from "./use-battle-actions";
import { useArenaReplyError } from "./use-reply-error";

vi.mock("react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-native")>()),
  ToastAndroid: {
    SHORT: 0,
    LONG: 1,
    TOP: 49,
    showWithGravity: vi.fn(),
  },
}));

type Turn = NonNullable<ArenaSnapshot["turn"]>;

const toast: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

function EarlyPick({ turn }: { turn: Turn }) {
  const actions = useArenaBattleActions("server", "agent", turn);
  const pickEarly = actions.pickEarly;
  const pick = useCallback(() => void pickEarly("a"), [pickEarly]);
  return (
    <button type="button" onClick={pick}>
      Choose A early
    </button>
  );
}

function Discard({ turn }: { turn: Turn }) {
  const actions = useArenaBattleActions("server", "agent", turn);
  const resolveStop = actions.resolveStop;
  const discard = useCallback(() => void resolveStop("discard"), [resolveStop]);
  return (
    <button type="button" onClick={discard}>
      Discard
    </button>
  );
}

function runningTurn(): Turn {
  return {
    id: "turn-1",
    index: 0,
    state: "running",
    prompt: "Read the project",
    baseSHA: "base",
    comparisonState: "pending",
    canVote: false,
    canTie: false,
    canDiscardBattle: false,
    canResumeBattle: false,
    canRetry: false,
    canRetryResolution: false,
    revealed: false,
    createdAt: "2026-11-02T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
  };
}

const REPLY: ArenaTurnAction = {
  kind: "reply",
  turnId: "turn-1",
  prompt: "One more question",
  target: "both",
};
const VOTE: ArenaTurnAction = { kind: "vote", turnId: "turn-1", vote: "a" };

/** The daemon client's error for a battle request the daemon refused with `code`. */
function refused(action: ArenaTurnAction, code: string, text: string) {
  return new DaemonRpcError({
    requestId: "request-1",
    error: text,
    requestType: `arena.turn.${action.kind}.request`,
    code,
  });
}

/**
 * One battle action that fails with `error`, through the battle action mutation's own error
 * mapping, without a daemon to send it. Shows the battle's banner and the text its caller gets: the
 * composer shows a failed reply's, and the decision row's toast a failed vote's.
 */
function FailedAction({ action, error }: { action: ArenaTurnAction; error: Error }) {
  const actions = useArenaBattleActions("server", "agent", runningTurn());
  const mutation = useMutation({
    mutationKey: arenaTurnMutationKey("server", "agent"),
    mutationFn: async (variables: ArenaTurnAction) => {
      throw arenaTurnActionError(variables, error);
    },
  });
  const { mutate } = mutation;
  const send = useCallback(() => mutate(action), [action, mutate]);
  return (
    <>
      <button type="button" onClick={send}>
        Send
      </button>
      <p data-testid="banner">
        {mutation.isError ? (actions.actionError ?? "no banner") : "pending"}
      </p>
      <p data-testid="caller-error">{mutation.error ? toErrorMessage(mutation.error) : ""}</p>
    </>
  );
}

async function failAction(action: ArenaTurnAction, error: Error) {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  const queryClient = new QueryClient();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>
            <FailedAction action={action} error={error} />
          </ToastApiProvider>
        </QueryClientProvider>,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    return {
      banner: container.querySelector('[data-testid="banner"]')!.textContent,
      callerError: container.querySelector('[data-testid="caller-error"]')!.textContent,
    };
  } finally {
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  }
}

const UNREACHABLE =
  "Agent Duel's server can't be reached from this network. Check your internet connection or VPN, then try again.";
const CONTROL_PLANE_FAILED = "Agent Duel could not complete this request. Try again.";

function replySnapshot(turn: Turn): ArenaSnapshot {
  return {
    chat: {
      id: "chat-1",
      status: "battle_active",
      canonicalSessionID: "session",
      canonicalSHA: "base",
      trunk: { worktreeName: "repository", branch: "main" },
    },
    turn,
    environment: {},
    runs: [],
    history: [],
    events: [],
  };
}

const noop = () => {};

function ReplySlot({ turn }: { turn: Turn }) {
  const error = useArenaReplyError(turn);
  const send = useCallback(async () => {
    if (!error) return;
    await submitAgentInput({
      message: "One more question",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: noop,
      clearDraft: noop,
      setUserInput: noop,
      setAttachments: noop,
      setSendError: error.setState,
      setIsProcessing: noop,
      submitMessage: async () => {
        if (turn.state === "running") {
          throw arenaTurnActionError(REPLY, refused(REPLY, "arena_side_closing", "Closing"));
        }
      },
    });
  }, [error, turn.state]);
  if (turn.state === "finalizing") {
    return (
      <ArenaDecisionBar
        serverId="server"
        agentId="agent"
        snapshot={replySnapshot(turn)}
        replyError={error}
        onHeightChange={noop}
      />
    );
  }
  return (
    <>
      {error ? <ComposerSendError store={error} /> : null}
      <button type="button" onClick={send}>
        Send
      </button>
    </>
  );
}

it("keeps one refused steer notice through finalizing and clears it on retry or a new battle", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const queryClient = new QueryClient();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const turn = runningTurn();
  const render = (current: Turn) =>
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>
            <ReplySlot turn={current} />
          </ToastApiProvider>
        </QueryClientProvider>,
      ),
    );
  const send = () => act(async () => container.querySelector("button")!.click());
  const errors = () =>
    Array.from(container.querySelectorAll('[role="alert"]'), (node) => node.textContent);
  const notice = "An agent is finishing its turn. Send your message again.";
  try {
    render(turn);
    await send();
    expect(errors()).toEqual([notice]);
    render({ ...turn, state: "finalizing" });
    expect(container.querySelector('[data-testid="arena-decision-bar"]')).not.toBeNull();
    expect(errors()).toEqual([notice]);
    render({ ...turn, state: "awaiting_vote" });
    expect(errors()).toEqual([notice]);
    await send();
    expect(errors()).toEqual([]);
    render(turn);
    await send();
    expect(errors()).toEqual([notice]);
    render({ ...turn, id: "turn-2" });
    expect(errors()).toEqual([]);
  } finally {
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});

describe("battle action banner", () => {
  it.each(["battle_follow_up_limit", "battle_spend_limit"])(
    "shows nothing for a reply refused by %s",
    async (code) => {
      const shown = await failAction(REPLY, refused(REPLY, code, "Vote to continue the chat."));
      expect(shown.banner).toBe("no banner");
    },
  );

  it.each([
    ["a failed request", "handler_error", "Request failed: Arena reply target is unavailable"],
    ["a control-plane failure", "arena_control_plane_failed", CONTROL_PLANE_FAILED],
    ["no answer from the server", "control_plane_unreachable", UNREACHABLE],
  ])(
    "keeps a reply that failed on %s out of the banner, and gives its sender the text without the request details",
    async (_name, code, text) => {
      const shown = await failAction(REPLY, refused(REPLY, code, text));
      expect(shown).toEqual({ banner: "no banner", callerError: text });
    },
  );

  it("shows a vote that failed on a control-plane failure, without the request details", async () => {
    const shown = await failAction(
      VOTE,
      refused(VOTE, "arena_control_plane_failed", CONTROL_PLANE_FAILED),
    );
    expect(shown).toEqual({ banner: CONTROL_PLANE_FAILED, callerError: CONTROL_PLANE_FAILED });
  });
});

describe("early-pick confirmation lifetime", () => {
  it.each(["awaiting_vote", "awaiting_stop_resolution", "applying", "running"] as const)(
    "closes without voting when another action changes the turn to %s",
    async (state) => {
      vi.stubGlobal("React", React);
      await i18n.changeLanguage("en");
      const unregister = registerConfirmDialogHost();
      const queryClient = new QueryClient();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const turn = runningTurn();
      const render = (current: Turn) =>
        act(() =>
          root.render(
            <QueryClientProvider client={queryClient}>
              <ToastApiProvider api={toast}>
                <EarlyPick turn={current} />
              </ToastApiProvider>
            </QueryClientProvider>,
          ),
        );
      try {
        render(turn);
        act(() => container.querySelector("button")!.click());
        const request = selectActiveConfirmDialog(useConfirmDialogStore.getState());
        expect(request?.title).toContain("A");
        render({ ...turn, state, decisionRevision: state === "running" ? 1 : 0 });
        expect(selectActiveConfirmDialog(useConfirmDialogStore.getState())).toBeNull();
        answerConfirmDialog(request!.id, true);
        await act(async () => {});
        expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
      } finally {
        act(() => root.unmount());
        container.remove();
        unregister();
        queryClient.clear();
        vi.unstubAllGlobals();
      }
    },
  );
});

it("closes the old discard confirmation even if a retry already returned to voting", async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  const unregister = registerConfirmDialogHost();
  const queryClient = new QueryClient();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (turn: Turn) =>
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>
            <Discard turn={turn} />
          </ToastApiProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    render({ ...runningTurn(), state: "awaiting_vote", decisionRevision: 0 });
    act(() => container.querySelector("button")!.click());
    const request = selectActiveConfirmDialog(useConfirmDialogStore.getState());
    expect(request?.title).toContain("Discard");
    render({ ...runningTurn(), state: "awaiting_vote", decisionRevision: 1 });
    expect(selectActiveConfirmDialog(useConfirmDialogStore.getState())).toBeNull();
    answerConfirmDialog(request!.id, true);
    await act(async () => {});
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    container.remove();
    unregister();
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});

function DiscardWinner({ turn }: { turn: Turn }) {
  const { discardWinner } = useArenaBattleActions("server", "agent", turn);
  const discard = useCallback(() => void discardWinner(), [discardWinner]);
  return (
    <button type="button" onClick={discard}>
      Discard winning changes
    </button>
  );
}

describe("discard winning changes confirmation", () => {
  // The daemon puts a partly applied workspace back before it discards the winner.
  it.each([
    [
      { state: "manual", partial: {} },
      "This puts your workspace back the way it was before the apply",
    ],
    [{ state: "manual" }, "Your workspace stays as it is."],
  ] as const)("for %o says %s", async (gitApplication, expected) => {
    vi.stubGlobal("React", React);
    await i18n.changeLanguage("en");
    const unregister = registerConfirmDialogHost();
    const queryClient = new QueryClient();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (turn: Turn) =>
      act(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <ToastApiProvider api={toast}>
              <DiscardWinner turn={turn} />
            </ToastApiProvider>
          </QueryClientProvider>,
        ),
      );
    try {
      render({
        ...runningTurn(),
        state: "application_failed",
        appliedSide: "a",
        gitApplication,
        canDiscardWinner: true,
      });
      act(() => container.querySelector("button")!.click());
      const request = selectActiveConfirmDialog(useConfirmDialogStore.getState());
      expect(request?.message).toContain(expected);
      answerConfirmDialog(request!.id, false);
      await act(async () => {});
    } finally {
      act(() => root.unmount());
      container.remove();
      unregister();
      queryClient.clear();
      vi.unstubAllGlobals();
    }
  });
});
