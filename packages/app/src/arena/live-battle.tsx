import { ArenaBattleView } from "./battle-view";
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
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  startingPrompt?: StartingArenaBattle;
  ruled: boolean;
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
    />
  );
}
