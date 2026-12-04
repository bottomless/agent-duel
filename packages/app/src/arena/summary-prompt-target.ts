import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { choiceDialog } from "@/utils/confirm-dialog";
import { canChatWithSummarizer, summaryPanelRevision } from "./summary-panel";

interface SummaryPromptTarget {
  turnId: string;
  revision: string;
}

interface CurrentBattle {
  readCurrent: () => Promise<ArenaSnapshot>;
  isStarting: () => boolean;
}

export function isStaleSummary(
  turnId: string,
  current: ArenaSnapshot | undefined,
  starting: boolean,
): boolean {
  return starting || Boolean(current?.turn && current.turn.id !== turnId);
}

export async function currentSummaryPromptTarget({
  readCurrent,
  isStarting,
}: CurrentBattle): Promise<SummaryPromptTarget | null> {
  const current = await readCurrent();
  if (isStarting() || !current.turn || !canChatWithSummarizer(current)) {
    await choiceDialog({
      title: "Current summarizer isn't ready",
      message:
        "You can start this chat once both agents finish or stop and their results are saved. Your prompt hasn't been sent.",
      choices: [{ id: "okay", label: "Okay" }],
    });
    return null;
  }
  return { turnId: current.turn.id, revision: summaryPanelRevision(current) };
}

export async function resolveSummaryPromptTarget({
  original,
  ...currentBattle
}: CurrentBattle & { original: SummaryPromptTarget }): Promise<SummaryPromptTarget | null> {
  const current = await currentBattle.readCurrent();
  if (!isStaleSummary(original.turnId, current, currentBattle.isStarting())) return original;
  const choice = await choiceDialog({
    title: "This chat is about a stale battle",
    message:
      "A newer battle has started. Send your prompt to this battle's summarizer, or start a chat with the current battle's summarizer.",
    choices: [
      { id: "current", label: "Start chat with current summarizer" },
      { id: "stale", label: "Chat with stale battle summarizer" },
    ],
  });
  if (choice === "stale") return original;
  if (choice !== "current") return null;
  // A battle can finish or another can start while the dialog is open.
  return currentSummaryPromptTarget(currentBattle);
}
