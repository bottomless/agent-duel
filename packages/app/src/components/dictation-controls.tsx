import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
} from "react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { X, RefreshCcw } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { isWeb } from "@/constants/platform";
import {
  dictationSeparator,
  pushWaveformLevel,
  resolveWaveformDotCount,
  resolveWaveformLevel,
  type DictationComposerView,
} from "@/composer/input/state";

const MutedSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
  size: theme.iconSize.sm,
}));

const WAVEFORM_TICK_MS = 70;
const WAVEFORM_DOT = 3;
const WAVEFORM_MAX_BAR = 18;
const WAVEFORM_COMPACT_WIDTH = 112;

/**
 * Dotted waveform shown in the toolbar while dictating. It takes the room the agent controls
 * leave, from the X to the mic. Each dot is a recent input level, newest on the right.
 * Without a level, while paused, or with reduced motion, it rests as static dots.
 *
 * `compact` is a short meter against the mic, for a toolbar that still holds a control. It is
 * small enough to follow the voice with reduced motion too, where it is the only sign that the
 * microphone hears anything.
 */
export function DictationWaveform({
  volume,
  live,
  reducedMotion,
  compact = false,
}: {
  volume: number;
  /** Levels are only sampled while the microphone is recording. */
  live: boolean;
  reducedMotion: boolean;
  compact?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const count = resolveWaveformDotCount(width);
  const animated = live && (compact || !reducedMotion);

  useEffect(() => {
    if (!animated || count === 0) {
      setLevels([]);
      return;
    }
    const id = setInterval(() => {
      setLevels((previous) =>
        pushWaveformLevel(previous, resolveWaveformLevel(volumeRef.current), count),
      );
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
      style={[waveformStyles.container, compact && waveformStyles.compact]}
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
            dot.level > 0 && waveformStyles.bar,
            { height: WAVEFORM_DOT + Math.round(dot.level * WAVEFORM_MAX_BAR) },
          ]}
        />
      ))}
    </View>
  );
}

/** Takes the waveform's place once the microphone has stopped. */
export function DictationTranscribingStatus() {
  const { t } = useTranslation();
  return (
    <View style={waveformStyles.transcribing}>
      <MutedSpinner />
      <Text
        style={waveformStyles.transcribingText}
        numberOfLines={1}
        accessibilityLiveRegion="polite"
        testID="composer-dictation-status"
      >
        {t("message.dictation.processing")}
      </Text>
    </View>
  );
}

/**
 * X that takes the plus button's place while dictating: throws the take away without inserting
 * anything. It stays in place, disabled, while the take is transcribed.
 */
export function DictationCancelButton({
  onPress,
  disabled,
  style,
  iconSize,
}: {
  onPress: () => void;
  disabled: boolean;
  style: React.ComponentProps<typeof Pressable>["style"];
  iconSize: number;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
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
 * The draft with the spoken words after it, in the input's own type, so they stand where the
 * transcript will land. Grows as far as its parent lets it, then follows the newest words.
 */
export function DictationDraft({
  draft,
  view,
  textStyle,
}: {
  draft: string;
  view: Pick<DictationComposerView, "phase" | "transcript">;
  textStyle: StyleProp<TextStyle>;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<ScrollView>(null);
  const showNewestWords = useCallback(() => {
    scrollRef.current?.scrollToEnd({ animated: false });
  }, []);
  const isListening = !view.transcript && view.phase === "recording";
  const spoken = isListening ? t("message.dictation.listening") : view.transcript;
  return (
    <ScrollView
      ref={scrollRef}
      style={draftStyles.container}
      onLayout={showNewestWords}
      onContentSizeChange={showNewestWords}
      testID="composer-dictation-draft"
    >
      <Text style={textStyle}>
        {draft}
        {spoken ? dictationSeparator(draft) : null}
        {spoken ? (
          <Text
            style={draftStyles.spoken}
            accessibilityLiveRegion={isListening ? "polite" : undefined}
            testID={isListening ? "composer-dictation-status" : "composer-dictation-transcript"}
          >
            {spoken}
          </Text>
        ) : null}
      </Text>
    </ScrollView>
  );
}

/** What stands under the text: why the words are not coming, and a failed take's way out. */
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
  else if (phase === "failed") {
    statusText = errorText
      ? t("message.dictation.failed", { error: errorText })
      : t("message.dictation.failedRetry");
  }
  // A failed take gives the input back, so its words can no longer stand in it.
  const failedTranscript = phase === "failed" ? transcript : "";
  if (!statusText) return null;

  return (
    <View style={panelStyles.container} testID="composer-dictation-panel">
      {failedTranscript ? (
        <Text style={panelStyles.transcript} testID="composer-dictation-transcript">
          {failedTranscript}
        </Text>
      ) : null}
      <View style={panelStyles.statusRow}>
        <Text
          style={panelStyles.statusText}
          accessibilityRole={phase === "failed" ? "alert" : undefined}
          accessibilityLiveRegion="polite"
          testID="composer-dictation-status"
        >
          {statusText}
        </Text>
      </View>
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

const waveformStyles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minWidth: 0,
    marginRight: theme.spacing[2],
    height: WAVEFORM_DOT + WAVEFORM_MAX_BAR,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
    overflow: "hidden",
  },
  compact: {
    flexGrow: 0,
    flexShrink: 1,
    flexBasis: WAVEFORM_COMPACT_WIDTH,
    marginLeft: "auto",
  },
  dot: {
    width: WAVEFORM_DOT,
    borderRadius: WAVEFORM_DOT,
    backgroundColor: theme.colors.foregroundMuted,
    opacity: 0.5,
  },
  bar: {
    backgroundColor: theme.colors.foreground,
    opacity: 1,
  },
  transcribing: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    gap: theme.spacing[2],
    marginLeft: "auto",
    marginRight: theme.spacing[2],
  },
  transcribingText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
}));

const draftStyles = StyleSheet.create((theme) => ({
  container: {
    flexGrow: 0,
    flexShrink: 1,
  },
  spoken: {
    color: theme.colors.foregroundMuted,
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
