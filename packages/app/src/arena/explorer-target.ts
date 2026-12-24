import { i18n } from "@/i18n/i18next";
import type { ArenaSide, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

/** A contestant worktree the explorer can browse while the battle owns it. */
export interface ArenaExplorerTarget {
  side: ArenaSide;
  worktree: string;
  /**
   * The commit the turn started from. The worktree carries the developer's branch name and the
   * contestant commits onto it, so its own base branch is its HEAD: diff against this instead.
   */
  baseCommit: string;
  /** `baseCommit` is a snapshot of the developer's uncommitted work on top of the worktree's HEAD. */
  baseIsSnapshot: boolean;
}

const OPTION_ID_PREFIX = "arena-agent:";

// Contestant worktrees appear when the turn reaches `worktrees_ready` and are
// removed by cleanup on the way to `complete`/`discarded`. The states in between
// are exactly the window where the directories are on disk — including the failed
// ones, which is when looking inside them is most useful.
const WORKTREES_ON_DISK_STATES: ReadonlySet<string> = new Set([
  "worktrees_ready",
  "running",
  "early_selected",
  "finalizing",
  "awaiting_vote",
  "applying",
  "canonicalizing",
  "stopping",
  "awaiting_stop_resolution",
  "finalization_failed",
  "application_failed",
  "canonicalization_failed",
  "interrupted_recovery",
]);

const SIDES: readonly ArenaSide[] = ["a", "b"];

export function arenaExplorerOptionId(side: ArenaSide): string {
  return `${OPTION_ID_PREFIX}${side}`;
}

export function parseArenaExplorerOptionId(optionId: string): ArenaSide | null {
  return SIDES.find((side) => arenaExplorerOptionId(side) === optionId) ?? null;
}

export function arenaExplorerOptionLabel(side: ArenaSide): string {
  return i18n.t("arena.currentAgent", { side: side.toUpperCase() });
}

export function selectArenaExplorerTargets(
  snapshot: ArenaSnapshot | undefined,
): ArenaExplorerTarget[] {
  const turn = snapshot?.turn;
  if (!snapshot || !turn || !WORKTREES_ON_DISK_STATES.has(turn.state)) {
    return [];
  }
  return SIDES.flatMap((side) => {
    const worktree = snapshot.runs.find((run) => run.side === side)?.worktree.trim();
    const baseIsSnapshot = turn.startedWithUncommittedWork === true;
    return worktree ? [{ side, worktree, baseCommit: turn.baseSHA, baseIsSnapshot }] : [];
  });
}

export function resolveArenaExplorerTarget(
  targets: readonly ArenaExplorerTarget[],
  side: ArenaSide | null,
): ArenaExplorerTarget | null {
  return side === null ? null : (targets.find((target) => target.side === side) ?? null);
}
