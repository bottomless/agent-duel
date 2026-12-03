import { Text, View } from "react-native";
import { MessageSquare } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useArenaStream } from "@/arena/use-arena-stream";
import { SummaryConversation } from "@/arena/summary-conversation";
import { canChatWithSummarizer, summaryPanelRevision } from "@/arena/summary-panel";
import { ArenaStreamStatus } from "@/arena/stream-status";
import { usePaneContext } from "./pane-context";
import { definePanel } from "./panel-registry";

function ArenaSummaryPanel() {
  const { serverId, target } = usePaneContext();
  invariant(target.kind === "arena_summary", "ArenaSummaryPanel requires a summary target");
  const active = useRetainedPanelActive();
  const query = useArenaStream(serverId, target.agentId, target.turnId);
  const snapshot = query.data;
  return (
    <View style={styles.container} testID="arena-summary-panel">
      <ArenaStreamStatus error={query.error} retry={query.refetch} />
      {snapshot ? (
        <>
          <Text style={styles.context} numberOfLines={2}>
            Battle {(snapshot.turn?.index ?? 0) + 1}
            {snapshot.turn?.prompt ? ` · ${snapshot.turn.prompt}` : ""}
          </Text>
          <SummaryConversation
            key={summaryPanelRevision(snapshot)}
            revision={summaryPanelRevision(snapshot)}
            serverId={serverId}
            agentId={target.agentId}
            turnId={target.turnId}
            active={active}
            ready={canChatWithSummarizer(snapshot)}
          />
        </>
      ) : (
        <Text style={styles.context}>Loading battle…</Text>
      )}
    </View>
  );
}

export const arenaSummaryPanelRegistration = definePanel("arena_summary", {
  component: ArenaSummaryPanel,
  presentation: {
    label: () => "Chat with summarizing agent",
    subtitle: () => "Inspect both results and timelines",
    tooltip: () => "Chat with summarizing agent",
    icon: MessageSquare,
  },
});

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, minHeight: 0, gap: theme.spacing[2] },
  context: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
