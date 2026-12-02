import { useTranslation } from "react-i18next";
import { useCallback, useRef } from "react";
import { View } from "react-native";
import { useHoldStreamPosition } from "@/agent-stream/hold-position";
import { isWeb } from "@/constants/platform";
import {
  diffLayoutOptions,
  useArenaDiffLayout,
  useArenaDiffLayoutStore,
  type ArenaDiffLayout,
} from "./diff-layout";
import { ArenaSegmentedSwitch } from "./segmented-switch";

/**
 * The one control over how a chat's diffs are laid out: A beside B, or one
 * column. The width picks until the reader does; the choice holds for the chat.
 * A switch can change the open diffs' height by thousands of pixels, so the
 * control holds its place on screen rather than letting the chat follow its end.
 */
export function DiffLayoutControl({ agentId, width }: { agentId: string; width: number | null }) {
  const { t } = useTranslation();
  const layout = useArenaDiffLayout(agentId, width);
  const setLayout = useArenaDiffLayoutStore((state) => state.setLayout);
  const holdStreamPosition = useHoldStreamPosition();
  const ref = useRef<View>(null);
  const onChange = useCallback(
    (next: ArenaDiffLayout) => {
      const node = ref.current;
      if (isWeb && node instanceof HTMLElement) holdStreamPosition?.(node);
      setLayout(agentId, next);
    },
    [agentId, holdStreamPosition, setLayout],
  );
  return (
    <View ref={ref} collapsable={false}>
      <ArenaSegmentedSwitch
        options={diffLayoutOptions(t)}
        value={layout}
        onChange={onChange}
        role="radiogroup"
        size="xs"
        testID="arena-diff-layout"
      />
    </View>
  );
}
