import { useTranslation } from "react-i18next";
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaRun, ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import { DiffStat } from "@/components/diff-stat";
import { LiveElapsed } from "@/components/message";
import { formatDuration } from "@/utils/time";
import {
  arenaRunClock,
  arenaRunElapsedMs,
  arenaRunFilesLabel,
  arenaRunStatusLabel,
  arenaRunSleptMs,
  arenaRunWaitingReason,
  type ArenaRunClock,
} from "./run-stats";
import { getArenaSleeps, subscribeArenaSleeps } from "./run-sleep";
import { PressHighlight } from "@/components/ui/press-highlight";

// Stall detection only has to notice a run going quiet, not count seconds.
const STALL_CHECK_INTERVAL_MS = 10_000;

// DiffStat is a fixed 20px row, taller than a line of sm text. Every state of
// the line reserves that height so the pane header does not grow when one side
// finishes and its stat appears while the other side is still working.
export const ARENA_RUN_META_HEIGHT = 20;

function subscribeNothing(): () => void {
  return () => {};
}

/**
 * One contestant's status line: state, time worked, and the size of its
 * change once it has settled.
 *
 * Owns its own clock so the ticking stays in this leaf. The pane header and
 * the decision bar both render it, and neither re-renders on a tick.
 *
 * The size of the change is the way into the change itself: where the worktree
 * is still there to browse, `onOpenChanges` makes it the control that opens it.
 * Sites that report a finished battle leave it out -- those worktrees are gone.
 */
export const ArenaRunMeta = memo(function ArenaRunMeta({
  run,
  side,
  active,
  onOpenChanges,
  showChangeSize = true,
}: {
  run: ArenaRun;
  side: ArenaSide;
  active: boolean;
  onOpenChanges?: () => void;
  /**
   * The battle's own pane heading shows state and time only; the size of each change is read in
   * the review's Changes tab, beside the other side's.
   */
  showChangeSize?: boolean;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  const isPending = run.runState === "pending";
  // Sleeps are recorded app-wide, so they survive a remount and a hidden panel.
  const sleeps = useSyncExternalStore(
    isPending ? subscribeArenaSleeps : subscribeNothing,
    getArenaSleeps,
  );
  useEffect(() => {
    if (!isPending || !active) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), STALL_CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [active, isPending]);
  const clock = useMemo(() => {
    if (!isPending) return null;
    return arenaRunClock({
      startedAt: run.startedAt,
      priorDurationMs: run.priorDurationMs,
      userWaits: run.userWaits,
    });
  }, [isPending, run.startedAt, run.priorDurationMs, run.userWaits]);
  // The clock leaves out what the engine recorded, so a sleep it recorded is already out.
  const sleptMs = clock
    ? arenaRunSleptMs(run, sleeps, clock.heldAt ?? Number.POSITIVE_INFINITY)
    : 0;
  const liveStartMs = clock?.heldAt === null ? clock.startedAt + sleptMs : null;
  const liveStartedAt = useMemo(
    () => (liveStartMs === null ? null : new Date(liveStartMs)),
    [liveStartMs],
  );
  const fixedMs = fixedElapsedMs(run, clock, now, sleptMs);
  const filesLabel = arenaRunFilesLabel(run.diff);
  const waiting = arenaRunWaitingReason(run) !== null || run.waitingForFile !== undefined;
  return (
    <View style={styles.row} testID={`arena-run-meta-${side}`}>
      <Text style={waiting ? styles.textWaiting : styles.text}>
        {arenaRunStatusLabel(run, now)}
      </Text>
      {liveStartedAt ? (
        <>
          <Text style={styles.text}>·</Text>
          <LiveElapsed
            startedAt={liveStartedAt}
            active={active}
            style={styles.elapsed}
            testID={`arena-run-elapsed-${side}`}
          />
        </>
      ) : null}
      {fixedMs !== null ? (
        <>
          <Text style={styles.text}>·</Text>
          <Text style={styles.elapsed} testID={`arena-run-elapsed-${side}`}>
            {formatDuration(fixedMs)}
          </Text>
        </>
      ) : null}
      {showChangeSize && run.diff && run.diff.files === 0 ? (
        <>
          <Text style={styles.text}>·</Text>
          <Text style={styles.text} testID={`arena-run-diff-${side}`}>
            {t("arena.noChanges")}
          </Text>
        </>
      ) : null}
      {showChangeSize && run.diff && run.diff.files > 0 ? (
        <>
          <Text style={styles.text}>·</Text>
          <RunDiffStat
            additions={run.diff.additions}
            deletions={run.diff.deletions}
            filesLabel={filesLabel}
            side={side}
            onOpenChanges={onOpenChanges}
          />
        </>
      ) : null}
    </View>
  );
});

/**
 * The time to show as it stands: a held clock's while the run waits for the
 * user, or a settled run's. Null while the clock ticks.
 */
function fixedElapsedMs(
  run: ArenaRun,
  clock: ArenaRunClock | null,
  now: number,
  sleptMs: number,
): number | null {
  if (clock === null) return arenaRunElapsedMs(run, now);
  if (clock.heldAt === null) return null;
  return Math.max(0, clock.heldAt - clock.startedAt - sleptMs);
}

/** The change's size, and where the worktree is live, the way into it. */
function RunDiffStat({
  additions,
  deletions,
  filesLabel,
  side,
  onOpenChanges,
}: {
  additions: number;
  deletions: number;
  filesLabel: string | null;
  side: ArenaSide;
  onOpenChanges?: () => void;
}) {
  const { t } = useTranslation();

  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const stat = (
    <>
      <DiffStat additions={additions} deletions={deletions} testID={`arena-run-diff-${side}`} />
      {filesLabel ? (
        <>
          <Text style={styles.text}>·</Text>
          <Text style={styles.text}>{filesLabel}</Text>
        </>
      ) : null}
    </>
  );
  if (!onOpenChanges) {
    return <View style={styles.stat}>{stat}</View>;
  }
  return (
    <View onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <PressHighlight
        onPress={onOpenChanges}
        style={[styles.stat, styles.statPressable, hovered && styles.statHovered]}
        accessibilityRole="button"
        accessibilityLabel={t("arena.agentChanges", { side: side.toUpperCase() })}
        testID={`arena-run-diff-open-${side}`}
      >
        {stat}
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[1],
    minWidth: 0,
    minHeight: ARENA_RUN_META_HEIGHT,
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  textWaiting: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  stat: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  // The padding is there whether or not the row is hovered, so the line does not
  // move under the cursor the moment the highlight appears.
  statPressable: {
    marginHorizontal: -theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  statHovered: {
    backgroundColor: theme.colors.surface2,
  },
  elapsed: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontVariant: ["tabular-nums"],
  },
}));
