/**
 * A message that changes the chat or a contestant at once and is never sent to a model: a
 * compaction, or a goal paused or cleared. It starts no battle and waits in no queue, so the app
 * shows neither for it. The engine decides what each command does.
 */
export function isArenaSessionCommand(text: string): boolean {
  return /^\/(?:(?:compact|summarize)(?:\s|$)|goal\s+(?:[Pp][Aa][Uu][Ss][Ee]|[Cc][Ll][Ee][Aa][Rr])$)/.test(
    text.trim(),
  );
}
