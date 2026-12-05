import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { resolveAppVersion } from "@/utils/app-version";

/**
 * The version this window runs, for testers quoting it in a bug report and for telling QA builds
 * apart. It is the version feedback and crash reports already send, read synchronously so the row
 * never changes size after it draws.
 */
export function AboutSection() {
  const { t } = useTranslation();
  const version = resolveAppVersion() ?? "—";
  return (
    <SettingsSection title={t("settings.about.title")} testID="settings-about">
      <SettingsCard>
        <SettingsRow label={t("settings.about.appVersion")}>
          <Text selectable style={styles.value} testID="settings-app-version">
            {version}
          </Text>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  value: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontVariant: ["tabular-nums"],
  },
}));
