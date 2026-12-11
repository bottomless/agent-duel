import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { Switch } from "@/components/ui/switch";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { settingsStyles } from "@/styles/settings";

/** The desktop app turns this off by itself when its graphics process keeps crashing. */
export function GraphicsSection() {
  const { t } = useTranslation();
  const { settings, isLoading, isSaving, error, updateSettings } = useDesktopSettings();
  const [changed, setChanged] = useState(false);
  const handleChange = useCallback(
    (hardwareAcceleration: boolean) => {
      void updateSettings({ hardwareAcceleration })
        .then(() => setChanged((value) => !value))
        .catch(() => {
          // useDesktopSettings owns the user-visible IPC error.
        });
    },
    [updateSettings],
  );

  return (
    <SettingsSection title={t("settings.general.graphics.title")}>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>{t("settings.general.graphics.label")}</Text>
            <Text style={settingsStyles.rowHint}>
              {changed
                ? t("settings.general.graphics.restart")
                : t("settings.general.graphics.description")}
            </Text>
          </View>
          <Switch
            value={settings.hardwareAcceleration}
            onValueChange={handleChange}
            disabled={isLoading || isSaving || error !== null}
            accessibilityLabel={t("settings.general.graphics.label")}
            testID="settings-hardware-acceleration"
          />
        </View>
      </View>
    </SettingsSection>
  );
}
