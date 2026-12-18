/**
 * A message that changes the chat or a contestant at once and is never sent to a model: a
 * compaction, or a goal paused or cleared. It starts no battle and waits in no queue, so the app
 * shows neither for it. The engine decides what each command does.
 */
export function isArenaSessionCommand(text: string): boolean {
  const words = text.trim();
  if (/^\/(?:compact|summarize)(?:\s|$)/.test(words)) return true;
  const goal = /^\/goal\s+([\s\S]+)$/.exec(words)?.[1];
  // The goal plugin takes a pair of quotes off first (`unquote` in its goal.ts).
  const quoted = goal && /^(?:"([\s\S]*)"|'([\s\S]*)'|“([\s\S]*)”|‘([\s\S]*)’)$/.exec(goal);
  const control = quoted ? quoted.slice(1).find((part) => part !== undefined) : goal;
  return /^(?:pause|clear)$/i.test(control?.trim() ?? "");
}
