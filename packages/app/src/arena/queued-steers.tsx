import { useTranslation } from "react-i18next";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { Clock, Pencil, X } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/contexts/toast-context";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  arenaQueuedSteerAttachments,
  arenaQueuedSteerDelivery,
  arenaQueuedSteering,
  arenaSendNowHint,
  type QueuedArenaSteer,
} from "./steering";
import { editQueuedArenaSteer, isSteerDelivered } from "./edit-queued-steer";
import { useArenaTurnMutation, useArenaTurnPending } from "./use-arena-session";

const ThemedClock = withUnistyles(Clock);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Steers the model has not received yet, at the end of the contestant's thread where they will
 * land: small and quiet until delivery turns them into ordinary messages. The line under them
 * says what they wait for.
 */
export function ArenaQueuedSteers({
  run,
  serverId,
  agentId,
  turnId,
}: {
  run: ArenaRun;
  serverId: string;
  agentId: string;
  /** The turn the composer's A or B choice is kept for. */
  turnId: string;
}) {
  const { t } = useTranslation();
  const queued = useMemo(() => arenaQueuedSteering(run), [run]);
  const mutation = useArenaTurnMutation(serverId, agentId);
  const { edit, editingId, editFailed } = useEditQueuedSteer(
    run,
    serverId,
    agentId,
    turnId,
    queued,
  );
  const pending = useArenaTurnPending(serverId, agentId);
  const latestId = queued.at(-1)?.id;
  // Delivery can beat a delete or Send now by a moment. The steer then moves into the thread on the
  // next snapshot, which is what the user wanted, so it is not reported as a failure.
  const failed = mutation.isError && !isSteerDelivered(mutation.error);
  const interruptFailed =
    failed &&
    mutation.variables?.kind === "interrupt_steer" &&
    mutation.variables.messageId === latestId;
  const discardFailed =
    failed &&
    mutation.variables?.kind === "discard_steer" &&
    mutation.variables.messageIds.some((id) => queued.some((message) => message.id === id));
  const interrupting = mutation.isPending && mutation.variables?.kind === "interrupt_steer";
  const deletingIds =
    mutation.isPending && mutation.variables?.kind === "discard_steer"
      ? mutation.variables.messageIds
      : [];
  const interrupt = useCallback(() => {
    if (!latestId) return;
    mutation.mutate({ kind: "interrupt_steer", runId: run.id, messageId: latestId });
  }, [latestId, mutation, run.id]);
  const discard = useCallback(
    (messageId: string) => {
      mutation.mutate({ kind: "discard_steer", runId: run.id, messageIds: [messageId] });
    },
    [mutation, run.id],
  );
  if (queued.length === 0) return null;
  return (
    <View style={styles.queue} testID={`arena-steering-queue-${run.side}`}>
      {queued.map((message) => (
        <QueuedSteer
          key={message.id}
          message={message}
          deleting={deletingIds.includes(message.id)}
          editing={editingId === message.id}
          disabled={pending}
          onDelete={discard}
          onEdit={edit}
        />
      ))}
      <View style={styles.status}>
        <ThemedClock size={ICON_SIZE.sm} uniProps={mutedIcon} />
        <Text style={styles.statusText} testID={`arena-steering-delivery-${run.side}`}>
          {arenaQueuedSteerDelivery(run)}
        </Text>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              variant="outline"
              onPress={interrupt}
              disabled={pending}
              loading={interrupting}
              testID={`arena-steering-interrupt-${run.side}`}
            >
              {interrupting ? t("arena.sending") : t("arena.sendNow")}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">
            <Text style={styles.tooltipText}>{arenaSendNowHint(run)}</Text>
          </TooltipContent>
        </Tooltip>
      </View>
      {interruptFailed ? (
        <Text style={styles.error} role="alert">
          {t("arena.sendNowFailed")}
        </Text>
      ) : null}
      {discardFailed ? (
        <Text style={styles.error} role="alert">
          {t("arena.deleteQueuedFailed")}
        </Text>
      ) : null}
      {editFailed ? (
        <Text style={styles.error} role="alert">
          {t("arena.editQueuedFailed")}
        </Text>
      ) : null}
    </View>
  );
}

/** Edit on a queued steer, with its own mutation so its spinner and failure are not the delete's. */
function useEditQueuedSteer(
  run: ArenaRun,
  serverId: string,
  agentId: string,
  turnId: string,
  queued: readonly QueuedArenaSteer[],
) {
  const { t } = useTranslation();
  const toast = useToast();
  const mutation = useArenaTurnMutation(serverId, agentId);
  const variables = mutation.variables?.kind === "discard_steer" ? mutation.variables : undefined;
  const editingId = mutation.isPending ? variables?.messageIds[0] : undefined;
  const editFailed =
    mutation.isError &&
    !isSteerDelivered(mutation.error) &&
    variables?.messageIds.some((id) => queued.some((message) => message.id === id)) === true;
  const edit = useCallback(
    async (message: QueuedArenaSteer) => {
      try {
        const result = await editQueuedArenaSteer({
          draftKey: buildDraftStoreKey({ serverId, agentId }),
          turnId,
          side: run.side,
          steer: message,
          discard: () =>
            mutation.mutateAsync({
              kind: "discard_steer",
              runId: run.id,
              messageIds: [message.id],
            }),
        });
        if (result === "draft") toast.show(t("arena.editQueuedDraft"), { variant: "info" });
        if (result === "edited_without_attachments") toast.error(t("arena.editQueuedAttachments"));
      } catch {
        // The mutation keeps the failure, shown under the queue.
      }
    },
    [agentId, mutation, run.id, run.side, serverId, t, toast, turnId],
  );
  return { edit, editingId, editFailed };
}

function QueuedSteer({
  message,
  deleting,
  editing,
  disabled,
  onDelete,
  onEdit,
}: {
  message: QueuedArenaSteer;
  deleting: boolean;
  editing: boolean;
  disabled: boolean;
  onDelete: (messageId: string) => void;
  onEdit: (message: QueuedArenaSteer) => Promise<void>;
}) {
  const { t } = useTranslation();
  const handleDelete = useCallback(() => onDelete(message.id), [message.id, onDelete]);
  const handleEdit = useCallback(() => void onEdit(message), [message, onEdit]);
  const attached = arenaQueuedSteerAttachments(message);
  // Always visible: a delete that appears only on hover reads as no delete at all.
  return (
    <View style={styles.entry} testID="arena-queued-steer">
      <Button
        size="sm"
        variant="ghost"
        leftIcon={Pencil}
        accessibilityLabel={t("composer.attachments.editQueuedMessage")}
        onPress={handleEdit}
        disabled={disabled}
        loading={editing}
        testID="arena-queued-steer-edit"
      />
      <Button
        size="sm"
        variant="ghost"
        leftIcon={X}
        accessibilityLabel={t("arena.deleteQueued")}
        onPress={handleDelete}
        disabled={disabled}
        loading={deleting}
        testID="arena-queued-steer-delete"
      />
      <View style={styles.bubble}>
        {message.text ? (
          <Text style={styles.text} numberOfLines={1}>
            {message.text}
          </Text>
        ) : null}
        {attached ? (
          <Text style={styles.attached} numberOfLines={1}>
            {attached}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  queue: {
    gap: theme.spacing[1],
  },
  entry: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  bubble: {
    flexShrink: 1,
    minWidth: 0,
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    gap: theme.spacing[0.5],
  },
  text: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  attached: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  status: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  statusText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  // Tooltips read in the popover's own text color.
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
    textAlign: "right",
  },
}));
