import { parseDocument } from "yaml";

/**
 * Claude Code reads a frontmatter value that is not valid YAML on its own line, such as
 * `description: Use this agent when: …` or `argument-hint: [system] [--source <path>]`, by quoting
 * it. rulesync parses Claude Code agents and commands strictly, as of 43.20, so one such file costs
 * every agent or command of its plugin; Anthropic's pr-review-toolkit and code-modernization each
 * ship one. rulesync repairs skills alone, and only values with a colon (`repairFrontmatterLine`).
 */

/** A top-level `key: value` line. A `description` is always top-level. */
const TOP_LEVEL_ENTRY = /^([A-Za-z_][\w.-]*):[^\S\r\n]+(\S.*)$/;
/** Quoted values, anchors, aliases, tags and block scalars are left as they are. */
const LEFT_ALONE_PREFIX = /^["'&*!|>]/;

/** Cuts a plain value at its inline comment, so the comment never ends up inside the quotes. */
function stripInlineComment(value: string): string {
  for (let index = 1; index < value.length; index++) {
    if (value[index] === "#" && /\s/.test(value[index - 1] ?? "")) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value.trimEnd();
}

function repairLine(line: string): string {
  const carriageReturn = line.endsWith("\r") ? "\r" : "";
  const bare = carriageReturn ? line.slice(0, -1) : line;
  const match = TOP_LEVEL_ENTRY.exec(bare);
  if (!match) return line;
  const [, key = "", raw = ""] = match;
  if (LEFT_ALONE_PREFIX.test(raw)) return line;
  if (parseDocument(bare).errors.length === 0) return line;
  return `${key}: ${JSON.stringify(stripInlineComment(raw))}${carriageReturn}`;
}

/** `content` with those values quoted, or null when its frontmatter needs no repair. */
export function repairFrontmatter(content: string): string | null {
  if (!content.startsWith("---")) return null;
  const openingEnd = content.indexOf("\n");
  if (openingEnd < 0 || content.slice(3, openingEnd).trim() !== "") return null;
  const blockStart = openingEnd + 1;
  // gray-matter, which rulesync uses, ends the block at the first `\n---`.
  const blockEnd = content.indexOf("\n---", openingEnd);
  if (blockEnd < blockStart) return null;
  const block = content.slice(blockStart, blockEnd);
  // Only a block that fails as a whole: a valid multi-line list has lines that fail on their own.
  if (parseDocument(block).errors.length === 0) return null;
  const repaired = block.split("\n").map(repairLine).join("\n");
  if (repaired === block) return null;
  return content.slice(0, blockStart) + repaired + content.slice(blockEnd);
}
