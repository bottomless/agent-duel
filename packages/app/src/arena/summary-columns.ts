/**
 * The comparison report split along the battle's two columns, so each side's part sits under that
 * side's answer. Since `arena-comparison-v17` the judge writes a brief: one lead sentence about
 * both agents, a table with the columns Aspect, Agent A, Agent B, and a line on a problem both
 * share; the engine appends a Checks row, computed from the commands each agent ran, to that table
 * (`arena/comparison.ts`). Earlier reports open with each agent's sentences under "What each agent
 * did" and put the table under "Where they differ". Nothing enforces either shape, so anything that
 * does not split cleanly returns null and the report is shown whole.
 */
export interface SummaryRow {
  aspect: string;
  a: string;
  b: string;
}

/** A brief: the lead and the note span both columns; each row's values sit under their side. */
export interface SummaryBrief {
  kind: "brief";
  /** The difference most likely to change the choice, written about both agents. */
  lead: string | null;
  rows: SummaryRow[];
  /** The engine's Checks row, its marks coloured when shown. */
  checks: SummaryRow | null;
  /** What follows the table: a problem both results share ("Both: …"). */
  note: string | null;
}

/** A report from before the brief: what each agent did, then where they differ. */
export interface SummarySides {
  kind: "sides";
  /** What Agent A did, without the "Agent A" subject. */
  a: string;
  b: string;
  /** Sentences about both agents, such as a shared mistake. */
  shared: string | null;
  rows: SummaryRow[];
}

export type SummaryColumns = SummaryBrief | SummarySides;

const DIFFER_HEADING = /(?:^|\n)[ \t]*(?:#+[ \t]*)?(?:\*\*)?where they differ(?:\*\*)?:?[ \t]*/i;
const DID_HEADING = /^\s*(?:#+[ \t]*)?(?:\*\*)?what each agent did(?:\*\*)?:?\s*/i;
const CHECKS_ASPECT = /^(?:\*\*)?checks(?:\*\*)?$/i;
// A brief's lead and note are prose. Headings, lists, quotes or code blocks around the table mean
// the judge wrote something else, which reads better whole than squeezed into a sentence.
const BLOCK_MARKDOWN = /^[ \t]*(?:#|[-*+][ \t]|\d+[.)][ \t]|>|```)/m;
const OPENING_QUOTES = new Set(['"', "“"]);
const CLOSING_QUOTES = new Set(['"', "”"]);

export function parseSummaryColumns(report: string): SummaryColumns | null {
  const differ = DIFFER_HEADING.exec(report);
  if (differ) return parseSides(report, differ);
  // An earlier report that lost its "Where they differ" heading is not a brief whose lead says
  // what each agent did.
  if (DID_HEADING.test(report)) return null;
  return parseBrief(report);
}

function parseBrief(report: string): SummaryBrief | null {
  const lines = report.split("\n");
  const first = lines.findIndex(isTableLine);
  if (first === -1) return null;
  let end = first;
  while (end < lines.length && isTableLine(lines[end]!)) end += 1;
  const before = lines.slice(0, first).join("\n").trim();
  const after = lines.slice(end).join("\n").trim();
  // One table: a second one is a shape the columns cannot hold.
  if (lines.slice(end).some(isTableLine)) return null;
  if (BLOCK_MARKDOWN.test(before) || BLOCK_MARKDOWN.test(after)) return null;
  const table = parseRows(lines.slice(first, end));
  if (!table) return null;
  // The engine appends the Checks row last; one the judge wrote anywhere else is an ordinary row.
  const last = table.at(-1);
  const checks = last && CHECKS_ASPECT.test(last.aspect) ? last : null;
  return {
    kind: "brief",
    lead: before ? collapse(before) : null,
    rows: checks ? table.slice(0, -1) : table,
    checks,
    note: after ? collapse(after) : null,
  };
}

function parseSides(report: string, differ: RegExpExecArray): SummarySides | null {
  const didText = report.slice(0, differ.index).replace(DID_HEADING, "");
  const rows = parseRows(report.slice(differ.index + differ[0].length).split("\n"));
  if (!rows) return null;

  const sides: Record<"a" | "b" | "shared", string[]> = { a: [], b: [], shared: [] };
  let owner: keyof typeof sides | null = null;
  for (const raw of splitSentences(collapse(didText))) {
    const sentence = raw.replace(/^\*\*(Agent [AB]|Both|Neither)\*\*/, "$1");
    const next = sentenceOwner(sentence);
    owner = next ?? owner;
    if (!owner) return null;
    sides[owner].push(owner === "shared" ? sentence : withoutSubject(sentence));
  }
  if (sides.a.length === 0 || sides.b.length === 0) return null;
  return {
    kind: "sides",
    a: sides.a.join(" "),
    b: sides.b.join(" "),
    shared: sides.shared.length > 0 ? sides.shared.join(" ") : null,
    rows,
  };
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isTableLine(line: string): boolean {
  return line.trim().startsWith("|");
}

function sentenceOwner(sentence: string): "a" | "b" | "shared" | null {
  if (/^(Both|Neither)\b/.test(sentence)) return "shared";
  if (/^Agent A\b/.test(sentence)) return /^Agent A and Agent B\b/.test(sentence) ? "shared" : "a";
  if (/^Agent B\b/.test(sentence)) return /^Agent B and Agent A\b/.test(sentence) ? "shared" : "b";
  return null;
}

/** "Agent A replaced it" reads "Replaced it" under the Agent A column; "Agent A's change" stays. */
function withoutSubject(sentence: string): string {
  const match = /^Agent [AB] ([a-z])/.exec(sentence);
  if (!match) return sentence;
  return match[1]!.toUpperCase() + sentence.slice(match[0].length);
}

/** Splits at sentence ends outside double quotes and inline code, so quoted copy stays whole. */
function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let inQuote = false;
  let inCode = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "`") inCode = !inCode;
    else if (!inCode && OPENING_QUOTES.has(char) && !inQuote) inQuote = true;
    else if (!inCode && CLOSING_QUOTES.has(char) && inQuote) inQuote = false;
    if (inQuote || inCode || !/[.!?]/.test(char)) continue;
    // A sentence may end on a closing quote: `... "Dream big. Brew bold." with` does not end here,
    // `... with "sleep".` does.
    const after = text.slice(index + 1);
    if (/^\s+(?:\*\*)?[A-Z]/.test(after)) {
      sentences.push(text.slice(start, index + 1).trim());
      start = index + 1;
    }
  }
  const rest = text.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences;
}

function parseRows(source: readonly string[]): SummaryRow[] | null {
  const lines = source.map((line) => line.trim()).filter((line) => line.startsWith("|"));
  const header = lines[0] ? cells(lines[0]) : null;
  if (!header || header.length !== 3) return null;
  if (!/agent a/i.test(header[1]!) || !/agent b/i.test(header[2]!)) return null;
  const rows: SummaryRow[] = [];
  for (const line of lines.slice(1)) {
    if (/^\|[\s:|-]+\|?$/.test(line)) continue;
    const row = cells(line);
    if (row.length !== 3) return null;
    rows.push({ aspect: row[0]!, a: row[1]!, b: row[2]! });
  }
  return rows;
}

/**
 * A row's cells. A pipe inside inline code or escaped as `\|` belongs to its cell: a cell quoting
 * `a | b` would otherwise split the row and send the whole report to the fallback.
 */
function cells(line: string): string[] {
  const row = line.replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const result: string[] = [];
  let current = "";
  let inCode = false;
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!;
    if (char === "\\" && row[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (char === "`") inCode = !inCode;
    if (char === "|" && !inCode) {
      result.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  result.push(current.trim());
  return result;
}
