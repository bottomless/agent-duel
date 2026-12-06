import { z } from "zod";
import { ArenaSnapshotSchema, type ArenaRun, type ArenaSnapshot } from "./rpc-schemas.js";

const Message = z.object({ id: z.string(), sessionID: z.string() }).passthrough();
const Part = Message.extend({ messageID: z.string() });
export const ArenaChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), runId: z.string(), message: Message }),
  z.object({ kind: z.literal("part"), runId: z.string(), part: Part }),
  z.object({
    kind: z.literal("text"),
    runId: z.string(),
    messageId: z.string(),
    partId: z.string(),
    // JavaScript string positions count UTF-16 code units, independently of wire bytes.
    offset: z.number().int().nonnegative(),
    text: z.string(),
  }),
  z.object({ kind: z.literal("remove_message"), runId: z.string(), messageId: z.string() }),
  z.object({
    kind: z.literal("remove_part"),
    runId: z.string(),
    messageId: z.string(),
    partId: z.string(),
  }),
  z.object({ kind: z.literal("state"), snapshot: ArenaSnapshotSchema }),
]);
export const ArenaStreamFrameSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot"), snapshot: ArenaSnapshotSchema }),
  z.object({ kind: z.literal("changes"), changes: z.array(ArenaChangeSchema) }),
  z.object({
    kind: z.literal("reset"),
    reason: z.string(),
    // These terminal answers need an explicit refresh or battle action before resubscribing.
    code: z.enum(["chat_too_large", "not_battle_repository", "loopback_required"]).optional(),
  }),
]);
export const ArenaStreamTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("current") }),
  z.object({ kind: z.literal("turn"), turnId: z.string() }),
]);
export const ArenaStreamPacketSchema = z.object({
  generation: z.string(),
  sequence: z.number().int().nonnegative(),
  frame: ArenaStreamFrameSchema,
});
export type ArenaChange = z.infer<typeof ArenaChangeSchema>;
export type ArenaStreamFrame = z.infer<typeof ArenaStreamFrameSchema>;
export type ArenaStreamPacket = z.infer<typeof ArenaStreamPacketSchema>;
export type ArenaStreamTarget = z.infer<typeof ArenaStreamTargetSchema>;

const request = { requestId: z.string(), subscriptionId: z.string() };
export const ArenaStreamSubscribeRequestSchema = z.object({
  type: z.literal("arena.stream.subscribe.request"),
  ...request,
  agentId: z.string(),
  target: ArenaStreamTargetSchema,
});
export const ArenaStreamSubscribeResponseSchema = z.object({
  type: z.literal("arena.stream.subscribe.response"),
  payload: z.object(request),
});
export const ArenaStreamUnsubscribeRequestSchema = z.object({
  type: z.literal("arena.stream.unsubscribe.request"),
  ...request,
});
export const ArenaStreamUnsubscribeResponseSchema = z.object({
  type: z.literal("arena.stream.unsubscribe.response"),
  payload: z.object(request),
});
export const ArenaStreamAckRequestSchema = z.object({
  type: z.literal("arena.stream.ack.request"),
  ...request,
  generation: z.string(),
  sequence: z.number().int().nonnegative(),
});
export const ArenaStreamAckResponseSchema = z.object({
  type: z.literal("arena.stream.ack.response"),
  payload: z.object(request),
});
// One subscription produces many updates; acknowledgements belong to the subscriber's socket.
export const ArenaStreamUpdateSchema = z.object({
  type: z.literal("arena.stream.update"),
  payload: ArenaStreamPacketSchema.extend({ subscriptionId: z.string() }),
});

export class ArenaStreamMismatch extends Error {
  constructor() {
    super("Arena stream requires a fresh snapshot");
    this.name = "ArenaStreamMismatch";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new ArenaStreamMismatch();
  return value;
}

function upsert(items: unknown[], item: Record<string, unknown>): unknown[] {
  const index = items.findIndex((candidate) => record(candidate).id === item.id);
  if (index < 0) return [...items, item];
  if (items[index] === item) return items;
  const next = [...items];
  next[index] = item;
  return next;
}

function applyRunChange(run: ArenaRun, change: Exclude<ArenaChange, { kind: "state" }>): ArenaRun {
  const parts = run.parts ?? {};
  const messages = run.messages ?? [];
  switch (change.kind) {
    case "message":
      // The engine assigns root and descendant events to the contestant's run.
      return { ...run, messages: upsert(messages, change.message) };
    case "part":
      return {
        ...run,
        parts: {
          ...parts,
          [change.part.messageID]: upsert(parts[change.part.messageID] ?? [], change.part),
        },
      };
    case "remove_message": {
      const next = { ...parts };
      delete next[change.messageId];
      return {
        ...run,
        messages: messages.filter((message) => record(message).id !== change.messageId),
        parts: next,
      };
    }
    case "remove_part":
      return {
        ...run,
        parts: {
          ...parts,
          [change.messageId]: (parts[change.messageId] ?? []).filter(
            (part) => record(part).id !== change.partId,
          ),
        },
      };
    case "text": {
      const list = parts[change.messageId] ?? [];
      const index = list.findIndex((part) => record(part).id === change.partId);
      if (index < 0) throw new ArenaStreamMismatch();
      const previous = record(list[index]);
      if (typeof previous.text !== "string" || previous.text.length !== change.offset)
        throw new ArenaStreamMismatch();
      const next = [...list];
      next[index] = { ...previous, text: previous.text + change.text };
      return { ...run, parts: { ...parts, [change.messageId]: next } };
    }
  }
}

// Past this many objects and arrays, or this deep, a value counts as changed: a needless redraw of
// one row costs less than the walk, and a row kept on a guess could show stale content.
const COMPARE_NODE_LIMIT = 20_000;
const COMPARE_DEPTH_LIMIT = 64;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface CompareBudget {
  nodes: number;
}

/** JSON equality with key order, within a budget; anything else, or over budget, is unequal. */
function sameWithin(a: unknown, b: unknown, budget: CompareBudget, depth: number): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  budget.nodes -= 1;
  if (budget.nodes < 0 || depth > COMPARE_DEPTH_LIMIT) return false;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && sameItems(a, b, budget, depth);
  return isPlainRecord(a) && isPlainRecord(b) && sameFields(a, b, budget, depth);
}

function sameItems(a: unknown[], b: unknown[], budget: CompareBudget, depth: number): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++)
    if (!sameWithin(a[index], b[index], budget, depth + 1)) return false;
  return true;
}

function sameFields(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  budget: CompareBudget,
  depth: number,
): boolean {
  const keys = Object.keys(a);
  const otherKeys = Object.keys(b);
  if (keys.length !== otherKeys.length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (key !== otherKeys[index] || !sameWithin(a[key], b[key], budget, depth + 1)) return false;
  }
  return true;
}

function keepSame(previous: unknown, next: unknown): unknown {
  return sameWithin(previous, next, { nodes: COMPARE_NODE_LIMIT }, 0) ? previous : next;
}

function idOf(item: unknown): string | undefined {
  return isRecord(item) && typeof item.id === "string" ? item.id : undefined;
}

/** `next`, with each item that matches the previous item of its ID swapped for that item. */
function reuseById(
  previous: unknown,
  next: unknown,
  reuse: (previous: unknown, next: unknown) => unknown,
): unknown {
  if (previous === next || !Array.isArray(previous) || !Array.isArray(next))
    return keepSame(previous, next);
  const byId = new Map<string, unknown>();
  for (const item of previous) {
    const id = idOf(item);
    if (id !== undefined) byId.set(id, item);
  }
  let unchanged = previous.length === next.length;
  const items = next.map((item, index) => {
    const id = idOf(item);
    const match = id === undefined ? previous[index] : byId.get(id);
    const kept = match === undefined ? item : reuse(match, item);
    if (kept !== previous[index]) unchanged = false;
    return kept;
  });
  return unchanged ? previous : items;
}

/** `next`, with each field `reuse` matched to its previous value swapped for that value. */
function reuseFields<T extends Record<string, unknown>>(
  previous: T,
  next: T,
  reuse: (key: string, previous: unknown, next: unknown) => unknown,
): T {
  if (previous === next) return previous;
  const previousKeys = Object.keys(previous);
  const keys = Object.keys(next);
  let unchanged = previousKeys.length === keys.length;
  const kept: [string, unknown][] = [];
  for (const [index, key] of keys.entries()) {
    const before = Object.hasOwn(previous, key) ? previous[key] : undefined;
    const value = Object.hasOwn(previous, key) ? reuse(key, before, next[key]) : next[key];
    if (value !== next[key]) kept.push([key, value]);
    if (previousKeys[index] !== key || value !== before) unchanged = false;
  }
  // Every value swapped in equals the one it replaces, so the copy keeps `next`'s shape.
  return unchanged ? previous : Object.assign({ ...next }, Object.fromEntries(kept));
}

function reuseRun(previous: unknown, next: unknown): unknown {
  if (!isPlainRecord(previous) || !isPlainRecord(next)) return keepSame(previous, next);
  return reuseFields(previous, next, (key, before, after) => {
    if (key === "messages") return reuseById(before, after, keepSame);
    if (key !== "parts") return keepSame(before, after);
    if (!isPlainRecord(before) || !isPlainRecord(after)) return keepSame(before, after);
    return reuseFields(before, after, (_messageId, list, nextList) =>
      reuseById(list, nextList, keepSame),
    );
  });
}

/**
 * `next`, keeping each message, part, run, history item and section of `previous` whose content is
 * the same, and `previous` itself when nothing changed. A snapshot replaces every object, and a
 * replaced object redraws its row even when its content is unchanged.
 */
export function reconcileArenaSnapshot(
  previous: ArenaSnapshot | undefined,
  next: ArenaSnapshot,
): ArenaSnapshot {
  if (!previous) return next;
  return reuseFields(previous, next, (key, before, after) => {
    if (key === "runs") return reuseById(before, after, reuseRun);
    if (key === "history") return reuseById(before, after, keepSame);
    return keepSame(before, after);
  });
}

export function applyArenaChanges(snapshot: ArenaSnapshot, changes: ArenaChange[]): ArenaSnapshot {
  let current = snapshot;
  for (const change of changes) {
    if (change.kind === "state") {
      const next = change.snapshot;
      if (next.chat.id !== current.chat.id || next.turn?.id !== current.turn?.id)
        throw new ArenaStreamMismatch();
      const runs: ArenaRun[] = [];
      for (const run of next.runs) {
        const previous = current.runs.find((candidate) => candidate.id === run.id);
        if (
          !previous ||
          previous.sessionID !== run.sessionID ||
          previous.promptMessageID !== run.promptMessageID
        )
          throw new ArenaStreamMismatch();
        // A state change carries no thread, so the thread and what it left out stay as they were.
        const { messages, parts, activityOmitted, ...previousState } = previous;
        runs.push(
          JSON.stringify(previousState) === JSON.stringify(run)
            ? previous
            : {
                ...run,
                messages,
                parts,
                ...(activityOmitted === undefined ? {} : { activityOmitted }),
              },
        );
      }
      // Every control change decodes history, turn and chat afresh; keep the ones that held.
      current = reconcileArenaSnapshot(current, { ...next, runs });
      continue;
    }
    const index = current.runs.findIndex((run) => run.id === change.runId);
    if (index < 0) throw new ArenaStreamMismatch();
    const runs = [...current.runs];
    runs[index] = applyRunChange(runs[index], change);
    current = { ...current, runs };
  }
  return current;
}
