import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { battleReviewPhase } from "./comparison-visibility";

export function canChatWithSummarizer(snapshot: ArenaSnapshot | undefined): boolean {
  if (!snapshot?.turn) return false;
  const a = snapshot.runs.find((run) => run.side === "a");
  const b = snapshot.runs.find((run) => run.side === "b");
  if (!a || !b) return false;
  if ([a, b].some((run) => run.runState === "complete" && !run.finalCommit)) return false;
  return battleReviewPhase(snapshot.turn, a, b).kind === "full";
}

export function summarizerPanelTarget(
  agentId: string | null,
  snapshot: ArenaSnapshot | undefined,
): Extract<WorkspaceTabTarget, { kind: "arena_summary" }> | undefined {
  if (!agentId || !snapshot?.turn || !canChatWithSummarizer(snapshot)) return undefined;
  return { kind: "arena_summary", agentId, turnId: snapshot.turn.id };
}

export function summaryPanelRevision(snapshot: ArenaSnapshot): string {
  return JSON.stringify([
    snapshot.runs.map((run) => [run.side, run.finalCommit]),
    snapshot.comparison?.output,
  ]);
}
