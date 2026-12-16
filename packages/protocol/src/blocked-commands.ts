/**
 * The one rule for which provider commands Agent Duel blocks: all of them but skills. A battle
 * sends its prompt to two contestants, where a command such as `/goal` or `/compact` does not work,
 * so none is listed and a typed one is refused, with Battle on or off.
 */
export function isBlockedCommand(command: { kind?: string }): boolean {
  return command.kind !== "skill";
}

/** The `/name` a message starts with, without the slash. Any text after a slash counts as a name. */
export function leadingCommandName(text: string): string | null {
  return /^\s*\/(\S+)/.exec(text)?.[1] ?? null;
}
