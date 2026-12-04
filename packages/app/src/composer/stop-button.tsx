import { useCallback } from "react";
import { View, Text, type PressableStateCallbackType } from "react-native";
import { Square } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { toolbarSlot, TOOLBAR_DISC_SIZE } from "@/components/ui/control-geometry";
import { ICON_SIZE } from "@/styles/theme";

export function ComposerStopButton({
  onPress,
  disabled,
  stopping,
  iconSize = ICON_SIZE.md,
  testID,
}: {
  onPress: () => void;
  disabled: boolean;
  stopping: boolean;
  iconSize?: number;
  testID?: string;
}) {
  const { t } = useTranslation();
  const keys = useShortcutKeys("agent-interrupt");
  const buttonStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) =>
      [styles.button, pressed && styles.pressed, (disabled || stopping) && styles.disabled].filter(
        (style) => style !== false,
      ),
    [disabled, stopping],
  );
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={onPress}
        disabled={disabled || stopping}
        accessibilityLabel={t(
          stopping ? "composer.cancel.cancelingAgent" : "composer.cancel.stopAgent",
        )}
        accessibilityRole="button"
        style={buttonStyle}
        testID={testID}
      >
        <View style={styles.disc}>
          {stopping ? (
            <LoadingSpinner size="small" color="white" />
          ) : (
            <Square size={iconSize} color="white" fill="white" />
          )}
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltip}>
          <Text style={styles.text}>{t("composer.cancel.interrupt")}</Text>
          {keys ? <Shortcut chord={keys} /> : null}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    ...toolbarSlot(),
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { opacity: 0.7 },
  disc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[600],
    alignItems: "center",
    justifyContent: "center",
  },
  disabled: { opacity: 0.5 },
  tooltip: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  text: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.base },
}));
