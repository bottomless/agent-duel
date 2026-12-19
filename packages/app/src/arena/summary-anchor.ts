import type { ArenaHistoryItem, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineCursorState } from "@/stores/session-store";
import { createUserMessage, type StreamItem } from "@/types/stream";
import { isResolvingBattleState } from "./battle-result";
import {
  compareMessageIds,
  compareMessageOrderKeys,
  messageOrderKey,
  type MessageOrderKey,
} from "./message-order";

export function isArenaBattleUnresolved(snapshot: ArenaSnapshot | undefined): boolean {
  return snapshot?.chat.status === "battle_active" && snapshot.turn?.resolution === undefined;
}

/** The battle that shows its own prompt, while it is on screen. */
export function arenaOnScreenTurnId(snapshot: ArenaSnapshot | undefined): string | null {
  return isArenaBattleOnScreen(snapshot) ? (snapshot?.turn?.id ?? null) : null;
}

/** Whether the chat can take a new battle now: none is on screen and the chat is ready. */
export function arenaChatCanStartBattle(
  snapshot: ArenaSnapshot | undefined,
  battleOnScreen: boolean,
): boolean {
  return !battleOnScreen && snapshot?.chat.status === "ready";
}

/**
 * Whether the battle panes still own the live area.
 *
 * Not the same question as whether the vote has landed. Unmounting on the resolution left a
 * gap: the winner's work is not in the chat until the graft, and the winner's environment is
 * not reported until the retained winner is recorded after it, so the panes went and nothing
 * replaced them for a second or more. They stay until `complete`, which is the first moment
 * both of their replacements exist.
 */
export function isArenaBattleOnScreen(snapshot: ArenaSnapshot | undefined): boolean {
  if (snapshot?.chat.status !== "battle_active") return false;
  if (snapshot.turn?.resolution === undefined) return true;
  return (
    isResolvingBattleState(snapshot.turn.state) ||
    snapshot.turn.state === "awaiting_stop_resolution"
  );
}

interface ArenaPromptTimelineItem extends Pick<StreamItem, "id" | "kind"> {
  messageId?: string;
}

interface PendingArenaPromptInput {
  snapshot: ArenaSnapshot | undefined;
  /**
   * The chat's loaded tail and live head, searched in place rather than joined, because the caller
   * runs on every battle packet. Neither is read while the battle is on screen.
   */
  streamItems: readonly ArenaPromptTimelineItem[];
  streamHead: readonly ArenaPromptTimelineItem[];
  pendingTurnId: string | null;
  timelineRange?: Pick<AgentTimelineCursorState, "epoch" | "startSeq">;
  promptIndex?: Pick<AgentTimelinePromptIndexPayload, "epoch" | "prompts">;
}

/** Keep only a live battle's prompt through the handoff to its canonical row. */
export function pendingArenaPrompt({
  snapshot,
  streamItems,
  streamHead,
  pendingTurnId,
  timelineRange,
  promptIndex,
}: PendingArenaPromptInput): ArenaSnapshot["turn"] | null {
  const turn = snapshot?.turn;
  if (!turn) return null;
  if (isArenaBattleOnScreen(snapshot)) return turn;
  const awaitingCanonicalPrompt =
    turn.state === "complete" && turn.id === pendingTurnId && turn.canonicalUserMessageID;
  if (!awaitingCanonicalPrompt) return null;
  const isTurnPrompt = (item: ArenaPromptTimelineItem) =>
    item.kind === "user_message" &&
    (item.messageId === turn.canonicalUserMessageID || item.id === turn.canonicalUserMessageID);
  const canonicalPromptPresent = streamHead.some(isTurnPrompt) || streamItems.some(isTurnPrompt);
  // A reconnect can load only the tail of the winner. Match identity and epoch,
  // rather than mistaking a later message for evidence that this prompt was loaded.
  const indexedPrompt = promptIndex?.prompts.find(
    (prompt) => prompt.messageId === turn.canonicalUserMessageID,
  );
  const promptBeforeLoadedPage =
    timelineRange &&
    promptIndex?.epoch === timelineRange.epoch &&
    indexedPrompt &&
    indexedPrompt.seq < timelineRange.startSeq;
  return canonicalPromptPresent || promptBeforeLoadedPage ? null : turn;
}

export interface ArenaPresentedStream {
  tail: StreamItem[];
  head: StreamItem[];
}

/** The presentation-only row that stands for a battle's prompt before, or instead of, its graft. */
export function arenaPromptRowId(turnId: string): string {
  return `arena-prompt:${turnId}`;
}

/** A presentation-only row: never put this projection back into the session store. */
export function projectPendingArenaPrompt(
  stream: ArenaPresentedStream,
  turn: ArenaSnapshot["turn"] | null,
): ArenaPresentedStream {
  if (!turn || turn.state !== "complete") return stream;
  return insertPromptRow(stream, turn.id, turn.prompt, new Date(turn.createdAt));
}

/**
 * Discarded turns' prompts, as presentation-only rows. A discard grafts nothing into the session,
 * so without them the chat lost the prompt and the discarded card had no row to sit under.
 * A turn older than the first loaded row waits for its page, rather than landing at its top.
 */
const discardedPromptCache = new WeakMap<
  StreamItem[],
  {
    history: readonly ArenaHistoryItem[];
    onScreenTurnId: string | null;
    hasOlderTimeline: boolean;
    tail: StreamItem[];
  }
>();

export function projectDiscardedArenaPrompts(
  stream: ArenaPresentedStream,
  history: readonly ArenaHistoryItem[],
  options: { onScreenTurnId: string | null; hasOlderTimeline: boolean },
): ArenaPresentedStream {
  // When every discarded prompt lands inside the tail, the projected tail does not depend on
  // the live head. Keep its identity across head-only stream updates so downstream history
  // memos are reused instead of reprojected for every token.
  const cacheable = stream.tail.length > 0;
  const cached = cacheable ? discardedPromptCache.get(stream.tail) : undefined;
  if (
    cached &&
    cached.history === history &&
    cached.onScreenTurnId === options.onScreenTurnId &&
    cached.hasOlderTimeline === options.hasOlderTimeline
  ) {
    return { tail: cached.tail, head: stream.head };
  }
  let projected = stream;
  let tailOnly = cacheable;
  for (const item of history) {
    if (item.prompt === undefined || item.canonicalUserMessageID) continue;
    if (item.id === options.onScreenTurnId) continue;
    const timestamp = new Date(item.createdAt);
    const first = projected.tail[0] ?? projected.head[0];
    if (options.hasOlderTimeline && (!first || first.timestamp > timestamp)) continue;
    const tailMatchIndex = projected.tail.findIndex(
      (row) => row.kind === "user_message" && row.timestamp > timestamp,
    );
    if (tailMatchIndex < 0) tailOnly = false;
    projected = insertPromptRow(projected, item.id, item.prompt, timestamp);
  }
  if (cacheable && tailOnly) {
    discardedPromptCache.set(stream.tail, {
      history,
      onScreenTurnId: options.onScreenTurnId,
      hasOlderTimeline: options.hasOlderTimeline,
      tail: projected.tail,
    });
  }
  return projected;
}

function insertPromptRow(
  stream: ArenaPresentedStream,
  turnId: string,
  text: string,
  timestamp: Date,
): ArenaPresentedStream {
  const prompt = createUserMessage({ id: arenaPromptRowId(turnId), text, timestamp });
  const { tail, head } = stream;
  // Assistant timestamps can refresh during replay. Use the next user prompt as
  // the boundary so the previous answer stays with its original turn.
  let index = -1;
  for (let rowIndex = 0; rowIndex < tail.length; rowIndex += 1) {
    const row = tail[rowIndex]!;
    if (row.kind === "user_message" && row.timestamp > timestamp) {
      index = rowIndex;
      break;
    }
  }
  if (index < 0) {
    for (let rowIndex = 0; rowIndex < head.length; rowIndex += 1) {
      const row = head[rowIndex]!;
      if (row.kind === "user_message" && row.timestamp > timestamp) {
        index = tail.length + rowIndex;
        break;
      }
    }
  }
  if (index < 0) index = tail.length + head.length;
  if (index <= tail.length) {
    return { tail: [...tail.slice(0, index), prompt, ...tail.slice(index)], head };
  }
  // The head can still hold the end of the previous answer: a grafted winner sends no turn
  // completion to move it into the tail. Left in the head, it would draw below the prompt.
  const settled = index - tail.length;
  return { tail: [...tail, ...head.slice(0, settled), prompt], head: head.slice(settled) };
}

interface ArenaAnchorItem {
  id: string;
  kind: string;
  messageId?: string;
}

/**
 * The battle's own prompt row: its grafted prompt, or for a discarded battle, which grafted
 * nothing, its projected row (`projectDiscardedArenaPrompts`). Matching a missing canonical ID
 * against a row's missing message ID put every discarded battle under the first projected prompt.
 */
function isCanonicalPrompt(item: ArenaHistoryItem, streamItem: ArenaAnchorItem): boolean {
  if (streamItem.kind !== "user_message") return false;
  const prompt = item.canonicalUserMessageID;
  if (!prompt) return streamItem.id === arenaPromptRowId(item.id);
  return streamItem.messageId === prompt || streamItem.id === prompt;
}

/**
 * The battle's last prompt in the chat: its own, or the last reply sent inside the battle. Those
 * replies are grafted with the winner as user messages, so the next user message is not where the
 * battle ends. Canonical message IDs ascend (`compareMessageIds`), so the battle's prompts are the
 * user messages from its own prompt through the last message the graft copied. A turn grafted
 * before that bound was recorded falls back to its own prompt.
 */
function lastBattlePromptIndex(
  item: ArenaHistoryItem,
  streamItems: ReadonlyArray<ArenaAnchorItem>,
): number {
  const first = item.canonicalUserMessageID;
  if (!first) return streamItems.findIndex((streamItem) => isCanonicalPrompt(item, streamItem));
  const last = item.canonicalLastMessageID;
  if (!last) return streamItems.findIndex((streamItem) => isCanonicalPrompt(item, streamItem));
  const firstKey = messageOrderKey(first);
  const lastKey = messageOrderKey(last);
  return streamItems.findLastIndex((streamItem) => {
    if (isCanonicalPrompt(item, streamItem)) return true;
    if (streamItem.kind !== "user_message" || streamItem.messageId === undefined) return false;
    const key = messageOrderKey(streamItem.messageId);
    return (
      compareMessageOrderKeys(key, firstKey) >= 0 && compareMessageOrderKeys(key, lastKey) <= 0
    );
  });
}

/**
 * Where a decided battle's summary goes: right after the battle's own prompt, so the kept agent's
 * heading (its model, its time, Show battle) sits above the answer it heads, the way each agent's
 * name heads its answer while the battle runs.
 */
export function arenaSummaryAnchor(
  item: ArenaHistoryItem,
  streamItems: ReadonlyArray<ArenaAnchorItem>,
): string | null {
  return streamItems.find((streamItem) => isCanonicalPrompt(item, streamItem))?.id ?? null;
}

interface PromptMatch {
  index: number;
  id: string;
  /** Position among user-message rows for kept-range lookups; 0 for summary anchors. */
  position: number;
}

interface PromptMaps {
  byId: Map<string, PromptMatch>;
  byMessageId: Map<string, PromptMatch>;
}

interface KeptLookup extends PromptMaps {
  userIndexes: number[];
  userMessageKeys: (MessageOrderKey | undefined)[];
}

interface KeptAnswerRange {
  start: number;
  end: number;
}

function recordPrompt(
  maps: PromptMaps,
  streamItem: ArenaAnchorItem,
  index: number,
  position = 0,
): void {
  if (streamItem.kind !== "user_message") return;
  const entry = { index, id: streamItem.id, position };
  if (streamItem.messageId !== undefined && !maps.byMessageId.has(streamItem.messageId)) {
    maps.byMessageId.set(streamItem.messageId, entry);
  }
  if (!maps.byId.has(streamItem.id)) maps.byId.set(streamItem.id, entry);
}

function buildKeptLookup(items: ReadonlyArray<ArenaAnchorItem>): KeptLookup {
  const lookup: KeptLookup = {
    byId: new Map(),
    byMessageId: new Map(),
    userIndexes: [],
    userMessageKeys: [],
  };
  for (let index = 0; index < items.length; index += 1) {
    const streamItem = items[index]!;
    if (streamItem.kind !== "user_message") continue;
    const position = lookup.userIndexes.length;
    recordPrompt(lookup, streamItem, index, position);
    lookup.userIndexes.push(index);
    lookup.userMessageKeys.push(
      streamItem.messageId === undefined ? undefined : messageOrderKey(streamItem.messageId),
    );
  }
  return lookup;
}

/** The earliest prompt row matching a battle: canonical ID on either field, projected row by ID. */
function promptMatchFor(item: ArenaHistoryItem, maps: PromptMaps): PromptMatch | undefined {
  const canonical = item.canonicalUserMessageID;
  if (!canonical) return maps.byId.get(arenaPromptRowId(item.id));
  const byMessageId = maps.byMessageId.get(canonical);
  const byId = maps.byId.get(canonical);
  if (!byMessageId) return byId;
  if (!byId) return byMessageId;
  return byId.index <= byMessageId.index ? byId : byMessageId;
}

function findLastBattlePromptPosition(
  item: ArenaHistoryItem,
  items: ReadonlyArray<ArenaAnchorItem>,
  promptPosition: number,
  lookup: KeptLookup,
): number {
  const first = item.canonicalUserMessageID;
  const last = item.canonicalLastMessageID;
  if (!first || !last) return promptPosition;
  const firstKey = messageOrderKey(first);
  const lastKey = messageOrderKey(last);
  for (let position = lookup.userIndexes.length - 1; position >= 0; position -= 1) {
    const streamItem = items[lookup.userIndexes[position]!]!;
    if (isCanonicalPrompt(item, streamItem)) return position;
    const key = lookup.userMessageKeys[position];
    if (
      key &&
      compareMessageOrderKeys(key, firstKey) >= 0 &&
      compareMessageOrderKeys(key, lastKey) <= 0
    ) {
      return position;
    }
  }
  return -1;
}

function keptAnswerRangeInLookup(
  item: ArenaHistoryItem,
  items: ReadonlyArray<ArenaAnchorItem>,
  lookup: KeptLookup,
): KeptAnswerRange | null {
  const promptMatch = promptMatchFor(item, lookup);
  if (!promptMatch) return null;
  const lastPromptPosition = findLastBattlePromptPosition(
    item,
    items,
    promptMatch.position,
    lookup,
  );
  if (lastPromptPosition < 0) return null;
  const nextUserIndex = lookup.userIndexes[lastPromptPosition + 1];
  const end = nextUserIndex === undefined ? items.length - 1 : nextUserIndex - 1;
  return { start: promptMatch.index + 1, end };
}

export function visitArenaKeptAnswerRows(
  history: readonly ArenaHistoryItem[],
  items: ReadonlyArray<ArenaAnchorItem>,
  visit: (battle: ArenaHistoryItem, rowId: string) => void,
): void {
  const lookup = buildKeptLookup(items);
  for (const item of history) {
    const range = keptAnswerRangeInLookup(item, items, lookup);
    if (!range) continue;
    for (let index = range.start; index <= range.end; index += 1) {
      visit(item, items[index]!.id);
    }
  }
}

/** Single-battle kept range without building indexes for the whole stream. */
function keptAnswerRangeInItems(
  item: ArenaHistoryItem,
  items: readonly ArenaAnchorItem[],
): KeptAnswerRange | null {
  const promptIndex = items.findIndex((streamItem) => isCanonicalPrompt(item, streamItem));
  if (promptIndex < 0) return null;
  const first = item.canonicalUserMessageID;
  const last = item.canonicalLastMessageID;
  let lastPromptIndex = promptIndex;
  if (first && last) {
    const firstKey = messageOrderKey(first);
    const lastKey = messageOrderKey(last);
    lastPromptIndex = -1;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const streamItem = items[index]!;
      if (streamItem.kind !== "user_message") continue;
      if (isCanonicalPrompt(item, streamItem)) {
        lastPromptIndex = index;
        break;
      }
      if (streamItem.messageId === undefined) continue;
      const key = messageOrderKey(streamItem.messageId);
      if (
        compareMessageOrderKeys(key, firstKey) >= 0 &&
        compareMessageOrderKeys(key, lastKey) <= 0
      ) {
        lastPromptIndex = index;
        break;
      }
    }
  }
  if (lastPromptIndex < 0) return null;
  let nextUserIndex: number | null = null;
  for (let index = lastPromptIndex + 1; index < items.length; index += 1) {
    if (items[index]!.kind === "user_message") {
      nextUserIndex = index;
      break;
    }
  }
  const end = nextUserIndex === null ? items.length - 1 : nextUserIndex - 1;
  return { start: promptIndex + 1, end };
}

function keptAnswerRowIdsInItems(
  item: ArenaHistoryItem,
  items: readonly ArenaAnchorItem[],
): Set<string> {
  const ids = new Set<string>();
  const range = keptAnswerRangeInItems(item, items);
  if (!range) return ids;
  for (let index = range.start; index <= range.end; index += 1) {
    ids.add(items[index]!.id);
  }
  return ids;
}

/**
 * The rows of a decided battle's kept answer: everything after its own prompt through the end of
 * the battle, replies sent inside it included. Show battle stands the battle in for them.
 */
export function arenaKeptAnswerRowIds(
  item: ArenaHistoryItem,
  stream: ArenaPresentedStream,
): Set<string> {
  return keptAnswerRowIdsInItems(item, [...stream.tail, ...stream.head]);
}

/**
 * The rows the battle on screen draws itself: its prompt and its kept answer. A winner parked on a
 * review is in the chat while the review stands, and answering brings the panes back to apply it,
 * so without this the prompt and the answer drew twice until the turn completed.
 */
export function arenaOnScreenBattleRowIds(
  item: ArenaHistoryItem | undefined,
  stream: ArenaPresentedStream,
): Set<string> {
  if (!item?.canonicalUserMessageID) return new Set();
  const items = [...stream.tail, ...stream.head];
  const prompt = arenaSummaryAnchor(item, items);
  if (!prompt) return new Set();
  return new Set([prompt, ...keptAnswerRowIdsInItems(item, items)]);
}

/**
 * The prompts that start a turn: every prompt in the chat, battles' and plain turns' alike, except
 * the replies sent inside a battle, which belong to that battle's turn (`arenaKeptAnswerRowIds`).
 * The chat draws its turn rule above each of them after its first row.
 */
export function arenaTurnStartRowIds(
  history: readonly ArenaHistoryItem[],
  stream: ArenaPresentedStream,
): Set<string> {
  const items = [...stream.tail, ...stream.head];
  const inside = new Set<string>();
  visitArenaKeptAnswerRows(history, items, (_battle, id) => inside.add(id));
  const ids = new Set<string>();
  for (const row of items) {
    if (row.kind === "user_message" && !inside.has(row.id)) ids.add(row.id);
  }
  return ids;
}

/**
 * Each summary's anchor, searched over tail and head. A grafted winner sends no turn completion,
 * so its turn can stay in the head until the next canonical event; in a chat whose history has
 * not loaded yet, the whole turn is there.
 */
export function arenaSummaryAnchors(
  history: readonly ArenaHistoryItem[],
  stream: ArenaPresentedStream,
): (string | null)[] {
  const maps: PromptMaps = { byId: new Map(), byMessageId: new Map() };
  let index = 0;
  for (const item of stream.tail) {
    recordPrompt(maps, item, index);
    index += 1;
  }
  for (const item of stream.head) {
    recordPrompt(maps, item, index);
    index += 1;
  }
  return history.map((item) => promptMatchFor(item, maps)?.id ?? null);
}

/**
 * Whether the chat has moved past this battle's turn: a later prompt, such as a Battle-off reply,
 * follows it. Its summary then belongs under its turn rather than below everything after it.
 * Replies sent inside the battle are part of its turn, not a later prompt.
 */
export function arenaTurnFollowedUp(item: ArenaHistoryItem, stream: ArenaPresentedStream): boolean {
  const items = [...stream.tail, ...stream.head];
  const promptIndex = lastBattlePromptIndex(item, items);
  if (promptIndex >= 0) {
    return items.slice(promptIndex + 1).some((streamItem) => streamItem.kind === "user_message");
  }
  // The loaded page can start after the battle's prompts. A canonical prompt past the graft still
  // means the chat moved on.
  const last = item.canonicalLastMessageID;
  return (
    last !== undefined &&
    items.some(
      (streamItem) =>
        streamItem.kind === "user_message" &&
        streamItem.messageId !== undefined &&
        compareMessageIds(streamItem.messageId, last) > 0,
    )
  );
}

export function partitionArenaSummaries(
  history: readonly ArenaHistoryItem[],
  battleIsActive: boolean,
): {
  inline: readonly ArenaHistoryItem[];
  live: ArenaHistoryItem | null;
} {
  // Recording the vote reveals identities before application and transcript grafting finish.
  // That turn still belongs to the live battle, even if its history anchor already exists. A
  // battle nobody saw (it failed to start, or was discarded before either side answered) is
  // decided without identities.
  const resolved = history.filter(
    (item) =>
      item.resolution &&
      !isResolvingBattleState(item.state) &&
      item.state !== "awaiting_stop_resolution",
  );
  if (battleIsActive || resolved.length === 0) {
    return { inline: resolved, live: null };
  }
  return {
    inline: resolved.slice(0, -1),
    live: resolved.at(-1) ?? null,
  };
}
