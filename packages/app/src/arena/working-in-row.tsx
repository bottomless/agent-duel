import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { Copy, Folder } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import { ExpandableBadge } from "@/components/message";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ICON_SIZE } from "@/styles/theme";
import { useArenaWorktreeActions } from "./worktree-menu";
import { arenaWorkingInPathForms } from "./working-in";

/**
 * A side's first line until the vote: the folder it works in, which is where its files are while
 * the battle runs. Users asked the agents for this path before and after voting; the row answers it
 * in the thread they are reading. The button copies the full path.
 */
export function ArenaWorkingInRow({
  serverId,
  workspaceId,
  agentId,
  side,
  worktree,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  side: ArenaSide;
  worktree: string;
}) {
  const { t } = useTranslation();
  const { copyPath } = useArenaWorktreeActions({ serverId, workspaceId, agentId, side, worktree });
  const label = t("arena.copyPath");
  // The trigger is the button itself, as the message copy button does, so hover and press stay on
  // one element.
  const trailing = useMemo(
    () => (
      <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger
          onPress={copyPath}
          style={styles.copyButton}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID={`arena-working-in-copy-${side}`}
        >
          {({ hovered }) => (
            <Copy
              size={ICON_SIZE.sm}
              color={hovered ? styles.iconHovered.color : styles.icon.color}
            />
          )}
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>{label}</Text>
        </TooltipContent>
      </Tooltip>
    ),
    [copyPath, label, side],
  );
  const pathForms = useMemo(() => arenaWorkingInPathForms(worktree), [worktree]);
  return (
    <ExpandableBadge
      label={t("arena.workingIn")}
      secondaryLabel={pathForms?.[0]}
      secondaryLabelForms={pathForms}
      icon={Folder}
      isExpanded={false}
      disableOuterSpacing
      compactLabel
      flushRow
      trailing={trailing}
      testID={`arena-working-in-${side}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  // Placed as the badge's own open-file button is, so the row's end lines up with the pane's text.
  copyButton: {
    flexShrink: 0,
    marginRight: theme.spacing[2],
    marginLeft: theme.spacing[1],
    padding: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  icon: {
    color: theme.colors.foregroundMuted,
  },
  iconHovered: {
    color: theme.colors.foreground,
  },
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
