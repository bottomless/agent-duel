import type { ArenaHistoryItem } from "@getpaseo/protocol/arena/rpc-schemas";
import type { UserComposerAttachment } from "@/attachments/types";
import { useDraftStore } from "@/stores/draft-store";

type ReplyTurn = Pick<ArenaHistoryItem, "id" | "index" | "state" | "unansweredReplies">;
const chatPrefix = (draftKey: string) => `battle-reply:${JSON.stringify(draftKey)}:`;
const turnPrefix = (draftKey: string, turn: Pick<ReplyTurn, "id" | "index">) =>
  `${chatPrefix(draftKey)}${turn.index}:${JSON.stringify(turn.id)}:`;

/** The engine keeps the words and receipt. The sending device owns the original chips. */
export function rememberReplyAttachments(
  draftKey: string,
  turn: Pick<ReplyTurn, "id" | "index">,
  replyID: string,
  attachments: UserComposerAttachment[],
) {
  const key = turnPrefix(draftKey, turn) + replyID;
  const store = useDraftStore.getState();
  if (attachments.length) store.saveDraftInput({ draftKey: key, draft: { text: "", attachments } });
  return () => {
    if (attachments.length) store.clearDraftInput({ draftKey: key });
  };
}

export function recoverBattleReplyDrafts(
  draftKey: string,
  history: readonly ReplyTurn[],
  current?: ReplyTurn,
  hasQueuedFollowUp = false,
) {
  // A queued next battle owns the empty composer until it starts or restores its failed prompt.
  if (hasQueuedFollowUp) return;
  const store = useDraftStore.getState();
  const keep = new Set<string>();
  const turns = current ? [...history.filter((turn) => turn.id !== current.id), current] : history;
  for (const turn of turns) {
    if (turn.state !== "complete" || !turn.unansweredReplies?.length) continue;
    const keys = turn.unansweredReplies.flatMap((reply) =>
      reply.replyID ? [turnPrefix(draftKey, turn) + reply.replyID] : [],
    );
    const restored = store.restoreBattleReply(draftKey, turn.id, {
      text: turn.unansweredReplies.map((reply) => reply.text).join("\n\n"),
      attachments: keys.flatMap((key) => store.getDraftInput(key)?.attachments ?? []),
    });
    if (!restored) for (const key of keys) keep.add(key);
  }
  pruneReplyAttachments(draftKey, turns, current, keep);
}

function pruneReplyAttachments(
  draftKey: string,
  turns: readonly ReplyTurn[],
  current: ReplyTurn | undefined,
  keep: ReadonlySet<string>,
) {
  const store = useDraftStore.getState();
  const prefix = chatPrefix(draftKey);
  // A cached snapshot may predate a send. Only finish receipts through the last known turn.
  const latest = turns.at(-1)?.index;
  if (latest === undefined) return;
  const active =
    current && current.state !== "complete" && current.state !== "discarded"
      ? turnPrefix(draftKey, current)
      : undefined;
  for (const key of Object.keys(store.drafts)) {
    if (!key.startsWith(prefix) || keep.has(key) || (active && key.startsWith(active))) continue;
    const index = Number(key.slice(prefix.length).split(":", 1)[0]);
    if (index <= latest) store.clearDraftInput({ draftKey: key });
  }
}
