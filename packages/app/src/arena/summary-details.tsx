import type { ReactNode } from "react";
import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaComparisonDiff } from "@getpaseo/protocol/arena/rpc-schemas";
import { Button } from "@/components/ui/button";
import { openWorkspaceSidePanelTab } from "@/workspace/side-panel-command";

export function SummaryDetails({
  serverId,
  workspaceId,
  agentId,
  turnId,
  diff,
  chatReady,
  empty,
  children,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  turnId: string;
  diff: ArenaComparisonDiff | undefined;
  chatReady: boolean;
  empty: boolean;
  children: ReactNode;
}) {
  const openChat = useCallback(
    () =>
      openWorkspaceSidePanelTab({
        serverId,
        workspaceId,
        target: { kind: "arena_summary", agentId, turnId },
      }),
    [serverId, workspaceId, agentId, turnId],
  );
  const identical = chatReady && diff?.treesEqual;
  return (
    <View style={styles.section}>
      {identical ? (
        <View style={styles.notice} testID="arena-summary-identical">
          <Text style={styles.title}>File results are identical</Text>
          <Text style={styles.text}>
            {diff.files.length > 0
              ? "Both agents made the same changes."
              : "Neither agent changed any files from the original."}
          </Text>
        </View>
      ) : (
        children
      )}
      {empty && !identical ? (
        <Text style={styles.text}>No difference summary was generated for this battle.</Text>
      ) : null}
      <View style={styles.actions}>
        {chatReady ? (
          <Button
            variant="ghost"
            size="sm"
            textStyle={styles.link}
            onPress={openChat}
            testID="arena-summary-open-chat"
          >
            Chat with summarizing agent
          </Button>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing[3] },
  notice: { gap: theme.spacing[1] },
  title: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
    fontSize: theme.fontSize.base,
  },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  link: { textDecorationLine: "underline" },
  actions: {
    marginLeft: -theme.spacing[3],
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    alignItems: "center",
  },
}));
