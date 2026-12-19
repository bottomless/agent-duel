// A forked session names each copy `<fork message ID>_<seq>`
// (`arena-backend/packages/core/src/session/projector.ts`), so plain string order puts `…_13`
// before `…_9`. A forked chat holds those copies, and its inherited battles are bounded by them.
const FORK_COPY = /^(.+)_(\d+)$/;

export interface MessageOrderKey {
  base: string;
  seq: number;
}

/** Parsed transcript order key for one message ID, reusable across comparisons. */
export function messageOrderKey(id: string): MessageOrderKey {
  const match = FORK_COPY.exec(id);
  return match ? { base: match[1]!, seq: Number(match[2]) } : { base: id, seq: -1 };
}

/** Compares two pre-parsed transcript order keys. */
export function compareMessageOrderKeys(left: MessageOrderKey, right: MessageOrderKey): number {
  if (left.base !== right.base) return left.base < right.base ? -1 : 1;
  return left.seq - right.seq;
}

/** Compares two canonical message IDs in transcript order, fork copies included. */
export function compareMessageIds(left: string, right: string): number {
  return compareMessageOrderKeys(messageOrderKey(left), messageOrderKey(right));
}
