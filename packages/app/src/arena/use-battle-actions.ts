import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import {
  ArenaDiscardReasonSchema,
  type ArenaDiscardReason,
  type ArenaReviewAnswer,
  type ArenaRun,
  type ArenaSide,
  type ArenaSnapshot,
} from "@getpaseo/protocol/arena/rpc-schemas";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog, confirmDialogWithChoice } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { discardWinnerConfirmation } from "./review";
import { earlyBattleToast } from "./constants";
import type { ArenaPendingPermission, ArenaPermissionReply } from "./permission";
import { arenaQuestionAnswers, type ArenaPendingQuestion } from "./question";
import {
  useArenaTurnMutation,
  useArenaTurnPending,
  useArenaTurnFeedback,
  type ArenaTurnAction,
} from "./use-arena-session";

export type ArenaStopResolution = "discard" | "apply_a" | "apply_b";

const DISCARD_REASON_TEXT_MAX_LENGTH = 500;
const stopChoice = { discard: "discard", apply_a: "a", apply_b: "b" } as const;

function isDiscardReason(choice: string | undefined): choice is ArenaDiscardReason {
  return ArenaDiscardReasonSchema.safeParse(choice).success;
}

function sideLabel(side: ArenaSide): string {
  return side.toUpperCase();
}

/**
 * The composer slot owns reply errors, even while the decision bar replaces the input.
 * A reply past a battle limit shows only the limit notice.
 */
function battleActionError(
  feedback: ReturnType<typeof useArenaTurnFeedback>,
  turnCreatedAt: string | undefined,
): string | null {
  if (feedback?.status !== "error") return null;
  const belongsToTurn = !turnCreatedAt || (feedback.submittedAt ?? 0) >= Date.parse(turnCreatedAt);
  if (!belongsToTurn) return null;
  const kind = feedback.action?.kind;
  if (kind === "reply" || kind === "interrupt_steer" || kind === "discard_steer") return null;
  return toErrorMessage(feedback.error);
}

/**
 * The one home for everything a voter can do to a battle turn.
 *
 * The battle card (question and permission replies, summary retry) and the
 * decision bar (votes, stop, keep or discard, resolution retry) each call
 * this. `pending` is read from the shared mutation key rather than this
 * instance, so the two surfaces disable together.
 */
export function useArenaBattleActions(
  serverId: string,
  agentId: string,
  turn: ArenaSnapshot["turn"],
) {
  const { t } = useTranslation();
  const toast = useToast();
  const mutation = useArenaTurnMutation(serverId, agentId);
  const pending = useArenaTurnPending(serverId, agentId);
  const mutateTurn = mutation.mutateAsync;
  const feedback = useArenaTurnFeedback(serverId, agentId);
  const pendingAction: ArenaTurnAction | null =
    feedback?.status === "pending" ? (feedback.action ?? null) : null;
  const actionError = battleActionError(feedback, turn?.createdAt);
  const turnId = turn?.id;
  const turnState = turn?.state;
  const revision = turn?.decisionRevision ?? 0;
  const confirmation = useRef<AbortController | null>(null);
  const beginConfirmation = useCallback(() => {
    confirmation.current?.abort();
    const controller = new AbortController();
    confirmation.current = controller;
    return controller;
  }, []);
  useEffect(() => {
    return () => confirmation.current?.abort();
  }, [turnId, turnState, revision, turn?.canRetryResolution]);

  const showError = useCallback(
    (error: unknown) => {
      toast.error(toErrorMessage(error));
    },
    [toast],
  );

  const notifyEarlierChoice = useCallback(
    (result: ArenaSnapshot, requested: ArenaSide | "discard" | "tie") => {
      const chosen = result.turn?.appliedSide;
      if (!chosen || !result.turn || result.turn.id !== turnId) return;
      if ((result.turn.vote ?? chosen) === requested) return;
      toast.show(t("arena.earlierChoice", { side: sideLabel(chosen) }), { variant: "info" });
    },
    [t, toast, turnId],
  );

  const choose = useCallback(
    async (side: ArenaSide, token?: string, early = false) => {
      if (!turnId) return;
      try {
        const result = await mutateTurn({
          kind: "vote",
          turnId,
          vote: side,
          token,
          context: { revision, early },
        });
        notifyEarlierChoice(result, side);
        if (early && result.turn?.selectedEarly && result.turn.appliedSide === side) {
          toast.show(earlyBattleToast(), { variant: "info", durationMs: 4_000 });
        }
      } catch (error) {
        showError(error);
      }
    },
    [mutateTurn, notifyEarlierChoice, showError, toast, turnId, revision],
  );

  // An early pick cancels the other side, so it asks first; the losing work
  // is gone the moment the vote lands.
  const pickEarly = useCallback(
    async (side: ArenaSide, token?: string) => {
      const controller = beginConfirmation();
      const label = sideLabel(side);
      const other = sideLabel(side === "a" ? "b" : "a");
      const confirmed = await confirmDialog(
        {
          title: t("arena.chooseEarlyTitle", { side: label }),
          message: t("arena.chooseEarlyHelp", { other: other, side: label }),
          confirmLabel: t("arena.choose", { side: label }),
          cancelLabel: t("arena.cancel"),
          destructive: true,
        },
        controller.signal,
      );
      if (!confirmed || controller.signal.aborted) return;
      await choose(side, token, true);
    },
    [beginConfirmation, choose, t],
  );

  // The work can be partial and the other side's result goes, so it asks first. The vote says it is
  // on purpose: the engine refuses a plain vote for a side that failed.
  const acceptFailed = useCallback(
    async (side: ArenaSide, token?: string) => {
      if (!turnId) return;
      const label = sideLabel(side);
      const controller = beginConfirmation();
      const confirmed = await confirmDialog(
        {
          title: t("arena.acceptFailedTitle", { side: label }),
          message: t("arena.acceptFailedHelp", { side: label }),
          confirmLabel: t("arena.acceptSide", { side: label }),
          cancelLabel: t("arena.cancel"),
          destructive: true,
        },
        controller.signal,
      );
      if (!confirmed || controller.signal.aborted) return;
      try {
        const result = await mutateTurn({
          kind: "vote",
          turnId,
          vote: side,
          acceptFailed: true,
          token,
          context: { revision, early: false },
        });
        notifyEarlierChoice(result, side);
      } catch (error) {
        showError(error);
      }
    },
    [beginConfirmation, mutateTurn, notifyEarlierChoice, showError, t, turnId, revision],
  );

  // Accepting a failed side after a stop applies it the same way, so it asks the same question.
  const acceptStoppedFailed = useCallback(
    async (side: ArenaSide, token?: string) => {
      if (!turnId) return;
      const label = sideLabel(side);
      const controller = beginConfirmation();
      const confirmed = await confirmDialog(
        {
          title: t("arena.acceptFailedTitle", { side: label }),
          message: t("arena.acceptFailedHelp", { side: label }),
          confirmLabel: t("arena.acceptSide", { side: label }),
          cancelLabel: t("arena.cancel"),
          destructive: true,
        },
        controller.signal,
      );
      if (!confirmed || controller.signal.aborted) return;
      try {
        const result = await mutateTurn({
          kind: "resolve_stop",
          turnId,
          revision,
          resolution: side === "a" ? "apply_a" : "apply_b",
          token,
        });
        notifyEarlierChoice(result, side);
      } catch (error) {
        showError(error);
      }
    },
    [beginConfirmation, mutateTurn, notifyEarlierChoice, showError, t, turnId, revision],
  );

  const tie = useCallback(
    async (token?: string) => {
      if (!turnId) return;
      try {
        const result = await mutateTurn({
          kind: "vote",
          turnId,
          vote: "tie",
          token,
          context: { revision, early: false },
        });
        notifyEarlierChoice(result, "tie");
      } catch (error) {
        showError(error);
      }
    },
    [mutateTurn, notifyEarlierChoice, showError, turnId, revision],
  );

  const stop = useCallback(async () => {
    if (!turnId) return;
    try {
      await mutateTurn({ kind: "stop", turnId });
    } catch (error) {
      showError(error);
    }
  }, [mutateTurn, showError, turnId]);

  const resolveStop = useCallback(
    async (resolution: ArenaStopResolution, token?: string) => {
      if (!turnId) return;
      let discardReason: ArenaDiscardReason | undefined;
      let discardReasonText: string | undefined;
      if (resolution === "discard") {
        const controller = beginConfirmation();
        const answer = await confirmDialogWithChoice(
          {
            title: t("arena.discardBattleTitle"),
            message: t("arena.discardBattleHelp"),
            confirmLabel: t("arena.discardBattle"),
            cancelLabel: t("arena.cancel"),
            destructive: true,
            choices: {
              label: t("arena.discardReasonLabel"),
              options: [
                { id: "both_wrong", label: t("arena.discardReasonBothWrong") },
                { id: "changed_mind", label: t("arena.discardReasonChangedMind") },
                { id: "other", label: t("arena.discardReasonOther") },
              ],
              freeTextOptionId: "other",
              freeTextPlaceholder: t("arena.discardReasonOtherPlaceholder"),
              freeTextMaxLength: DISCARD_REASON_TEXT_MAX_LENGTH,
            },
          },
          controller.signal,
        );
        if (!answer.confirmed || controller.signal.aborted) return;
        if (isDiscardReason(answer.choice)) discardReason = answer.choice;
        if (discardReason === "other") discardReasonText = answer.text;
      }
      try {
        const result = await mutateTurn({
          kind: "resolve_stop",
          turnId,
          revision,
          resolution,
          ...(discardReason ? { discardReason } : {}),
          ...(discardReasonText ? { discardReasonText } : {}),
          token,
        });
        notifyEarlierChoice(result, stopChoice[resolution]);
      } catch (error) {
        showError(error);
      }
    },
    [beginConfirmation, mutateTurn, notifyEarlierChoice, showError, t, turnId, revision],
  );

  const retry = useCallback(async () => {
    if (!turnId) return;
    try {
      await mutateTurn({ kind: "retry_battle", turnId });
    } catch (error) {
      showError(error);
    }
  }, [mutateTurn, showError, turnId]);

  const retryResolution = useCallback(() => {
    if (!turnId) return;
    void mutateTurn({ kind: "retry_resolution", turnId }).catch(showError);
  }, [mutateTurn, showError, turnId]);

  // The review's answers go back through the same retry; the daemon plans again with them.
  // Resolves with the turn as the daemon claimed it for the apply, which then runs on its own.
  const answerReview = useCallback(
    async (answers: readonly ArenaReviewAnswer[]): Promise<ArenaSnapshot["turn"] | null> => {
      if (!turnId) return null;
      try {
        const snapshot = await mutateTurn({ kind: "retry_resolution", turnId, answers });
        return snapshot.turn;
      } catch (error) {
        showError(error);
        return null;
      }
    },
    [mutateTurn, showError, turnId],
  );

  const partlyApplied = turn?.gitApplication?.partial !== undefined;
  const discardWinner = useCallback(async () => {
    if (!turnId) return;
    try {
      if (!(await confirmDialog(discardWinnerConfirmation(partlyApplied)))) return;
      await mutateTurn({ kind: "retry_resolution", turnId, mode: "discard_winner" });
    } catch (error) {
      showError(error);
    }
  }, [mutateTurn, partlyApplied, showError, turnId]);

  // Puts back a workspace an apply left half written. The daemon runs nothing else with it.
  const restoreWorkspace = useCallback(() => {
    if (!turnId) return;
    void mutateTurn({ kind: "retry_resolution", turnId, mode: "restore_workspace" }).catch(
      showError,
    );
  }, [mutateTurn, showError, turnId]);

  const retryComparison = useCallback(() => {
    if (!turnId) return;
    void mutateTurn({ kind: "retry_comparison", turnId }).catch(showError);
  }, [mutateTurn, showError, turnId]);

  const replyQuestion = useCallback(
    (run: ArenaRun, question: ArenaPendingQuestion, response: AgentPermissionResponse) => {
      const answers = arenaQuestionAnswers(question, response);
      const action: ArenaTurnAction = answers
        ? { kind: "reply_question", runId: run.id, questionRequestId: question.id, answers }
        : { kind: "reject_question", runId: run.id, questionRequestId: question.id };
      void mutateTurn(action).catch(showError);
    },
    [mutateTurn, showError],
  );

  const replyPermission = useCallback(
    (run: ArenaRun, permission: ArenaPendingPermission, response: ArenaPermissionReply) => {
      void mutateTurn({
        kind: "reply_permission",
        runId: run.id,
        permissionRequestId: permission.id,
        response,
      }).catch(showError);
    },
    [mutateTurn, showError],
  );

  return useMemo(
    () => ({
      pending,
      pendingAction,
      actionError,
      choose,
      pickEarly,
      acceptFailed,
      acceptStoppedFailed,
      tie,
      stop,
      resolveStop,
      retry,
      retryResolution,
      answerReview,
      discardWinner,
      restoreWorkspace,
      retryComparison,
      replyQuestion,
      replyPermission,
    }),
    [
      acceptFailed,
      acceptStoppedFailed,
      choose,
      actionError,
      pending,
      pendingAction,
      pickEarly,
      replyPermission,
      replyQuestion,
      answerReview,
      discardWinner,
      restoreWorkspace,
      resolveStop,
      retry,
      retryComparison,
      retryResolution,
      stop,
      tie,
    ],
  );
}

export type ArenaBattleActions = ReturnType<typeof useArenaBattleActions>;
