import { afterEach, describe, expect, it } from "vitest";
import {
  AgentCreationRefusedError,
  DaemonConnectionError,
  DaemonRpcError,
} from "@getpaseo/client/internal/daemon-client";
import type { DraftInput } from "@/stores/draft-store";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import {
  createFirstSendReturnTracker,
  firstAgentCreationFailed,
  shouldSendAgainAfterTerms,
  type SendAgainAfterTerms,
  readAdmittedFirstBattle,
  resolveFirstBattle,
  returnFailedFirstSendToNewChat,
  startFirstBattle,
  UnadmittedFirstSendError,
  useFailedFirstSendNotice,
  type FailedFirstSendDeps,
} from "./failed-first-send";

function createDeps(agentIds: string[], archiveConfirmed = true) {
  const calls: string[] = [];
  const savedDrafts: DraftInput[] = [];
  const shown: (SendAgainAfterTerms | null)[] = [];
  const deps: FailedFirstSendDeps = {
    readWorkspaceAgentIds: () => agentIds,
    resolveNewChatRoute: () => "/new",
    resolveNewChatSourceDirectory: () => "/repo",
    saveNewChatDraft: (draft) => {
      savedDrafts.push(draft);
      calls.push("save");
      return 7;
    },
    forgetWorkspace: (_serverId, workspaceId) => calls.push(`forget ${workspaceId}`),
    navigate: (route) => calls.push(`navigate ${String(route)}`),
    showError: (notice, sendAgain) => {
      shown.push(sendAgain);
      calls.push(`error ${notice.error}\n\n${notice.nextStep}`);
    },
    retryMessage: "Your message is saved. Resolve the error above, then send it again.",
    diskFullMessage: "Your message is saved. Free disk space, then send it again.",
    archiveWorkspace: async (_serverId, workspaceId, emptyDraftAgentId) => {
      calls.push(`archive ${workspaceId} ${emptyDraftAgentId}`);
      return archiveConfirmed;
    },
  };
  return { deps, calls, savedDrafts, shown };
}

const firstSend = {
  choices: {
    manualIsolation: "worktree",
    pickerSelection: {
      selectedItem: {
        kind: "branch",
        name: "feature",
        refName: "refs/heads/feature",
        accessibilityLabel: "feature",
      },
      allowAutoPrSelection: false,
    },
    branch: null,
    metadata: {},
  },
  expectedBranch: null,
  battleMode: true,
} as const;

const draft: DraftInput = { text: "describe this", attachments: [] };
const failed = (error: unknown) => ({
  serverId: "srv",
  workspaceId: "wks",
  error,
  draft,
  firstSend,
});

const emptySnapshot: ArenaSnapshot = {
  chat: {
    id: "chat-1",
    status: "ready",
    canonicalSessionID: "session-1",
    canonicalSHA: "base",
    trunk: { worktreeName: "project" },
  },
  environment: {},
  history: [],
  runs: [],
  events: [],
};

const admittedSnapshot: ArenaSnapshot = {
  ...emptySnapshot,
  chat: { ...emptySnapshot.chat, status: "battle_active", activeTurnID: "turn-1" },
  turn: {
    id: "turn-1",
    index: 0,
    state: "creating",
    prompt: draft.text,
    baseSHA: "base",
    comparisonState: "pending",
    canVote: false,
    canTie: false,
    canDiscardBattle: false,
    canResumeBattle: false,
    canRetry: false,
    canRetryResolution: false,
    revealed: false,
    createdAt: "2026-11-23T00:00:00Z",
    updatedAt: "2026-11-23T00:00:00Z",
  },
};

function handlerFailure(requestType: string, requestSettled?: true) {
  return new DaemonRpcError({
    requestId: "req",
    requestType,
    code: "handler_error",
    error: "Backup failed",
    requestSettled,
  });
}

function presentError(error: unknown) {
  return error instanceof DaemonRpcError ? new Error(error.userMessage) : error;
}

function startWithFailure(
  error: Error,
  arenaSnapshot: (agentId: string, chatId: string) => Promise<ArenaSnapshot>,
) {
  return startFirstBattle({
    client: {
      arenaStart: async () => {
        throw error;
      },
      arenaSnapshot,
    },
    agentId: "agent-1",
    chatId: "chat-1",
    prompt: draft.text,
    attachments: {},
    presentError,
  });
}

async function failCreation(error: Error): Promise<never> {
  return firstAgentCreationFailed(error);
}

function resolveWithFailure(error: Error) {
  return resolveFirstBattle({
    client: {
      arenaResolve: async () => {
        throw error;
      },
    },
    agentId: "agent-1",
    presentError,
  });
}

function recoverFailedSend<T>(send: Promise<T>, deps: FailedFirstSendDeps) {
  return send.catch((error: unknown) => returnFailedFirstSendToNewChat(failed(error), deps));
}

describe("returnFailedFirstSendToNewChat", () => {
  afterEach(() => useFailedFirstSendNotice.getState().dismiss());

  it("keeps the failure across navigation and dismisses it without clearing the restored draft", async () => {
    const { deps, savedDrafts } = createDeps([]);
    deps.showError = useFailedFirstSendNotice.getState().show;
    await returnFailedFirstSendToNewChat(
      failed(new UnadmittedFirstSendError("backup failed", null)),
      deps,
    );
    expect(useFailedFirstSendNotice.getState().notice?.error).toBe("backup failed");
    useFailedFirstSendNotice.getState().dismiss();
    expect(useFailedFirstSendNotice.getState().notice).toBeNull();
    expect(savedDrafts).toEqual([draft]);
  });

  it("holds a terms refusal for New chat to send again, and no other failure", async () => {
    const { deps, shown } = createDeps([]);
    const refusal = new UnadmittedFirstSendError("Accept the current terms", "agent-1");
    const mark = { acceptances: 2, sessionChanges: 1 };
    await returnFailedFirstSendToNewChat({ ...failed(refusal), termsRefusal: mark }, deps);
    await returnFailedFirstSendToNewChat(failed(refusal), deps);
    expect(shown).toEqual([
      {
        serverId: "srv",
        sourceDirectory: "/repo",
        refusal: mark,
        draftVersion: 7,
        draftOnlyChoices: null,
        route: "/new",
        firstSend,
      },
      null,
    ]);
  });

  it("does not hold a terms refusal whose New chat opens no project", async () => {
    const { deps, shown } = createDeps([]);
    deps.resolveNewChatSourceDirectory = () => null;
    await returnFailedFirstSendToNewChat(
      {
        ...failed(new UnadmittedFirstSendError("refused", null)),
        termsRefusal: { acceptances: 0, sessionChanges: 1 },
      },
      deps,
    );
    expect(shown).toEqual([null]);
  });

  it("archives a refused creation with no agent and preserves the disk-full retry instruction", async () => {
    const { deps, calls } = createDeps([]);
    const create = Promise.reject(new AgentCreationRefusedError("ENOSPC: backup failed")).catch(
      firstAgentCreationFailed,
    );
    expect(await recoverFailedSend(create, deps)).toBe(true);
    expect(calls).toEqual([
      "archive wks null",
      "save",
      "forget wks",
      "error ENOSPC: backup failed\n\nYour message is saved. Free disk space, then send it again.",
      "navigate /new",
    ]);
  });

  it("leaves a chat that holds another agent alone", async () => {
    const { deps, calls } = createDeps(["agent-1", "agent-0"]);
    expect(
      await returnFailedFirstSendToNewChat(
        failed(new UnadmittedFirstSendError("refused", "agent-1")),
        deps,
      ),
    ).toBe(false);
    expect(calls).toEqual([]);
  });

  it.each([
    new DaemonConnectionError("Lost", "DAEMON_CONNECTION_LOST"),
    new Error("agent_request_outcome_unknown"),
    handlerFailure("creation.subscribe.request", true),
  ])("keeps an unconfirmed creation in place: %s", async (error) => {
    const { deps, calls } = createDeps([]);
    expect(await recoverFailedSend(failCreation(error), deps)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("resolving the first battle", () => {
  it("archives on a terminal resolve refusal if the engine confirms the empty chat", async () => {
    const { deps, calls } = createDeps(["agent-1"]);
    expect(
      await recoverFailedSend(
        resolveWithFailure(handlerFailure("arena.session.resolve.request", true)),
        deps,
      ),
    ).toBe(true);
    expect(calls[0]).toBe("archive wks agent-1");
    expect(calls).toContain("navigate /new");
  });

  it("stays in the workspace if resolve failed before the engine could verify an empty chat", async () => {
    const { deps, calls } = createDeps(["agent-1"], false);
    expect(
      await recoverFailedSend(
        resolveWithFailure(handlerFailure("arena.session.resolve.request", true)),
        deps,
      ),
    ).toBe(false);
    expect(calls).toEqual(["archive wks agent-1"]);
  });

  it("does not try to archive after losing the resolve response", async () => {
    const { deps, calls } = createDeps(["agent-1"]);
    expect(
      await recoverFailedSend(
        resolveWithFailure(handlerFailure("arena.session.resolve.request")),
        deps,
      ),
    ).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("a first send the engine already admitted", () => {
  // The resolve carries the battle's controls without the contestants' threads.
  const running: ArenaSnapshot = {
    ...admittedSnapshot,
    runs: [
      {
        id: "run-a",
        side: "a",
        sessionID: "a",
        descendantSessionIDs: [],
        worktree: "/tmp/a",
        worktreeName: "a",
        worktreeActive: true,
        runState: "pending",
        durationMs: null,
        selectable: false,
        applicable: false,
        canRetry: false,
      },
    ],
  };

  it("hands off the battle with its threads", async () => {
    const reads: string[] = [];
    const threads: ArenaSnapshot = {
      ...running,
      runs: running.runs.map((run) => ({ ...run, messages: [{ id: "m" }], parts: { m: [] } })),
    };
    const handedOff = await readAdmittedFirstBattle({
      client: {
        arenaSnapshot: async (agentId, chatId) => {
          reads.push(`${agentId} ${chatId}`);
          return threads;
        },
      },
      agentId: "agent-1",
      resolved: running,
    });
    expect(handedOff).toBe(threads);
    expect(reads).toEqual(["agent-1 chat-1"]);
  });

  it("hands off the resolve's controls when the battle cannot be read", async () => {
    const handedOff = await readAdmittedFirstBattle({
      client: {
        arenaSnapshot: async () => {
          throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
        },
      },
      agentId: "agent-1",
      resolved: running,
    });
    expect(handedOff).toBe(running);
  });
});

describe("recovering the first battle start", () => {
  it("checks for a turn after an engine error before archiving without deleting its agent", async () => {
    const { deps, calls, savedDrafts } = createDeps(["agent-1"]);
    const start = startWithFailure(
      handlerFailure("arena.turn.start.request", true),
      async (agentId, chatId) => {
        calls.push(`snapshot ${agentId} ${chatId}`);
        return emptySnapshot;
      },
    );
    expect(await recoverFailedSend(start, deps)).toBe(true);
    expect(savedDrafts).toEqual([draft]);
    expect(calls).toEqual([
      "snapshot agent-1 chat-1",
      "archive wks agent-1",
      "save",
      "forget wks",
      "error Backup failed\n\nYour message is saved. Resolve the error above, then send it again.",
      "navigate /new",
    ]);
  });

  it("hands off the admitted battle after losing the start response", async () => {
    const result = startWithFailure(
      new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT"),
      async () => admittedSnapshot,
    );
    await expect(result).resolves.toBe(admittedSnapshot);
  });

  it.each([
    new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT"),
    handlerFailure("arena.turn.start.request"),
  ])(
    "does not archive on %s even if the snapshot wins the race against admission",
    async (error) => {
      const { deps, calls } = createDeps(["agent-1"]);
      expect(
        await recoverFailedSend(
          startWithFailure(error, async () => emptySnapshot),
          deps,
        ),
      ).toBe(false);
      expect(calls).toEqual([]);
    },
  );

  it("does not archive after a proven refusal if it cannot read the chat", async () => {
    const { deps, calls } = createDeps(["agent-1"]);
    const start = startWithFailure(handlerFailure("arena.turn.start.request", true), async () => {
      throw new Error("Connection lost");
    });
    expect(await recoverFailedSend(start, deps)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("does not archive after a proven refusal if there is an unrelated turn", async () => {
    const { deps, calls } = createDeps(["agent-1"]);
    const start = startWithFailure(handlerFailure("arena.turn.start.request", true), async () => ({
      ...emptySnapshot,
      singleAgentTurns: [{ messageID: "message-1", modelSize: "medium" }],
    }));
    expect(await recoverFailedSend(start, deps)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("sending a first message again after the terms", () => {
  afterEach(() => useFailedFirstSendNotice.getState().dismiss());

  const sendAgain: SendAgainAfterTerms = {
    serverId: "srv",
    sourceDirectory: "/repo",
    refusal: { acceptances: 1, sessionChanges: 1 },
    firstSend,
    draftOnlyChoices: null,
    draftVersion: 7,
    route: "/new",
  };
  const ready: Parameters<typeof shouldSendAgainAfterTerms>[0] = {
    sendAgain,
    termsAccepted: true,
    draftVersion: 7,
    battleMode: true,
    choices: firstSend.choices,
    isolation: "worktree",
    serverId: "srv",
    sourceDirectory: "/repo",
    canSend: true,
  };

  it("sends once the user accepted the terms after the refusal", () => {
    expect(shouldSendAgainAfterTerms(ready)).toBe(true);
  });

  it.each([
    ["until the terms are accepted", { termsAccepted: false }],
    ["with nothing held", { sendAgain: null }],
    ["after clearing the saved draft", { draftVersion: undefined }],
    ["after editing text or attachments", { draftVersion: 8 }],
    ["after switching to single agent", { battleMode: false }],
    ["when the worktree would become Local", { isolation: "local" as const }],
    [
      "after changing the selected base",
      {
        choices: {
          ...firstSend.choices,
          pickerSelection: { selectedItem: null, allowAutoPrSelection: false },
        },
      },
    ],
    ["while the screen cannot send", { canSend: false }],
    ["from another project", { sourceDirectory: "/other" }],
    ["with no project", { sourceDirectory: null }],
    ["on another host", { serverId: "other" }],
  ])("waits %s", (_label, change) => {
    expect(shouldSendAgainAfterTerms({ ...ready, ...change })).toBe(false);
  });

  const newChat = { pathname: "/new", serverId: "srv", dir: "/repo" };
  const waiting = { sendAgain, termsAccepted: false };
  const accepted = { sendAgain, termsAccepted: true };

  it("keeps returning while the app restarts after the terms screen", () => {
    const track = createFirstSendReturnTracker();
    // The routes the desktop app reports, in order. The first one is left from before the restart.
    const restart = ["/new", "/", "/h/srv", "/open-project", "/new"];
    expect(restart.map((pathname) => track({ ...accepted, route: { pathname } }))).toEqual(
      restart.map(() => "return"),
    );
    expect(track({ ...accepted, route: newChat })).toBe("wait");
  });

  it("returns from another New chat when the archive finishes after acceptance", () => {
    const track = createFirstSendReturnTracker();
    const other = { ...newChat, dir: "/other" };
    expect(track({ sendAgain: null, termsAccepted: false, route: other })).toBe("wait");
    expect(track({ ...accepted, route: other })).toBe("return");
    expect(track({ ...accepted, route: newChat })).toBe("wait");
  });

  it.each([
    ["before accepting", waiting, "/h/srv/workspace/other"],
    ["after accepting, before the send goes out", accepted, "/h/srv/workspace/other"],
  ])("drops the send when the user leaves New chat %s", (_label, state, pathname) => {
    const track = createFirstSendReturnTracker();
    expect(track({ ...state, route: newChat })).toBe("wait");
    expect(track({ ...state, route: { pathname } })).toBe("drop");
  });

  it("lets the user pick another project after returning", () => {
    const track = createFirstSendReturnTracker();
    expect(track({ ...accepted, route: newChat })).toBe("wait");
    expect(track({ ...accepted, route: { ...newChat, dir: "/other" } })).toBe("drop");
  });

  it("lets only one send claim the held message", () => {
    const store = useFailedFirstSendNotice.getState();
    store.show({ error: "Accept the current terms", nextStep: "Saved" }, sendAgain);
    expect(store.claimSendAgain(sendAgain)).toBe(true);
    expect(store.claimSendAgain(sendAgain)).toBe(false);
    expect(useFailedFirstSendNotice.getState().notice?.error).toBe("Accept the current terms");
  });

  it("restores the last branch after reviewing terms without sending the draft", () => {
    const store = useFailedFirstSendNotice.getState();
    store.show({ error: "Terms", nextStep: "Saved", terms: sendAgain.refusal }, sendAgain);
    const branch = firstSend.choices.pickerSelection.selectedItem;
    const choices = {
      ...firstSend.choices,
      pickerSelection: {
        selectedItem: { ...branch, name: "release", refName: "refs/heads/release" },
        allowAutoPrSelection: false,
      },
    };
    store.rememberSetup(sendAgain, { choices: { ...firstSend.choices }, battleMode: true });
    store.rememberSetup(sendAgain, { choices, battleMode: true });
    const held = useFailedFirstSendNotice.getState();
    expect(held.notice?.terms).toBe(sendAgain.refusal);
    expect(held.sendAgain?.route).toBe("/new");
    expect(held.sendAgain?.draftOnlyChoices).toBe(choices);
    expect(shouldSendAgainAfterTerms({ ...ready, sendAgain: held.sendAgain, choices })).toBe(false);
  });

  it("does not rearm a cancelled send or change a later refusal", () => {
    const store = useFailedFirstSendNotice.getState();
    const notice = { error: "Terms", nextStep: "Saved", terms: sendAgain.refusal };
    store.show(notice, sendAgain);
    store.rememberSetup(sendAgain, firstSend);
    expect(useFailedFirstSendNotice.getState().sendAgain).toBe(sendAgain);
    store.rememberSetup(sendAgain, { ...firstSend, battleMode: false });
    store.rememberSetup(sendAgain, firstSend);
    const held = useFailedFirstSendNotice.getState().sendAgain;
    expect(shouldSendAgainAfterTerms({ ...ready, sendAgain: held })).toBe(false);

    const later = { ...sendAgain, refusal: { ...sendAgain.refusal } };
    store.show({ ...notice, terms: later.refusal }, later);
    store.rememberSetup(sendAgain, { ...firstSend, battleMode: false });
    expect(useFailedFirstSendNotice.getState().sendAgain).toBe(later);
  });

  it("drops the held message with the notice", () => {
    const store = useFailedFirstSendNotice.getState();
    store.show({ error: "Accept the current terms", nextStep: "Saved" }, sendAgain);
    store.dismiss();
    expect(useFailedFirstSendNotice.getState()).toMatchObject({ notice: null, sendAgain: null });
  });
});
