import { Parser } from "htmlparser2";
import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes } from "mdast";

const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const HTML = new RegExp(
  String.raw`(?<!\\)(?:<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code\s*>|<summary\b[^>]*>[\s\S]*?<\/summary\s*>|${TAG})`,
  "gi",
);
const BLOCK_TAGS = new Set([
  "div",
  "p",
  "table",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
]);
const EMPHASIS: Readonly<Record<string, string>> = { b: "**", strong: "**", i: "*", em: "*" };

interface SourceRange {
  start: number;
  end: number;
}

const HTML_CANDIDATE = /<[!/?A-Za-z]/g;

function collectCodeRanges(source: string): SourceRange[] {
  const fences: SourceRange[] = [];
  let lineStart = 0;
  let fence: { character: string; length: number; start: number } | null = null;
  while (lineStart <= source.length) {
    let lineEnd = source.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = source.length;
    let line = source.slice(lineStart, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence.character && close[1]!.length >= fence.length) {
        fences.push({ start: fence.start, end: lineEnd });
        fence = null;
      }
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (open) {
        const marker = open[1]!;
        if (!(marker[0] === "`" && open[2]!.includes("`"))) {
          fence = { character: marker[0]!, length: marker.length, start: lineStart };
        }
      }
    }
    if (lineEnd === source.length) break;
    lineStart = lineEnd + 1;
  }
  if (fence) fences.push({ start: fence.start, end: source.length });
  const ranges = [...fences];

  // Inline code spans on one line outside fences, pairing backtick runs of equal length.
  // A span across a line break is left out so an unclosed backtick cannot swallow HTML in a
  // later block; when a tag is not clearly inside code, the full Markdown parse decides.
  const scanLine = (start: number, end: number) => {
    const runs: { start: number; end: number }[] = [];
    let index = start;
    while (index < end) {
      if (source.charCodeAt(index) !== 96) {
        index += 1;
        continue;
      }
      let runEnd = index + 1;
      while (runEnd < end && source.charCodeAt(runEnd) === 96) runEnd += 1;
      runs.push({ start: index, end: runEnd });
      index = runEnd;
    }
    if (runs.length < 2) return;
    const nextSame: number[] = Array.from({ length: runs.length }, () => -1);
    const nextByLength = new Map<number, number>();
    for (let run = runs.length - 1; run >= 0; run -= 1) {
      const length = runs[run]!.end - runs[run]!.start;
      const next = nextByLength.get(length);
      if (next !== undefined) nextSame[run] = next;
      nextByLength.set(length, run);
    }
    let run = 0;
    while (run < runs.length) {
      const close = nextSame[run]!;
      if (close < 0) {
        run += 1;
        continue;
      }
      ranges.push({ start: runs[run]!.start, end: runs[close]!.end });
      run = close + 1;
    }
  };
  const scanGap = (start: number, end: number) => {
    let position = start;
    while (position < end) {
      let lineEnd = position;
      while (lineEnd < end) {
        const code = source.charCodeAt(lineEnd);
        if (code === 10 || code === 13) break;
        lineEnd += 1;
      }
      scanLine(position, lineEnd);
      if (lineEnd >= end) break;
      const skipCrLf =
        source.charCodeAt(lineEnd) === 13 &&
        lineEnd + 1 < end &&
        source.charCodeAt(lineEnd + 1) === 10;
      position = lineEnd + (skipCrLf ? 2 : 1);
    }
  };
  let gapStart = 0;
  for (const block of fences) {
    scanGap(gapStart, block.start);
    gapStart = block.end;
  }
  scanGap(gapStart, source.length);
  return ranges.sort((left, right) => left.start - right.start);
}

// HTML inside fenced or inline code is never an HTML node. Skipping the Markdown parse when
// every tag-like run is code avoids reparsing long streamed code blocks on every frame.
function hasHtmlOutsideCode(source: string): boolean {
  if (source.includes("\\`")) return true;
  const ranges = collectCodeRanges(source);
  HTML_CANDIDATE.lastIndex = 0;
  let rangeIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_CANDIDATE.exec(source))) {
    const index = match.index;
    while (rangeIndex < ranges.length && ranges[rangeIndex]!.end <= index) rangeIndex += 1;
    const range = ranges[rangeIndex];
    if (!range || index < range.start) return true;
  }
  return false;
}

/** Convert comment HTML to Markdown while preserving the original spelling of code. */
export function normalizeMarkdownHtml(source: string): string {
  if (!source.includes("<") || !/<[!/?A-Za-z]/.test(source)) return source;
  if (!hasHtmlOutsideCode(source)) return source;
  const htmlRanges: { start: number; end: number }[] = [];
  function findHtml(node: Nodes) {
    if (node.type === "html" && node.position) {
      htmlRanges.push({ start: node.position.start.offset!, end: node.position.end.offset! });
    } else if ("children" in node) node.children.forEach(findHtml);
  }
  findHtml(fromMarkdown(source));
  if (htmlRanges.length === 0) return source;
  const codeRanges: { start: number; end: number }[] = [];
  // Disable HTML parsing so code inside <details> remains visible to the Markdown parser.
  const tree = fromMarkdown(source, {
    extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }],
  });
  function protectCode(node: Nodes) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) codeRanges.push({ start, end });
    } else if ("children" in node) node.children.forEach(protectCode);
  }
  protectCode(tree);
  const links: (string | undefined)[] = [];
  let previousTag: { name: string; end: number } | null = null;
  const convert = (raw: string, offset: number): string => {
    if (codeRanges.some(({ start, end }) => offset >= start && offset < end)) return raw;
    if (raw.startsWith("<!--")) return "";
    const summary = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i.exec(raw);
    if (summary) {
      const title = normalizeMarkdownHtml(summary[1]).trim();
      // A summary is one bold paragraph, even when its HTML title uses headings
      // or several block wrappers. Slice AST blocks so inline code stays literal.
      const inline = fromMarkdown(title)
        .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
        .join(" ");
      return `**${inline}**\n\n`;
    }
    const code = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i.exec(raw);
    if (code)
      return inlineCode(
        code[1].replace(/&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g, (entity) =>
          decodeString(entity),
        ),
      );
    const closing = raw.startsWith("</");
    const name = /^<\/?([\w-]+)/.exec(raw)?.[1].toLowerCase() ?? "";
    // Each gap is inspected once, rather than searching the complete prefix
    // for a preceding tag on every table row or nested block.
    const startsAfterBoundary = previousTag
      ? BLOCK_TAGS.has(previousTag.name) && /^\s*$/.test(source.slice(previousTag.end, offset))
      : /^\s*$/.test(source.slice(0, offset));
    previousTag = { name, end: offset + raw.length };
    if (EMPHASIS[name]) return EMPHASIS[name];
    const boundary = layoutBoundary(name, source, raw, offset, closing, startsAfterBoundary);
    if (boundary !== null) return boundary;
    if (name === "a") return markdownAnchor(raw, closing, links);
    if (name === "img" && !closing) {
      const { src, alt = "" } = attributes(raw);
      return src ? `![${alt.replace(/[[\]\\]/g, "\\$&")}](<${markdownUrl(src)}>)` : alt;
    }
    return "";
  };
  let result = "";
  let cursor = 0;
  for (const range of htmlRanges) {
    if (range.start < cursor) continue;
    result += source.slice(cursor, range.start);
    // Inline HTML code has separate opening/closing AST nodes. Convert the pair
    // together so its contents keep backslashes and get a safe backtick delimiter.
    const paired = /^<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/i.exec(source.slice(range.start));
    const end = paired ? Math.max(range.end, range.start + paired[0].length) : range.end;
    result += source
      .slice(range.start, end)
      .replace(HTML, (raw, offset) => convert(raw, range.start + offset));
    cursor = end;
  }
  return result + source.slice(cursor);
}

function attributes(tag: string): Record<string, string> {
  let result: Record<string, string> = {};
  const parser = new Parser({
    onopentag: (_name, value) => {
      result = value;
    },
  });
  parser.end(tag);
  return result;
}

function markdownUrl(url: string): string {
  return url.replace(/[<>\r\n]/g, (character) => encodeURIComponent(character));
}

function inlineCode(content: string): string {
  const runs = content.match(/`+/g) ?? [];
  const marker = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${marker}${padding}${content}${padding}${marker}`;
}

function markdownAnchor(raw: string, closing: boolean, links: (string | undefined)[]): string {
  if (closing) {
    const href = links.pop();
    return href === undefined ? "" : `](<${markdownUrl(href)}>)`;
  }
  const { href } = attributes(raw);
  links.push(href);
  return href === undefined ? "" : "[";
}

function blockBoundary(
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string {
  if (closing) {
    const following = source.slice(offset + raw.length);
    if (/^\s*$/.test(following) || following.startsWith("\n\n")) return "";
    const nextClosingTag = /^\s*<\/([\w-]+)/.exec(following);
    if (nextClosingTag && BLOCK_TAGS.has(nextClosingTag[1].toLowerCase())) return "";
  } else if (startsAfterBoundary) {
    return "";
  }
  return "\n\n";
}

function layoutBoundary(
  name: string,
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string | null {
  if (name === "br") return closing ? "" : "  \n";
  if (name === "summary") return closing ? "**\n\n" : "**";
  if (name === "details")
    return (closing ? offset + raw.length === source.length : offset === 0) ? "" : "\n\n";
  if (BLOCK_TAGS.has(name)) return blockBoundary(source, raw, offset, closing, startsAfterBoundary);
  if ((name === "td" || name === "th") && closing)
    return /^<t[dh]\b/i.test(source.slice(offset + raw.length)) ? " " : "";
  return null;
}
