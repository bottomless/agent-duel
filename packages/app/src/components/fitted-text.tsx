import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View, type LayoutChangeEvent, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";

let measuringContext: CanvasRenderingContext2D | null | undefined;

function textWidth(node: HTMLElement, text: string): number {
  measuringContext ??= document.createElement("canvas").getContext("2d");
  if (!measuringContext) return 0;
  const style = getComputedStyle(node);
  measuringContext.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return measuringContext.measureText(text).width;
}

/**
 * One line of text that shows the longest of `forms` that fits the space it is given, so a
 * shortened form is a real one (a path with folders folded into "…") instead of a clipped one. It
 * takes all the room its row leaves and measures with the page's own font, so it is for the
 * desktop and browser builds; elsewhere it shows the first form, clipped at the end if it must be.
 * The last form shows when none fit.
 */
export function FittedText({
  forms,
  style,
  testID,
}: {
  /** Longest first. */
  forms: readonly string[];
  style: StyleProp<TextStyle>;
  testID?: string;
}) {
  const textRef = useRef<Text>(null);
  const widthRef = useRef(0);
  const [shown, setShown] = useState(0);
  const fit = useCallback(() => {
    if (!isWeb) return;
    const node: unknown = textRef.current;
    if (!(node instanceof HTMLElement) || widthRef.current <= 0) return;
    // The text's own margin sits inside the measured room.
    const room = widthRef.current - (Number.parseFloat(getComputedStyle(node).marginLeft) || 0);
    const index = forms.findIndex((form) => textWidth(node, form) <= room);
    setShown(index < 0 ? forms.length - 1 : index);
  }, [forms]);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      widthRef.current = event.nativeEvent.layout.width;
      fit();
    },
    [fit],
  );
  useEffect(() => {
    fit();
  }, [fit]);
  return (
    <View style={styles.room} onLayout={handleLayout}>
      <Text ref={textRef} style={style} numberOfLines={1} testID={testID}>
        {forms[Math.min(shown, forms.length - 1)]}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // All the row has left, whatever the text's length, so the measured room is the real room.
  room: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
});
