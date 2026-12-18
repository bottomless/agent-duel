import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ArenaHistoryItem, ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { GitBranch } from "lucide-react-native";
import { toErrorMessage } from "@/utils/error-messages";
import { useArenaTurnMutation } from "./use-arena-session";
import { dismissWinnerPush } from "./winner-push-choice";

const BranchIcon = withUnistyles(GitBranch, (theme) => ({ color: theme.colors.foregroundMuted }));

function displayPush(args: string[]) {
  const quoted = args.map((arg) =>
    /^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'",
  );
  return ["git", "push", ...quoted].join(" ");
}

function focusRunActions(button: View | null) {
  button?.focus();
}

export function WinnerPushActions({
  serverId,
  agentId,
  item,
  choice,
}: {
  serverId: string;
  agentId: string;
  item: ArenaHistoryItem;
  choice: NonNullable<ArenaRun["pushChoice"]> & { side: "a" | "b" };
}) {
  const { t } = useTranslation();
  const mutation = useArenaTurnMutation(serverId, agentId);
  const [error, setError] = useState<string | null>(null);
  const published = item.gitApplication?.push?.state === "published";
  const actions =
    choice.actions ??
    (choice.branches ?? [choice.branch]).map((branch) => ({
      args: ["origin", `HEAD:refs/heads/${branch}`],
      branches: [branch],
    }));
  const close = useCallback(() => {
    if (!mutation.isPending) dismissWinnerPush(item.id);
  }, [item.id, mutation.isPending]);
  const mutate = mutation.mutateAsync;
  const publish = useCallback(async () => {
    setError(null);
    try {
      await mutate({
        kind: "vote",
        turnId: item.id,
        vote: choice.side,
        pushChoiceId: choice.id,
      });
      dismissWinnerPush(item.id);
    } catch (cause) {
      setError(toErrorMessage(cause));
    }
  }, [mutate, item.id, choice.side, choice.id]);
  const header = useMemo(
    () => ({
      title: t("arena.requestedActions", { side: choice.side.toUpperCase() }),
      hideCloseButton: true,
    }),
    [choice.side, t],
  );
  const footer = useMemo(
    () => (
      <View style={styles.actions}>
        <Button
          size="sm"
          variant="secondary"
          onPress={close}
          disabled={mutation.isPending}
          testID="arena-cancel-actions"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          size="sm"
          variant="default"
          ref={focusRunActions}
          style={styles.runActions}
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
        {!published &&
          actions.map((action, index) => (
            <View key={JSON.stringify([action.args, index])} style={styles.action}>
              <Text selectable style={[styles.actionLabel, styles.command]}>
                {displayPush(action.args)}
              </Text>
              <View style={styles.destination}>
                <BranchIcon size={14} />
                <Text style={styles.branchNames}>
                  {action.branches.map((branch) => `origin/${branch}`).join(", ")}
                </Text>
              </View>
            </View>
          ))}
        {choice.pullRequest && (
          <View style={styles.action} testID="arena-requested-pr">
            <Text style={styles.actionLabel}>
              {t(choice.pullRequest.draft ? "arena.createDraftWinnerPr" : "arena.createWinnerPr")}
            </Text>
            <Text selectable style={styles.branchNames}>
              {choice.pullRequest.head}
              {choice.pullRequest.base ? ` → ${choice.pullRequest.base}` : ""}
            </Text>
          </View>
        )}
      </View>
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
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
  command: { fontFamily: theme.fontFamily.mono },
  runActions: {
    _web: {
      "_focus-visible": {
        outlineStyle: "none",
        filter: "brightness(0.82)",
      },
    },
  },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
}));
