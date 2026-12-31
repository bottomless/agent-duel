import { type ReactNode, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { GateWindowChrome } from "@/accounts/gate-window-chrome";
import { AppearanceProvider } from "@/appearance/provider";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { getDesktopHost } from "@/desktop/host";
import { formatVersionWithPrefix } from "@/desktop/updates/desktop-updates";
import type { Theme } from "@/styles/theme";

const mutedSpinnerMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const MutedSpinner = withUnistyles(LoadingSpinner);

/**
 * Holds the app back while the desktop looks for a newer release and installs it. Nothing below
 * mounts before that, so the update never meets a starting daemon or a visible workspace.
 */
export function LaunchUpdateGate({ children }: { children: ReactNode }) {
  const [launchUpdate] = useState(() => getDesktopHost()?.launchUpdate);
  const [isOpen, setIsOpen] = useState(!launchUpdate);
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    if (!launchUpdate) return;
    const reportError = (error: unknown) => {
      console.warn("[LaunchUpdate] Opening without waiting for the update", error);
    };
    void launchUpdate.version().then(setVersion).catch(reportError);
    void launchUpdate
      .finished()
      .catch(reportError)
      .finally(() => setIsOpen(true));
  }, [launchUpdate]);

  if (isOpen) return children;
  return (
    <AppearanceProvider>
      <GateWindowChrome>
        <UpdatingScreen version={version} />
      </GateWindowChrome>
    </AppearanceProvider>
  );
}

/** Blank until a newer release is found, like the startup splash that follows it. */
function UpdatingScreen({ version }: { version: string | null }) {
  const { t } = useTranslation();
  if (!version) return <View testID="launch-update-check" style={styles.screen} />;
  return (
    <View testID="launch-update" style={styles.screen}>
      <MutedSpinner size="large" uniProps={mutedSpinnerMapping} />
      <Text style={styles.title}>
        {t("desktop.launchUpdate.title", { version: formatVersionWithPrefix(version) })}
      </Text>
      <Text style={styles.detail}>{t("desktop.launchUpdate.detail")}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface0,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
