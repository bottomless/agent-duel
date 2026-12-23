import type { Href } from "expo-router";
import type { FirstSendSetup } from "@/stores/workspace-draft-submission-store";
import type { DraftInput } from "@/stores/draft-store";
import {
  AgentCreationRefusedError,
  DaemonRpcError,
  type ArenaPromptAttachments,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import { startArenaTurn } from "@/arena/start";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { create } from "zustand";
import type { TermsRefusalMark } from "@/accounts/session-rejected";

export interface FailedFirstSendNoticeContent {
  /** Why the send failed. */
  error: string;
  /** That the message is saved, and what to do before sending it again. */
  nextStep: string;
  /** Reviewing terms remains available even after an edit cancels automatic sending. */
  terms?: TermsRefusalMark;
}

/**
 * A first send the control plane refused until the user accepts the current terms. New chat sends
 * the saved message again once they are accepted, as the user meant to, from the same project.
 */
export interface SendAgainAfterTerms {
  serverId: string;
  /** The project New chat returned to. Another project never sends it. */
  sourceDirectory: string;
  /** Where the account stood at the refusal, to tell a later acceptance from the terms screen. */
  refusal: TermsRefusalMark;
  route: Href;
  draftVersion: number;
  firstSend: FirstSendSetup;
  /** The terms screen unmounts New chat. Restore edited choices without authorizing a send. */
  draftOnlyChoices: FirstSendSetup["choices"] | null;
}

interface FailedFirstSendNoticeState {
  notice: FailedFirstSendNoticeContent | null;
  sendAgain: SendAgainAfterTerms | null;
  show: (notice: FailedFirstSendNoticeContent, sendAgain?: SendAgainAfterTerms | null) => void;
  dismiss: () => void;
  rememberSetup: (
    expected: SendAgainAfterTerms,
    setup: Pick<FirstSendSetup, "choices" | "battleMode">,
  ) => void;
  /** Takes the pending send, so it goes out once: true when there was one. */
  claimSendAgain: (expected: SendAgainAfterTerms) => boolean;
}

// Survives the redirect back to New chat, without persisting an old error across launches.
export const useFailedFirstSendNotice = create<FailedFirstSendNoticeState>((set, get) => ({
  notice: null,
  sendAgain: null,
  show: (notice, sendAgain = null) => set({ notice, sendAgain }),
  dismiss: () => set({ notice: null, sendAgain: null }),
  rememberSetup: (expected, { choices, battleMode }) => {
    const { sendAgain } = get();
    if (!sendAgain || sendAgain.refusal !== expected.refusal) return;
    if (sendAgain.draftOnlyChoices === choices) return;
    const original = sendAgain.firstSend;
    if (
      !sendAgain.draftOnlyChoices &&
      original.choices === choices &&
      original.battleMode === battleMode
    )
      return;
    set({ sendAgain: { ...sendAgain, draftOnlyChoices: choices } });
  },
  claimSendAgain: (expected) => {
    if (get().sendAgain !== expected) return false;
    set({ sendAgain: null });
    return true;
  },
}));

/**
 * Follows the route while a first send waits for the terms, and says when to go back to its New
 * chat and when to drop it because the user left. The terms screen restarts the navigator, which
 * reports `/new` without a project and then `/` before the startup redirects settle. So once the
 * terms are accepted, only leaving the New chat that holds the send counts as leaving.
 */
export function createFirstSendReturnTracker() {
  let previous = { termsAccepted: false, onNewChat: false };
  return (input: {
    sendAgain: SendAgainAfterTerms | null;
    /** The user accepted the terms after the refusal, in the same session. */
    termsAccepted: boolean;
    route: { pathname: string; serverId?: string | string[]; dir?: string | string[] };
  }): "wait" | "return" | "drop" => {
    const { sendAgain, termsAccepted, route } = input;
    const atNewChat = route.pathname === "/new";
    const atSend =
      atNewChat &&
      sendAgain !== null &&
      route.serverId === sendAgain.serverId &&
      route.dir === sendAgain.sourceDirectory;
    const current = { termsAccepted, onNewChat: termsAccepted ? atSend : atNewChat };
    const left =
      previous.onNewChat && !current.onNewChat && previous.termsAccepted === termsAccepted;
    previous = current;
    if (left) return "drop";
    if (!termsAccepted) return "wait";
    if (!sendAgain) return "drop";
    return atSend ? "wait" : "return";
  };
}

/**
 * Whether New chat sends a first message the terms refused: only after the user accepted them,
 * in the project and on the host it came from, once the screen can send.
 */
export function shouldSendAgainAfterTerms(input: {
  sendAgain: SendAgainAfterTerms | null;
  /** The user accepted the terms after the refusal, in the same session. */
  termsAccepted: boolean;
  serverId: string;
  sourceDirectory: string | null;
  canSend: boolean;
  draftVersion: number | undefined;
  choices: FirstSendSetup["choices"];
  isolation: "local" | "worktree";
  battleMode: boolean;
}): boolean {
  const { sendAgain } = input;
  if (!sendAgain || sendAgain.draftOnlyChoices !== null || !input.canSend || !input.termsAccepted)
    return false;
  return (
    sendAgain.serverId === input.serverId &&
    sendAgain.sourceDirectory === input.sourceDirectory &&
    sendAgain.draftVersion === input.draftVersion &&
    sendAgain.firstSend.battleMode === input.battleMode &&
    // Setup is immutable. A pick replaces the snapshot, even if the user then picks the old base.
    sendAgain.firstSend.choices === input.choices &&
    input.choices.manualIsolation === input.isolation
  );
}

/** No start was sent, or a settled start left no visible turn. Archive still checks at the engine. */
export class UnadmittedFirstSendError extends Error {
  constructor(
    cause: unknown,
    readonly agentId: string | null,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UnadmittedFirstSendError";
  }
}

export function firstAgentCreationFailed(error: unknown): never {
  if (error instanceof AgentCreationRefusedError) throw new UnadmittedFirstSendError(error, null);
  if (
    error instanceof DaemonRpcError &&
    error.requestSettled &&
    error.requestType === "agent.create.request"
  ) {
    throw new UnadmittedFirstSendError(error.userMessage, null);
  }
  throw error;
}

export async function resolveFirstBattle(input: {
  client: Pick<DaemonClient, "arenaResolve">;
  agentId: string;
  presentError: (error: unknown) => unknown;
}): Promise<ArenaSnapshot> {
  try {
    return await input.client.arenaResolve(input.agentId);
  } catch (error) {
    const failure = input.presentError(error);
    if (error instanceof DaemonRpcError && error.requestSettled) {
      throw new UnadmittedFirstSendError(failure, input.agentId);
    }
    throw failure;
  }
}

function hasTurn(snapshot: ArenaSnapshot): boolean {
  return (
    snapshot.chat.status === "battle_active" ||
    snapshot.chat.activeTurnID !== undefined ||
    snapshot.turn !== undefined ||
    snapshot.history.length > 0 ||
    snapshot.singleAgent !== undefined ||
    (snapshot.singleAgentTurns?.length ?? 0) > 0
  );
}

export function hasDraftBattle(snapshot: ArenaSnapshot, prompt: string): boolean {
  return (
    snapshot.turn?.prompt === prompt || snapshot.history.some((turn) => turn.prompt === prompt)
  );
}

/**
 * The battle a retried first send finds already admitted, with its threads. The resolve carries
 * only the battle's controls, and the workspace paints the handoff before its stream's first
 * snapshot, so handing that off showed both sides empty while they had already worked. The resolve
 * stands in when the battle cannot be read.
 */
export async function readAdmittedFirstBattle(input: {
  client: Pick<DaemonClient, "arenaSnapshot">;
  agentId: string;
  resolved: ArenaSnapshot;
}): Promise<ArenaSnapshot> {
  return input.client
    .arenaSnapshot(input.agentId, input.resolved.chat.id)
    .catch(() => input.resolved);
}

interface StartFirstBattleInput {
  client: Pick<DaemonClient, "arenaStart" | "arenaSnapshot">;
  agentId: string;
  chatId: string;
  prompt: string;
  attachments: ArenaPromptAttachments;
  presentError: (error: unknown) => unknown;
}

export async function startFirstBattle(input: StartFirstBattleInput): Promise<ArenaSnapshot> {
  const { client, agentId, chatId, prompt, attachments, presentError } = input;
  try {
    return await startArenaTurn(client, agentId, chatId, prompt, attachments);
  } catch (error) {
    const snapshot = await client.arenaSnapshot(agentId, chatId).catch(() => null);
    if (snapshot && hasDraftBattle(snapshot, prompt)) return snapshot;

    const failure = presentError(error);
    // An empty snapshot can overtake a still-running start whose response the app lost.
    if (snapshot && !hasTurn(snapshot) && error instanceof DaemonRpcError && error.requestSettled) {
      throw new UnadmittedFirstSendError(failure, agentId);
    }
    throw failure;
  }
}

export interface FailedFirstSend {
  serverId: string;
  workspaceId: string;
  error: unknown;
  draft: DraftInput;
  firstSend?: FirstSendSetup;
  /** Where the account stood when the terms refused this send; null for any other failure. */
  termsRefusal?: TermsRefusalMark | null;
}

export interface FailedFirstSendDeps {
  /** Agents the client knows in the workspace. */
  readWorkspaceAgentIds: (serverId: string, workspaceId: string) => readonly string[];
  /** Where to go once the workspace is gone; read before it is archived. */
  resolveNewChatRoute: (serverId: string, workspaceId: string) => Href;
  /** The project that New chat route opens, or null when it opens none; read before archiving. */
  resolveNewChatSourceDirectory: (serverId: string, workspaceId: string) => string | null;
  saveNewChatDraft: (draft: DraftInput) => number;
  /**
   * Stop remembering the workspace as the last one open. Startup restores it before the workspace
   * list proves it gone, and so does leaving Settings, which opened an archived empty chat as
   * "Workspace unavailable".
   */
  forgetWorkspace: (serverId: string, workspaceId: string) => void;
  navigate: (route: Href) => void;
  showError: (notice: FailedFirstSendNoticeContent, sendAgain: SendAgainAfterTerms | null) => void;
  retryMessage: string;
  diskFullMessage: string;
  archiveWorkspace: (
    serverId: string,
    workspaceId: string,
    emptyDraftAgentId: string | null,
  ) => Promise<boolean>;
}

/** Return a failed send to New chat only when the host confirms its guarded archive. */
export async function returnFailedFirstSendToNewChat(
  input: FailedFirstSend,
  deps: FailedFirstSendDeps,
): Promise<boolean> {
  if (!(input.error instanceof UnadmittedFirstSendError)) return false;
  const createdAgentId = input.error.agentId;
  const workspaceAgentIds = deps.readWorkspaceAgentIds(input.serverId, input.workspaceId);
  if (workspaceAgentIds.some((agentId) => agentId !== createdAgentId)) return false;

  const route = deps.resolveNewChatRoute(input.serverId, input.workspaceId);
  const sourceDirectory = deps.resolveNewChatSourceDirectory(input.serverId, input.workspaceId);
  const archived = await deps
    .archiveWorkspace(input.serverId, input.workspaceId, createdAgentId)
    .catch(() => false);
  if (!archived) return false;
  const draftVersion = deps.saveNewChatDraft(input.draft);
  // Before navigating: the route can be the host root, which restores the remembered workspace.
  deps.forgetWorkspace(input.serverId, input.workspaceId);
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const nextStep = /ENOSPC|no space left on device/i.test(message)
    ? deps.diskFullMessage
    : deps.retryMessage;
  const refusal = input.termsRefusal ?? null;
  const sendAgain =
    refusal && sourceDirectory && input.firstSend
      ? {
          serverId: input.serverId,
          sourceDirectory,
          refusal,
          draftVersion,
          route,
          firstSend: input.firstSend,
          draftOnlyChoices: null,
        }
      : null;
  // The destination takes its initial branch and isolation from the refused send on mount.
  deps.showError({ error: message, nextStep, terms: refusal ?? undefined }, sendAgain);
  deps.navigate(route);
  return true;
}
