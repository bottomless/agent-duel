import { memo, useMemo } from "react";
import { Text, View, type TextStyle, type ViewStyle } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { type IndicatorLoop, useIndicatorLoop } from "@/components/indicator-motion/loop.web";
import { type LabelShimmerProps, getShimmerDurationMs, getTextSweep } from "./sweep";

export { useLabelMeasurements } from "./measurements";

const BAND_GRADIENT =
  "linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0.45) 24%, #ffffff 40%, #ffffff 60%, rgba(255, 255, 255, 0.45) 76%, rgba(255, 255, 255, 0) 100%)";

// Solid white text. Filling the glyphs through a clipped background instead of colouring them keeps
// the rasteriser on the path the highlight has always been drawn with; plain white text is drawn
// measurably heavier.
const WHITE_TEXT = {
  opacity: 1,
  color: "transparent",
  WebkitTextFillColor: "transparent",
  backgroundColor: "#ffffff",
  backgroundClip: "text",
  WebkitBackgroundClip: "text",
} as TextStyle;

const FILL: ViewStyle = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 };

// React Native's style types do not know the CSS mask properties.
const overlayStyle: ViewStyle = { ...FILL, overflow: "hidden" };
// The window: the row, cut down by a mask to a band with soft edges.
const bandBaseStyle = {
  ...FILL,
  maskImage: BAND_GRADIENT,
  WebkitMaskImage: BAND_GRADIENT,
  maskRepeat: "no-repeat",
  WebkitMaskRepeat: "no-repeat",
} as ViewStyle;
// The white text seen through the window, laid out exactly over the label.
const textStyle: ViewStyle = { ...FILL, flexDirection: "row", alignItems: "center" };
const spacerStyle: ViewStyle = { flex: 1 };

// The overlay repeats the row's text to paint the highlight over it. It draws that text from a data
// attribute through `::before`, so the page text, find in page and screen readers see the row once.
// A static rule: no `@keyframes`, so nothing here wakes the main thread (`loop.web.ts`).
const SHIMMER_TEXT_STYLE_ID = "paseo-label-shimmer-text";
const SHIMMER_TEXT_CSS =
  "[data-paseo-shimmer-text]::before { content: attr(data-paseo-shimmer-text); }";

function ensureShimmerTextRule() {
  if (typeof document === "undefined" || document.getElementById(SHIMMER_TEXT_STYLE_ID)) {
    return;
  }
  const styleElement = document.createElement("style");
  styleElement.id = SHIMMER_TEXT_STYLE_ID;
  styleElement.textContent = SHIMMER_TEXT_CSS;
  document.head.appendChild(styleElement);
}

function slide(fromX: number, toX: number, durationMs: number): IndicatorLoop {
  return {
    keyframes: [{ transform: `translateX(${fromX}px)` }, { transform: `translateX(${toX}px)` }],
    durationMs,
    phase: "own",
  };
}

/**
 * Web label shimmer. The window slides across the row while the text seen through it slides back by
 * the same amount, and so stays where it is. Both are `transform` loops, so the browser's
 * compositor moves two layers it has already painted; see `loop.web.ts`. Animating the highlight as
 * a text-clipped background instead repaints the text on the main thread every frame.
 */
export const LabelShimmer = memo(function LabelShimmer({
  label,
  secondaryLabel,
  labelStyle,
  secondaryLabelStyle,
  measurements,
}: LabelShimmerProps) {
  const { labelSpan, secondarySpan } = measurements;
  const moving = useIndicatorMotion();
  const durationMs = getShimmerDurationMs(label, secondaryLabel);
  const sweep = getTextSweep({ labelSpan, secondarySpan: secondaryLabel ? secondarySpan : null });

  // Both loops change together, so they restart together and stay exactly opposed.
  const bandLoop = useMemo(
    () => (moving ? slide(sweep.fromX, sweep.toX, durationMs) : null),
    [durationMs, moving, sweep.fromX, sweep.toX],
  );
  const textLoop = useMemo(
    () => (moving ? slide(-sweep.fromX, -sweep.toX, durationMs) : null),
    [durationMs, moving, sweep.fromX, sweep.toX],
  );
  const bandRef = useIndicatorLoop(bandLoop);
  const textRef = useIndicatorLoop(textLoop);

  const bandStyle = useMemo(
    () => [
      bandBaseStyle,
      {
        maskSize: `${sweep.peakWidth}px 100%`,
        WebkitMaskSize: `${sweep.peakWidth}px 100%`,
      } as ViewStyle,
    ],
    [sweep.peakWidth],
  );
  const labelTextStyle = useMemo(() => [labelStyle, WHITE_TEXT], [labelStyle]);
  const secondaryTextStyle = useMemo(
    () => [secondaryLabelStyle, WHITE_TEXT],
    [secondaryLabelStyle],
  );
  const labelDataSet = useMemo(() => ({ paseoShimmerText: label }), [label]);
  const secondaryDataSet = useMemo(() => ({ paseoShimmerText: secondaryLabel }), [secondaryLabel]);

  if (!moving) {
    return null;
  }
  ensureShimmerTextRule();

  return (
    <View style={overlayStyle} pointerEvents="none" aria-hidden testID="label-shimmer">
      <View ref={bandRef} style={bandStyle}>
        <View ref={textRef} style={textStyle}>
          <Text style={labelTextStyle} numberOfLines={1} dataSet={labelDataSet} />
          {secondaryLabel ? (
            <Text style={secondaryTextStyle} numberOfLines={1} dataSet={secondaryDataSet} />
          ) : (
            <View style={spacerStyle} />
          )}
        </View>
      </View>
    </View>
  );
});
