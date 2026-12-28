/** Pieces shorter than this can match typed text by chance, so they do not count. */
const MIN_PIECE_CHARS = 8;

/**
 * The size of the largest text paste that is still in the message when it is sent. A paste that was
 * deleted, undone or typed over counts for nothing; one that was edited counts for the lines and
 * sentences of it that the message still holds.
 */
export function pastedCharsInMessage(message: string, pastes: readonly string[]): number {
  let largest = 0;
  for (const raw of pastes) {
    const paste = raw.replace(/\r\n?/g, "\n");
    if (paste.length <= largest) continue;
    if (message.includes(paste)) {
      largest = paste.length;
      continue;
    }
    let kept = 0;
    for (const piece of paste.split(/\n|(?<=[.!?;])\s+/)) {
      const text = piece.trim();
      if (text.length >= MIN_PIECE_CHARS && message.includes(text)) kept += text.length;
    }
    largest = Math.max(largest, kept);
  }
  return largest;
}
