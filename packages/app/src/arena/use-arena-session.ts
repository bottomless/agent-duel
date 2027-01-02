import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  useIsMutating,
  useMutation,
  useMutationState,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type {
  ArenaDiscardReason,
  ArenaRetryMode,
  ArenaReviewAnswer,
  ArenaReplyTarget,
  ArenaRun,
  ArenaSnapshot,
  ArenaVote,
  ArenaVoteContext,
} from "@getpaseo/protocol/arena/rpc-schemas";
import { useArenaStream } from "./use-arena-stream";
import { createArenaControlView } from "./control-view";
import {
  arenaSubscription,
  showArenaSnapshot,
  type ArenaSubscription,
} from "./stream-subscription";
import { useSessionStore } from "@/stores/session-store";
import { arenaByokKey } from "@/byok/key";
import { activeTrunkConflicts, arenaParkedPromotion } from "./conflict-guard";
import { ensureBattleRepository } from "./battle-repository";
import type { ComposerAttachment } from "@/attachments/types";
import { isArenaSessionCommand } from "./session-command";
import { resolveAndStartArenaTurn } from "./start";
import { ArenaChatTooLargeError, arenaSizeErrorOr } from "./chat-too-large";
import {
  noticeAccountSessionRejection,
  requestAccountSessionCheck,
} from "@/accounts/session-rejected";
import { arenaRunAccountWait } from "./run-stats";
import { neutralBattleActionError, neutralBattleStartError } from "./request-error";
import { encodeArenaPromptAttachments } from "./prompt-attachments";
import { arenaSteerRefusalOr } from "./steer-refusal";
import { battleLimitRefusalOr } from "./limit-refusal";
import { startingPromptImages } from "./prompt-images";
import type { UserMessageImageAttachment } from "@/types/stream";

export interface StartingArenaBattle {
  prompt: string;
  images: UserMessageImageAttachment[];
  submittedAt: number;
}

export const arenaSessionQueryKey = (serverId: string, agentId: string) =>
  ["arena", "session", serverId, agentId] as const;

export const arenaTurnMutationKey = (serverId: string, agentId: string) =>
  ["arena", "turn", serverId, agentId] as const;

interface ArenaSessionSnapshotWrite {
  queryClient: QueryClient;
  serverId: string;
  agentId: string;
  snapshot: ArenaSnapshot;
}

export async function replaceArenaSessionSnapshot({
  queryClient,
  serverId,
  agentId,
  snapshot,
}: ArenaSessionSnapshotWrite): Promise<void> {
  const queryKey = arenaSessionQueryKey(serverId, agentId);
  // Mutation callbacks invalidate the old stream before writing the acknowledgement.
  const shown = showArenaSnapshot(queryClient, queryKey, snapshot);
  await queryClient.cancelQueries({ queryKey, exact: true });
  // Cancelling can restore what a fetch replaced; otherwise the answer is still there.
  if (queryClient.getQueryData(queryKey) !== shown) queryClient.setQueryData(queryKey, shown);
}

/**
 * The chat's snapshot without the contestants' transcripts (`createArenaControlView`). It renders
 * again when the battle's state changes, not for every packet a running contestant sends. Only
 * the battle panes read the whole snapshot (`ArenaLiveBattle`).
 */
export function useArenaSessionControl(serverId: string, agentId: string) {
  const [controlView] = useState(createArenaControlView);
  const query = useArenaStream(serverId, agentId, undefined, controlView);
  useArenaSessionUpkeep(query);
  return query;
}

function useArenaSessionUpkeep(query: {
  data: ArenaSnapshot | undefined;
  error: Error | null;
  subscription: ArenaSubscription | null;
}) {
  const snapshot = query.data;
  const chat = snapshot?.chat;
  const conflicted =
    (chat !== undefined && activeTrunkConflicts(chat) !== null) ||
    arenaParkedPromotion(snapshot)?.kind === "conflicted";
  const subscription = query.subscription;
  // A battle too large to load answers the same on every refresh, and refreshing clears the message.
  const tooLarge = query.error instanceof ArenaChatTooLargeError;
  useEffect(() => {
    if (!conflicted || tooLarge) return;
    return subscription?.watchConflicts();
  }, [conflicted, tooLarge, subscription]);
  // A contestant whose model request the control plane refused can need sign-in or updated terms, with no
  // request of the user's to fail. Recheck the session to show the account prompt. The network
  // wait is rechecked too: the daemon answers a 401 it could not check that way, and the recheck
  // (repeated until the control plane answers) brings sign-in once it is back.
  const accountWait = accountWaitOf(snapshot?.runs ?? []);
  useEffect(() => {
    if (accountWait) requestAccountSessionCheck();
  }, [accountWait]);
}

function pauseArena(
  queryClient: QueryClient,
  client: NonNullable<ReturnType<typeof useArenaStream>["client"]>,
  serverId: string,
  agentId: string,
) {
  return arenaSubscription(
    queryClient,
    client,
    agentId,
    { kind: "current" },
    arenaSessionQueryKey(serverId, agentId),
  ).pause();
}

export const arenaStartMutationKey = (serverId: string, agentId: string) =>
  ["arena", "start", serverId, agentId] as const;

/**
 * What the chat's status row shows: the stream's error, or else the latest send, when it was refused
 * because the battle is too large to load. The composer that sent it remounts while a battle starts and
 * loses its own error, so the chat shows this one.
 */
export function useArenaStatusError(
  serverId: string,
  agentId: string | undefined,
  streamError: Error | null,
): Error | null {
  const errors = useMutationState({
    filters: { mutationKey: arenaStartMutationKey(serverId, agentId ?? "") },
    select: (mutation) => mutation.state.error,
  });
  const latest = errors.at(-1);
  return streamError ?? (latest instanceof ArenaChatTooLargeError ? latest : null);
}

/**
 * The prompt of a battle that has been sent and not yet answered, or null.
 *
 * Keyed rather than lifted because the composer owns the mutation and the stream renders the
 * panes, and starting a turn freezes the base and takes the repository lock before it answers
 * — long enough, right after a resolution, that the screen has to move on submit.
 */
export function useStartingArenaBattle(
  serverId: string,
  agentId: string,
): StartingArenaBattle | null {
  const pending = useMutationState({
    filters: { mutationKey: arenaStartMutationKey(serverId, agentId), status: "pending" },
    select: (mutation): StartingArenaBattle => {
      const variables = mutation.state.variables as
        | { prompt?: string; attachments?: readonly ComposerAttachment[] }
        | undefined;
      return {
        prompt: variables?.prompt ?? "",
        images: startingPromptImages(variables?.attachments),
        submittedAt: mutation.state.submittedAt,
      };
    },
  });
  const latest = pending.at(-1);
  return latest && !isArenaSessionCommand(latest.prompt) ? latest : null;
}

export function useArenaStartMutation(serverId: string, agentId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const cwd = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.cwd ?? null,
  );
  return useMutation({
    mutationKey: arenaStartMutationKey(serverId, agentId),
    onMutate: () => (client ? pauseArena(queryClient, client, serverId, agentId) : undefined),
    onSettled: (_data, _error, _variables, resume) => resume?.(),
    mutationFn: async ({
      prompt,
      attachments,
      pastedChars,
    }: {
      prompt: string;
      attachments?: readonly ComposerAttachment[];
      /** `MessagePayload.pastedChars` of the composer message that is the prompt. */
      pastedChars?: number;
    }) => {
      if (!client) throw new Error(t("arena.connectionUnavailable"));
      await arenaByokKey.ensure(client);
      // A chat that began as a single agent can sit in a folder with no commit yet.
      if (cwd) await ensureBattleRepository({ client, cwd });
      return resolveAndStartArenaTurn({
        client,
        agentId,
        prompt,
        options: {
          ...(await encodeArenaPromptAttachments(attachments)),
          ...(pastedChars ? { pastedChars } : {}),
        },
        onResolved: (current) => {
          showArenaSnapshot(queryClient, arenaSessionQueryKey(serverId, agentId), current);
        },
      }).catch((error: unknown) => {
        throw neutralBattleStartError(noticeAccountSessionRejection(arenaSizeErrorOr(error)));
      });
    },
    onSuccess: (snapshot) => {
      showArenaSnapshot(queryClient, arenaSessionQueryKey(serverId, agentId), snapshot);
    },
  });
}

export type ArenaTurnAction =
  | {
      kind: "single_agent_vote";
      ratingId: string;
      vote: "up" | "down";
      token?: string;
    }
  | {
      kind: "reply";
      replyID?: string;
      turnId: string;
      prompt: string;
      target: ArenaReplyTarget;
      attachments?: readonly ComposerAttachment[];
    }
  | { kind: "interrupt_steer"; runId: string; messageId: string }
  | { kind: "discard_steer"; runId: string; messageIds: string[] }
  | { kind: "retry_battle"; turnId: string }
  | {
      kind: "vote";
      turnId: string;
      vote: ArenaVote;
      context?: ArenaVoteContext;
      acceptFailed?: boolean;
      pushChoiceId?: string;
      dismissPush?: boolean;
      token?: string;
    }
  | { kind: "stop"; turnId: string }
  | {
      kind: "resolve_stop";
      turnId: string;
      resolution: "discard" | "apply_a" | "apply_b";
      revision: number;
      discardReason?: ArenaDiscardReason;
      discardReasonText?: string;
      token?: string;
    }
  | { kind: "retry_comparison"; turnId: string }
  | {
      kind: "retry_resolution";
      turnId: string;
      mode?: ArenaRetryMode;
      answers?: readonly ArenaReviewAnswer[];
    }
  | {
      kind: "reply_question";
      runId: string;
      questionRequestId: string;
      answers: string[][];
    }
  | { kind: "reject_question"; runId: string; questionRequestId: string }
  | {
      kind: "reply_permission";
      runId: string;
      permissionRequestId: string;
      response: "once" | "always" | "reject";
    };

/**
 * Whether any battle action is in flight for this agent, across every
 * component holding its own `useArenaTurnMutation`. One battle action at a
 * time: a stop started from the decision bar disables the card's permission
 * replies, and a permission reply briefly disables the bar.
 */
export function useArenaTurnFeedback(serverId: string, agentId: string) {
  const mutations = useMutationState({
    filters: { mutationKey: arenaTurnMutationKey(serverId, agentId) },
    select: (mutation) => ({
      status: mutation.state.status,
      error: mutation.state.error,
      submittedAt: mutation.state.submittedAt,
      action: mutation.state.variables as ArenaTurnAction | undefined,
    }),
  });
  return mutations.at(-1);
}

export function useArenaTurnPending(serverId: string, agentId: string): boolean {
  return useIsMutating({ mutationKey: arenaTurnMutationKey(serverId, agentId) }) > 0;
}

/** A failed battle action as its callers get it, with the refusals the app words itself. */
export function arenaTurnActionError(action: ArenaTurnAction, error: unknown): unknown {
  const sized = arenaSizeErrorOr(error);
  return neutralBattleActionError(
    noticeAccountSessionRejection(
      action.kind === "reply"
        ? battleLimitRefusalOr(arenaSteerRefusalOr(sized, action.target))
        : sized,
    ),
  );
}

export function useArenaTurnMutation(serverId: string, agentId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  return useMutation({
    mutationKey: arenaTurnMutationKey(serverId, agentId),
    onMutate: () => (client ? pauseArena(queryClient, client, serverId, agentId) : undefined),
    onSettled: (_data, _error, _variables, resume) => resume?.(),
    mutationFn: async (action: ArenaTurnAction) => {
      if (!client) throw new Error(t("arena.connectionUnavailable"));
      try {
        return await runArenaTurnAction(client, agentId, action);
      } catch (error) {
        throw arenaTurnActionError(action, error);
      }
    },
    onSuccess: (snapshot) =>
      replaceArenaSessionSnapshot({ queryClient, serverId, agentId, snapshot }),
  });
}

async function runArenaTurnAction(client: DaemonClient, agentId: string, action: ArenaTurnAction) {
  switch (action.kind) {
    case "single_agent_vote":
      return client.arenaSingleAgentVote(agentId, action.ratingId, action.vote, action.token);
    case "reply":
      return client.arenaReply(
        agentId,
        action.turnId,
        action.prompt,
        action.target,
        await encodeArenaPromptAttachments(action.attachments),
        action.replyID,
      );
    case "interrupt_steer":
      return client.arenaInterruptSteer(agentId, action.runId, action.messageId);
    case "discard_steer":
      return client.arenaDiscardSteer(agentId, action.runId, action.messageIds);
    case "retry_battle":
      return client.arenaRetryBattle(agentId, action.turnId);
    case "vote":
      return client.arenaVote(
        agentId,
        action.turnId,
        action.vote,
        action.acceptFailed,
        action.token,
        action.context,
        action.pushChoiceId,
        action.dismissPush,
      );
    case "stop":
      return client.arenaStop(agentId, action.turnId);
    case "resolve_stop":
      return client.arenaResolveStop(agentId, action.turnId, action.resolution, action.revision, {
        discardReason: action.discardReason,
        discardReasonText: action.discardReasonText,
        token: action.token,
      });
    case "retry_comparison":
      return client.arenaRetryComparison(agentId, action.turnId);
    case "retry_resolution":
      return client.arenaRetryResolution(agentId, action.turnId, action.mode, action.answers);
    case "reply_question":
      return client.arenaReplyQuestion(
        agentId,
        action.runId,
        action.questionRequestId,
        action.answers,
      );
    case "reject_question":
      return client.arenaRejectQuestion(agentId, action.runId, action.questionRequestId);
    case "reply_permission":
      return client.arenaReplyPermission(
        agentId,
        action.runId,
        action.permissionRequestId,
        action.response,
      );
  }
}

function accountWaitOf(runs: readonly Pick<ArenaRun, "runState" | "status">[]) {
  const waits = new Set(runs.map(arenaRunAccountWait));
  if (waits.has("sign-in")) return "sign-in";
  if (waits.has("terms")) return "terms";
  return waits.has("network") ? "network" : null;
}
