import { useEffect, useState } from "react";
import { initialLoopbackHistoryState, stepLoopbackHistory } from "./loopback-history";
import { ArenaLoopbackRequiredError } from "./loopback-required";
import { useArenaSessionUpdatedAt, useArenaStreamConnection } from "./use-arena-stream";

/**
 * Whether the chat hides its history banner because the battle stream already shows the loopback
 * refusal. Fetches history again once the stream answers with a snapshot.
 */
export function useArenaLoopbackHidesHistoryError(input: {
  serverId: string;
  agentId: string | undefined;
  historyFailed: boolean;
  retryHistory: () => void;
}): boolean {
  const { serverId, agentId, historyFailed, retryHistory } = input;
  const { error } = useArenaStreamConnection(serverId, agentId ?? "");
  const [state, setState] = useState(initialLoopbackHistoryState);
  const refused = error instanceof ArenaLoopbackRequiredError;
  // Only a refusal, and the wait for the snapshot after it, read when the stream published.
  const dataUpdatedAt = useArenaSessionUpdatedAt(
    serverId,
    agentId ?? "",
    refused || state.refusedAt !== null,
  );
  const step = stepLoopbackHistory(state, {
    refused,
    streamFailed: error !== null && !refused,
    dataUpdatedAt,
    historyFailed,
  });
  const nextRefusedAt = step.state.refusedAt;
  useEffect(() => {
    if (nextRefusedAt !== state.refusedAt) setState({ refusedAt: nextRefusedAt });
    if (step.retryHistory) retryHistory();
  }, [nextRefusedAt, state.refusedAt, step.retryHistory, retryHistory]);
  return step.hideHistoryError;
}
