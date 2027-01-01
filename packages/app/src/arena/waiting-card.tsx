import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { COMPOSER_CORNER_RADIUS } from "@/composer/input/toolbar-rails";
import { tint } from "@/styles/tint";

interface ThreadReading {
  /** The pointer is on the thread outside the card, where someone reads what led to the question. */
  reading: boolean;
  setOnCard: (onCard: boolean) => void;
}

const ThreadReadingContext = createContext<ThreadReading>({
  reading: false,
  setOnCard: () => undefined,
});

/** A side's thread, which fades above its waiting card until someone points at it to read it. */
export function WaitingThread({
  style,
  children,
}: {
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const [onThread, setOnThread] = useState(false);
  const [onCard, setOnCard] = useState(false);
  const handlePointerEnter = useCallback(() => setOnThread(true), []);
  const handlePointerLeave = useCallback(() => setOnThread(false), []);
  const reading = onThread && !onCard;
  const value = useMemo(() => ({ reading, setOnCard }), [reading]);
  return (
    <View style={style} onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <ThreadReadingContext.Provider value={value}>{children}</ThreadReadingContext.Provider>
    </View>
  );
}

/**
 * The card a side stops on until the user answers its question or permission request. It stands
 * out by depth rather than colour, since every hue in a battle already names something: it is
 * raised like the composer, and the thread before it fades.
 */
export function WaitingCard({
  fadesThread,
  testID,
  children,
}: {
  /** Off for a second card waiting in the same thread, which would fade the first. */
  fadesThread: boolean;
  testID?: string;
  children: ReactNode;
}) {
  const { reading, setOnCard } = useContext(ThreadReadingContext);
  const handlePointerEnter = useCallback(() => setOnCard(true), [setOnCard]);
  const handlePointerLeave = useCallback(() => setOnCard(false), [setOnCard]);
  return (
    <View
      style={[styles.card, fadesThread && !reading ? styles.threadFaded : styles.threadShown]}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      testID={testID}
    >
      {children}
    </View>
  );
}

// Past the pane's height, and cut off by the pane's own scroll area.
const FADE_SPREAD = 4000;

const styles = StyleSheet.create((theme) => {
  const { shadowColor, shadowOffset, shadowRadius } = theme.shadow.sm;
  const raised = `0px ${shadowOffset.height}px ${shadowRadius}px ${shadowColor}`;
  // The fade is the card's own shadow in the pane's colour. It covers what comes before the card
  // in the thread and nothing after it, and the text under it stays selectable.
  const fade = (percent: number) =>
    `${raised}, 0px 0px 0px ${FADE_SPREAD}px ${tint(theme.colors.surface0, percent)}`;
  return {
    card: {
      padding: theme.spacing[3],
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.borderAccent,
      borderRadius: COMPOSER_CORNER_RADIUS,
      backgroundColor: theme.colors.surface1,
      transitionProperty: "box-shadow",
      transitionDuration: "200ms",
    },
    threadFaded: {
      boxShadow: fade(55),
    },
    threadShown: {
      boxShadow: fade(0),
    },
  };
});
