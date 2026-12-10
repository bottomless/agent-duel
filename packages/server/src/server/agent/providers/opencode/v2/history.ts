import type { SessionMessageInfo } from "@opencode/client";
import type { V2Api } from "./api.js";

const TAIL_PAGE_LIMIT = 25;
const MAX_TAIL_PAGES = 8;

export interface TailSyncResult {
  history: SessionMessageInfo[];
  /** Index of the first message in `history` that the read returned. */
  startIndex: number;
}

export async function messages(
  client: V2Api,
  sessionID: string,
  signal?: AbortSignal,
): Promise<SessionMessageInfo[]> {
  const result: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.message.list(
      {
        sessionID,
        ...(cursor ? { cursor } : { order: "asc" }),
        limit: 100,
      },
      signal ? { signal } : undefined,
    );
    result.push(...page.data);
    cursor = page.cursor.next ?? undefined;
  } while (cursor);
  return result;
}

/**
 * Reads the newest messages, newest first, until a page reaches a message `existing` already
 * holds, and splices them onto it. A live sync of a long session then costs one small page
 * instead of the whole history. More than `maxPages * limit` unseen messages, or no history yet,
 * reads everything in order instead.
 */
export async function syncTailMessages(
  client: V2Api,
  sessionID: string,
  existing: readonly SessionMessageInfo[],
  options?: { limit?: number; maxPages?: number; signal?: AbortSignal },
): Promise<TailSyncResult> {
  const signal = options?.signal;
  // Nothing to overlap: a tail read would page back through the whole session.
  if (existing.length === 0)
    return { history: await messages(client, sessionID, signal), startIndex: 0 };
  const limit = options?.limit ?? TAIL_PAGE_LIMIT;
  const maxPages = options?.maxPages ?? MAX_TAIL_PAGES;
  const indexById = new Map<string, number>();
  for (const [index, message] of existing.entries()) indexById.set(message.id, index);

  const descending: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    // OpenCode rejects a cursor combined with an order (InvalidCursorError).
    const result = await client.message.list(
      { sessionID, ...(cursor ? { cursor } : { order: "desc" }), limit },
      signal ? { signal } : undefined,
    );
    descending.push(...result.data);
    cursor = result.cursor.next ?? undefined;
    const overlap = indexById.get(descending.at(-1)?.id ?? "");
    if (overlap !== undefined)
      return {
        history: [...existing.slice(0, overlap), ...descending.toReversed()],
        startIndex: overlap,
      };
    if (!cursor) return { history: descending.toReversed(), startIndex: 0 };
  }
  return { history: await messages(client, sessionID, signal), startIndex: 0 };
}

/**
 * OpenCode forks up to an exclusive message; the daemon selects the last message the fork keeps.
 * The boundary is the message after it, or none when it was the last.
 */
export async function exclusiveForkBoundary(
  client: V2Api,
  sessionID: string,
  throughMessageID: string,
): Promise<string | undefined> {
  const all = await messages(client, sessionID);
  const through = all.findIndex((message) => message.id === throughMessageID);
  if (through < 0) throw new Error("The selected source message is no longer available");
  return all[through + 1]?.id;
}
