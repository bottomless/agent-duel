import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ShieldBan } from "lucide-react-native";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const BlockedIcon = withUnistyles(ShieldBan);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const labels = {
  push: "arena.blockedPushNote",
  pull_request: "arena.blockedPrNote",
  both: "arena.blockedPushAndPrNote",
} as const;

export function BlockedPublishingNote({
  actions,
  afterVote = false,
}: {
  actions: ArenaRun["blockedPublishing"];
  afterVote?: boolean;
}) {
  const { t } = useTranslation();
  if (!actions) return null;
  if (afterVote) {
    return (
      <View style={styles.resultRow} accessibilityLiveRegion="polite">
        <View style={styles.iconSlot} aria-hidden>
          <BlockedIcon size={ICON_SIZE.sm} uniProps={mutedIcon} />
        </View>
        <Text selectable style={styles.resultLabel}>
          {t(labels[actions])}
        </Text>
      </View>
    );
  }
  return (
    <Text selectable accessibilityLiveRegion="polite" style={styles.note}>
      {t(labels[actions])}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  note: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  resultRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    marginTop: theme.spacing[3],
    marginBottom: theme.spacing[1],
  },
  iconSlot: {
    height: Math.round(theme.fontSize.base * 1.4),
    justifyContent: "center",
  },
  resultLabel: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
  },
}));
