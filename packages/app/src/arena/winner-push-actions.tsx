import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ArenaHistoryItem } from "@getpaseo/protocol/arena/rpc-schemas";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { GitBranch } from "lucide-react-native";
import { toErrorMessage } from "@/utils/error-messages";
import { useArenaTurnMutation } from "./use-arena-session";

const BranchIcon = withUnistyles(GitBranch, (theme) => ({ color: theme.colors.foregroundMuted }));

function focusCancel(button: View | null) {
  button?.focus();
}

export function WinnerPushActions({
  serverId,
  agentId,
  item,
  choice,
  side,
}: {
  serverId: string;
  agentId: string;
  item: ArenaHistoryItem;
  choice: NonNullable<NonNullable<ArenaHistoryItem["gitApplication"]>["publishOffer"]>;
  side: "a" | "b";
}) {
  const { t } = useTranslation();
  const mutation = useArenaTurnMutation(serverId, agentId);
  const [error, setError] = useState<string | null>(null);
  const published = item.gitApplication?.push?.state === "published";
  const branches = choice.branches ?? [choice.branch];
  const mutate = mutation.mutateAsync;
  const respond = useCallback(
    async (dismissPush: boolean) => {
      setError(null);
      try {
        await mutate({
          kind: "vote",
          turnId: item.id,
          vote: side,
          pushChoiceId: choice.id,
          dismissPush,
        });
      } catch (cause) {
        setError(toErrorMessage(cause));
      }
    },
    [mutate, item.id, side, choice.id],
  );
  const close = useCallback(() => {
    if (!mutation.isPending) void respond(true);
  }, [mutation.isPending, respond]);
  const publish = useCallback(() => void respond(false), [respond]);
  const header = useMemo(
    () => ({
      title: t("arena.requestedActions", { side: side.toUpperCase() }),
      hideCloseButton: true,
    }),
    [side, t],
  );
  const footer = useMemo(
    () => (
      <View style={styles.actions}>
        <Button
          size="sm"
          variant="secondary"
          ref={focusCancel}
          style={styles.actionFocus}
          onPress={close}
          disabled={mutation.isPending}
          testID="arena-cancel-actions"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          size="sm"
          variant="default"
          style={styles.actionFocus}
          onPress={publish}
          disabled={mutation.isPending}
          testID="arena-run-actions"
        >
          {t("arena.runActions")}
        </Button>
      </View>
    ),
    [close, mutation.isPending, publish, t],
  );
  return (
    <AdaptiveModalSheet
      visible
      onClose={close}
      desktopMaxWidth={500}
      header={header}
      footer={footer}
      testID="arena-publish-dialog"
      scrollable
    >
      <View style={styles.destinations} testID="arena-push-destination">
        {!published && (
          <View style={styles.action}>
            <Text selectable style={styles.actionLabel}>
              {t("arena.pushCommitAction", { commit: choice.commit.slice(0, 8) })}
            </Text>
            {branches.map((branch) => (
              <View key={branch} style={styles.destination}>
                <BranchIcon size={14} />
                <Text selectable style={styles.branchNames}>{`origin/${branch}`}</Text>
              </View>
            ))}
          </View>
        )}
        {choice.pullRequest && (
          <View style={styles.action} testID="arena-requested-pr">
            <Text style={styles.actionLabel}>
              {t(choice.pullRequest.draft ? "arena.createDraftWinnerPr" : "arena.createWinnerPr")}
            </Text>
            <Text selectable style={styles.branchNames}>
              {choice.pullRequest.head}
              {` → ${choice.pullRequest.base ?? t("arena.defaultPrBase")}`}
            </Text>
            <Text selectable style={styles.actionLabel}>
              {choice.pullRequest.title}
            </Text>
            {choice.pullRequest.body ? (
              <Text selectable style={styles.branchNames}>
                {choice.pullRequest.body}
              </Text>
            ) : null}
          </View>
        )}
      </View>
      {(error || item.gitApplication?.push?.reason) && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error ?? item.gitApplication?.push?.reason}
        </Text>
      )}
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  destinations: {
    gap: theme.spacing[3],
  },
  action: {
    gap: theme.spacing[1],
    borderLeftWidth: 2,
    borderLeftColor: theme.colors.border,
    paddingLeft: theme.spacing[3],
  },
  destination: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  branchNames: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  actionLabel: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  actions: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  actionFocus: {
    _web: {
      "_focus-visible": {
        outlineStyle: "none",
        filter: "brightness(0.82)",
      },
    },
  },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
}));
