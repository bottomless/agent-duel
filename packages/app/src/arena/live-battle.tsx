import { ArenaBattleView } from "./battle-view";
import type { QueuedArenaSteer } from "./steering";
import { useArenaStream } from "./use-arena-stream";
import type { StartingArenaBattle } from "./use-arena-session";

/**
 * The chat's live battle, which reads the whole snapshot itself. The chat around it reads the
 * control view (`useArenaSessionControl`) and hands the stream this element unchanged, so a
 * packet from a running contestant draws the battle and leaves the chat's other rows alone.
 */
export function ArenaLiveBattle({
  serverId,
  workspaceId,
  agentId,
  startingPrompt,
  ruled,
  onEditQueuedSteer,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  startingPrompt?: StartingArenaBattle;
  ruled: boolean;
  /** Takes a queued steer out of its side's queue so its text and attachments can return to the composer. */
  onEditQueuedSteer: (message: QueuedArenaSteer) => void;
}) {
  const { data: snapshot } = useArenaStream(serverId, agentId);
  if (!snapshot) return null;
  return (
    <ArenaBattleView
      serverId={serverId}
      workspaceId={workspaceId}
      agentId={agentId}
      snapshot={snapshot}
      {...(startingPrompt ? { startingPrompt } : {})}
      ruled={ruled}
      onEditQueuedSteer={onEditQueuedSteer}
    />
  );
}
