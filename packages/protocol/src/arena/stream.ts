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

/**
 * The copies one `applyArenaChanges` call has made, which are the only objects it writes in place.
 * A run's parts record has a key per message, so a packet copies each one it touches once rather
 * than once per change. The snapshot it was given and the packet's own objects are never written.
 */
class Draft {
  private readonly own = new WeakSet<object>();

  array<T>(items: T[]): T[] {
    if (this.own.has(items)) return items;
    const copy = [...items];
    this.own.add(copy);
    return copy;
  }

  object<T extends object>(value: T): T {
    if (this.own.has(value)) return value;
    const copy = { ...value };
    this.own.add(copy);
    return copy;
  }
}

function upsert(items: unknown[], item: Record<string, unknown>, draft: Draft): unknown[] {
  const index = items.findIndex((candidate) => record(candidate).id === item.id);
  if (index >= 0 && items[index] === item) return items;
  const next = draft.array(items);
  if (index < 0) next.push(item);
  else next[index] = item;
  return next;
}

/** `items` without the ones `remove` matches, copied only when it matches one. */
function without(items: unknown[], remove: (item: unknown) => boolean, draft: Draft): unknown[] {
  const first = items.findIndex(remove);
  if (first < 0) return items;
  const next = draft.array(items);
  let kept = first;
  for (let index = first + 1; index < next.length; index++)
    if (!remove(next[index])) next[kept++] = next[index];
  next.length = kept;
  return next;
}

/**
 * Writes `change` into `run`, which this call has already copied. A change replaces the part
 * objects it touches and never edits one in place that a reader could already hold: the battle pane
 * keeps what it works out from a part per part object (`packages/app/src/arena/work-summary.ts`).
 */
function applyRunChange(
  run: ArenaRun,
  change: Exclude<ArenaChange, { kind: "state" }>,
  draft: Draft,
): void {
  switch (change.kind) {
    case "message":
      // The engine assigns root and descendant events to the contestant's run.
      run.messages = upsert(run.messages ?? [], change.message, draft);
      return;
    case "part": {
      const parts = (run.parts = draft.object(run.parts ?? {}));
      parts[change.part.messageID] = upsert(parts[change.part.messageID] ?? [], change.part, draft);
      return;
    }
    case "remove_message": {
      run.messages = without(
        run.messages ?? [],
        (message) => record(message).id === change.messageId,
        draft,
      );
      const parts = (run.parts = draft.object(run.parts ?? {}));
      delete parts[change.messageId];
      return;
    }
    case "remove_part": {
      const parts = (run.parts = draft.object(run.parts ?? {}));
      parts[change.messageId] = without(
        parts[change.messageId] ?? [],
        (part) => record(part).id === change.partId,
        draft,
      );
      return;
    }
    case "text": {
      const list = run.parts?.[change.messageId] ?? [];
      const index = list.findIndex((part) => record(part).id === change.partId);
      if (index < 0) throw new ArenaStreamMismatch();
      const previous = record(list[index]);
      if (typeof previous.text !== "string" || previous.text.length !== change.offset)
        throw new ArenaStreamMismatch();
      const parts = (run.parts = draft.object(run.parts ?? {}));
      const next = (parts[change.messageId] = draft.array(list));
      // Later deltas to the same part in this packet extend the copy made for the first.
      const part = draft.object(previous);
      part.text = previous.text + change.text;
      next[index] = part;
      return;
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

/**
 * `next`, with each field `reuse` matched to its previous value swapped for that value. Field order
 * does not count here: these fields are read by name, and a run a state change rebuilt holds its
 * thread after its status while every parsed frame holds it before.
 */
function reuseFields<T extends Record<string, unknown>>(
  previous: T,
  next: T,
  reuse: (key: string, previous: unknown, next: unknown) => unknown,
): T {
  if (previous === next) return previous;
  const keys = Object.keys(next);
  let unchanged = Object.keys(previous).length === keys.length;
  const kept: [string, unknown][] = [];
  for (const key of keys) {
    const had = Object.hasOwn(previous, key);
    const before = had ? previous[key] : undefined;
    const value = had ? reuse(key, before, next[key]) : next[key];
    if (value !== next[key]) kept.push([key, value]);
    if (!had || value !== before) unchanged = false;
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

/** Whether `run` is `previous` again: the same contestant session, answering the same prompt. */
function sameRun(previous: ArenaRun, run: ArenaRun): boolean {
  return (
    previous.id === run.id &&
    previous.sessionID === run.sessionID &&
    previous.promptMessageID === run.promptMessageID
  );
}

/**
 * `run`, sent without its thread, with the thread `previous` holds and what that thread left out;
 * `previous` itself when nothing else changed either.
 */
function keepThread(previous: ArenaRun, run: ArenaRun): ArenaRun {
  const { messages, parts, activityOmitted, ...previousState } = previous;
  if (JSON.stringify(previousState) === JSON.stringify(run)) return previous;
  return { ...run, messages, parts, ...(activityOmitted === undefined ? {} : { activityOmitted }) };
}

/**
 * A battle action's `answer`, written over the snapshot on screen. An answer carries the battle's
 * controls and leaves the contestants' threads out unless the action changed one, and the snapshot
 * of the resubscribe that follows every action brings them. Until then a run sent without its thread
 * keeps the one on screen, as a `state` change does, when it is the same run of the same battle. A
 * new battle or a new session shows as the answer has it. Unchanged objects stay, as in
 * `reconcileArenaSnapshot`.
 */
export function mergeArenaAnswer(
  previous: ArenaSnapshot | undefined,
  answer: ArenaSnapshot,
): ArenaSnapshot {
  if (!previous || previous.chat.id !== answer.chat.id || previous.turn?.id !== answer.turn?.id)
    return reconcileArenaSnapshot(previous, answer);
  const runs = answer.runs.map((run) => {
    if (run.messages !== undefined || run.parts !== undefined) return run;
    const shown = previous.runs.find((candidate) => sameRun(candidate, run));
    return shown ? keepThread(shown, run) : run;
  });
  return reconcileArenaSnapshot(previous, { ...answer, runs });
}

export function applyArenaChanges(snapshot: ArenaSnapshot, changes: ArenaChange[]): ArenaSnapshot {
  const draft = new Draft();
  let current = snapshot;
  for (const change of changes) {
    if (change.kind === "state") {
      const next = change.snapshot;
      if (next.chat.id !== current.chat.id || next.turn?.id !== current.turn?.id)
        throw new ArenaStreamMismatch();
      const runs: ArenaRun[] = [];
      for (const run of next.runs) {
        const previous = current.runs.find((candidate) => candidate.id === run.id);
        if (!previous || !sameRun(previous, run)) throw new ArenaStreamMismatch();
        // A state change carries no thread, so the thread and what it left out stay as they were.
        // A run the change left as it was keeps its object, so its battle pane skips the render
        // (`BattlePane` in `packages/app/src/arena/battle-view.tsx`).
        runs.push(keepThread(previous, run));
      }
      // Every control change decodes history, turn and chat afresh; keep the ones that held.
      current = reconcileArenaSnapshot(current, { ...next, runs });
      continue;
    }
    const index = current.runs.findIndex((run) => run.id === change.runId);
    if (index < 0) throw new ArenaStreamMismatch();
    current = draft.object(current);
    const runs = (current.runs = draft.array(current.runs));
    const run = (runs[index] = draft.object(runs[index]));
    applyRunChange(run, change, draft);
  }
  return current;
}
