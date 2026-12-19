import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, Pressable, type LayoutChangeEvent } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { X, RefreshCcw } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { isWeb } from "@/constants/platform";
import {
  pushWaveformLevel,
  resolveWaveformDotCount,
  type DictationComposerView,
} from "@/composer/input/state";

const WAVEFORM_TICK_MS = 70;
const WAVEFORM_DOT = 3;
const WAVEFORM_MAX_BAR = 18;

/**
 * Dotted waveform shown in the toolbar while dictating. It takes the room the agent controls
 * leave, from the plus button to the mic. Each dot is a recent input level, newest on the right.
 * Without a level, while paused or processing, or with reduced motion, it rests as static dots.
 */
export function DictationWaveform({
  volume,
  live,
  reducedMotion,
}: {
  volume: number;
  /** Levels are only sampled while the microphone is recording. */
  live: boolean;
  reducedMotion: boolean;
}) {
  const { theme } = useUnistyles();
  const [width, setWidth] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const count = resolveWaveformDotCount(width);
  const animated = live && !reducedMotion;

  useEffect(() => {
    if (!animated || count === 0) {
      setLevels([]);
      return;
    }
    const id = setInterval(() => {
      setLevels((previous) => pushWaveformLevel(previous, volumeRef.current, count));
    }, WAVEFORM_TICK_MS);
    return () => clearInterval(id);
  }, [animated, count]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);

  const dots = useMemo(() => {
    const padded = Array.from({ length: count }, (_, index) => {
      const level = levels[index - (count - levels.length)];
      return level ?? 0;
    });
    return padded.map((level, index) => ({ key: index, level }));
  }, [count, levels]);

  return (
    <View
      style={waveformStyles.container}
      onLayout={handleLayout}
      testID="composer-dictation-waveform"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
    >
      {dots.map((dot) => (
        <View
          key={dot.key}
          testID="composer-dictation-waveform-dot"
          style={[
            waveformStyles.dot,
            {
              height: WAVEFORM_DOT + Math.round(dot.level * WAVEFORM_MAX_BAR),
              backgroundColor:
                dot.level > 0 ? theme.colors.foreground : theme.colors.foregroundMuted,
              opacity: dot.level > 0 ? 1 : 0.5,
            },
          ]}
        />
      ))}
    </View>
  );
}

/** X in the toolbar while recording: throws the take away without inserting anything. */
export function DictationCancelButton({
  onPress,
  style,
  iconSize,
}: {
  onPress: () => void;
  style: React.ComponentProps<typeof Pressable>["style"];
  iconSize: number;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t("message.dictation.cancel")}
      style={style}
      testID="composer-dictation-cancel"
    >
      <X size={iconSize} color={theme.colors.foreground} />
    </Pressable>
  );
}

/**
 * Dictation state shown inside the composer, under the draft. The live transcript is
 * muted and read-only; it wraps and grows like a message so the whole sentence can be
 * checked before it is inserted. Processing, paused and failed states keep to the
 * same place, and a failure offers retry or discard.
 */
export function DictationComposerPanel({
  view,
  errorText,
  onRetry,
  onDiscard,
}: {
  view: Pick<DictationComposerView, "phase" | "transcript" | "canRetry">;
  errorText?: string;
  onRetry?: () => void;
  onDiscard?: () => void;
}) {
  const { phase, transcript } = view;
  const { theme } = useUnistyles();
  const { t } = useTranslation();

  let statusText: string | null = null;
  if (phase === "paused") statusText = t("message.dictation.paused");
  else if (phase === "processing") statusText = t("message.dictation.processing");
  else if (phase === "failed") {
    statusText = errorText
      ? t("message.dictation.failed", { error: errorText })
      : t("message.dictation.failedRetry");
  } else if (!transcript) statusText = t("message.dictation.listening");

  return (
    <View style={panelStyles.container} testID="composer-dictation-panel">
      {transcript ? (
        <Text style={panelStyles.transcript} testID="composer-dictation-transcript">
          {transcript}
        </Text>
      ) : null}
      {statusText ? (
        <View style={panelStyles.statusRow}>
          {phase === "processing" ? (
            <LoadingSpinner size="small" color={theme.colors.foregroundMuted} />
          ) : null}
          <Text
            style={panelStyles.statusText}
            accessibilityRole={phase === "failed" ? "alert" : undefined}
            accessibilityLiveRegion="polite"
            testID="composer-dictation-status"
          >
            {statusText}
          </Text>
        </View>
      ) : null}
      {view.canRetry ? (
        <View style={panelStyles.statusRow}>
          <Pressable
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel={t("message.dictation.retry")}
            style={panelStyles.actionButton}
            testID="composer-dictation-retry"
          >
            <RefreshCcw size={theme.iconSize.sm} color={theme.colors.foreground} />
            <Text style={panelStyles.actionText}>{t("message.dictation.retry")}</Text>
          </Pressable>
          <Pressable
            onPress={onDiscard}
            accessibilityRole="button"
            accessibilityLabel={t("message.dictation.cancel")}
            style={panelStyles.actionButton}
            testID="composer-dictation-discard"
          >
            <X size={theme.iconSize.sm} color={theme.colors.foreground} />
            <Text style={panelStyles.actionText}>{t("message.dictation.cancel")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const waveformStyles = StyleSheet.create(() => ({
  container: {
    flex: 1,
    minWidth: 0,
    height: WAVEFORM_DOT + WAVEFORM_MAX_BAR,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
    overflow: "hidden",
  },
  dot: {
    width: WAVEFORM_DOT,
    borderRadius: WAVEFORM_DOT,
  },
}));

const panelStyles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[2],
  },
  transcript: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    ...(isWeb ? { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const } : null),
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  statusText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  actionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  actionText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
