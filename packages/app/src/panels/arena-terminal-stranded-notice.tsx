import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Pause } from "lucide-react-native";
import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import { Button } from "@/components/ui/button";
import type { Theme } from "@/styles/theme";

const ThemedPause = withUnistyles(Pause);
// The pause is a state worth noticing, so it takes the warning signal rather than the muted
// grey every other piece of chrome uses — a paused shell that looks like chrome gets typed into.
const noticeIconMapping = (theme: Theme) => ({ color: theme.colors.statusWarning });

const styles = StyleSheet.create((theme) => ({
  // The signal is the pause glyph alone. An amber rule under an amber headline on a lifted fill
  // says the same thing three times, and a shell between turns is quiet news.
  // The button follows the message while the row has room and takes its own line when it
  // does not, rather than squeezing the message into a column of single words.
  notice: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  noticeMessage: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  noticeText: {
    flexShrink: 0,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  noticeHint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
}));

/**
 * The turn that follows a battle need not be a battle, and then this seat has no worktree to
 * stand in. The output stays — it is the reason the tab is open — but the pane says why nothing
 * can be typed, rather than leaving a live-looking prompt that goes nowhere. A reader who
 * wanted a shell between battles wants the workspace's, so the pane offers that one.
 */
export function ArenaTerminalStrandedNotice({
  side,
  onOpenWorkspaceTerminal,
}: {
  side: ArenaSide;
  onOpenWorkspaceTerminal?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.notice} testID={`arena-terminal-stranded-${side}`}>
      <View style={styles.noticeMessage}>
        <ThemedPause size={12} uniProps={noticeIconMapping} />
        <Text style={styles.noticeText}>{t("workspace.arenaTerminal.noBattle")}</Text>
        <Text style={styles.noticeHint}>{t("workspace.arenaTerminal.noBattleHint")}</Text>
      </View>
      {onOpenWorkspaceTerminal ? (
        <Button
          variant="outline"
          size="sm"
          onPress={onOpenWorkspaceTerminal}
          testID={`arena-terminal-open-workspace-${side}`}
        >
          {t("workspace.arenaTerminal.openWorkspaceTerminal")}
        </Button>
      ) : null}
    </View>
  );
}
