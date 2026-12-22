import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";

const labels = {
  push: "arena.blockedPushNote",
  pull_request: "arena.blockedPrNote",
  both: "arena.blockedPushAndPrNote",
} as const;

export function BlockedPublishingNote({ actions }: { actions: ArenaRun["blockedPublishing"] }) {
  const { t } = useTranslation();
  if (!actions) return null;
  return (
    <Text selectable accessibilityLiveRegion="polite" style={styles.note}>
      {t(labels[actions])}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  note: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
