import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { markdownCopyImageSourcesDataSet } from "@/assistant-selection-copy/markup";
import { isWeb } from "@/constants/platform";
import { density } from "@/styles/density";

const imageSourcesDataSets = new WeakMap<
  Record<string, string>,
  { paseoMarkdownImageSources: string }
>();

function imageSourcesDataSet(sources: Record<string, string>) {
  let dataSet = imageSourcesDataSets.get(sources);
  if (!dataSet) {
    dataSet = markdownCopyImageSourcesDataSet(sources);
    imageSourcesDataSets.set(sources, dataSet);
  }
  return dataSet;
}

/** Stacks Markdown blocks rendered as separate views with the same gap the text puts between its blocks. */
export function MarkdownBlockStack({
  imageSources,
  children,
}: {
  imageSources?: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <View
      style={styles.stack}
      dataSet={isWeb && imageSources ? imageSourcesDataSet(imageSources) : undefined}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: density.blockGap },
});
