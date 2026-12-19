import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { Nodes } from "mdast";

// A later definition can resolve even a currently plain-text shortcut reference.
// Keep its entire containing block, and all definitions, in the shared tail.
// HTML normalization likewise needs the complete enclosing source.
function needsDocumentContext(node: Nodes): boolean {
  if (node.type === "html" || node.type === "definition") return true;
  if (node.type === "linkReference" || node.type === "imageReference") return true;
  if (node.type === "text" && node.value.includes("[")) return true;
  return "children" in node && node.children.some(needsDocumentContext);
}

export interface StreamingMarkdownSplitState {
  completeLines: string | null;
  boundary: number;
  singleBlockType: string | null;
}

export function createStreamingMarkdownSplitState(): StreamingMarkdownSplitState {
  return { completeLines: null, boundary: 0, singleBlockType: null };
}

// A paragraph continuation line cannot close or open a block without a blank line or an
// interrupting marker. Skipping the parse for plain continuation lines keeps long paragraphs
// linear while producing the same boundary as a fresh parse.
function appendedLinesBreakParagraph(appended: string): boolean {
  if (/^(?:[ \t]*\r?\n)/.test(appended) || /\n[ \t]*\r?\n/.test(appended)) return true;
  return /^[ \t]{0,3}(?:[#>\-*+_`~|<=:[\]]|\d{1,9}[.)](?:\s|$))/m.test(appended);
}

/**
 * An unclosed top-level fence consumes every later line as one mutable block, so no parse is
 * needed to know the boundary stays where it was. Streaming code blocks stay O(new lines).
 */
function startsWithUnclosedFence(source: string): boolean {
  if (source.length === 0) return false;
  let lineEnd = source.indexOf("\n");
  if (lineEnd === -1) lineEnd = source.length;
  let firstLine = source.slice(0, lineEnd);
  if (firstLine.endsWith("\r")) firstLine = firstLine.slice(0, -1);
  const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(firstLine);
  if (!open) return false;
  const marker = open[1]!;
  if (marker[0] === "`" && open[2]!.includes("`")) return false;
  let position = lineEnd + 1;
  while (position <= source.length) {
    let next = source.indexOf("\n", position);
    if (next === -1) next = source.length;
    let line = source.slice(position, next);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length) {
      return false;
    }
    if (next === source.length) break;
    position = next + 1;
  }
  return true;
}

/** The last parsed block and unfinished line are mutable; earlier blocks are closed. */
export function splitStreamingMarkdown(
  text: string,
  streaming: boolean,
  state?: StreamingMarkdownSplitState,
) {
  if (!streaming) return { head: text, tail: "" };
  const completeLines = text.slice(0, text.lastIndexOf("\n") + 1);
  let boundary = 0;
  if (
    state &&
    state.completeLines !== null &&
    completeLines.startsWith(state.completeLines) &&
    state.boundary <= completeLines.length
  ) {
    if (completeLines === state.completeLines) {
      return { head: text.slice(0, state.boundary), tail: text.slice(state.boundary) };
    }
    // Blocks before the previous boundary are closed and context-free. Only the
    // suffix after them can grow or change, so parse that instead of the whole text.
    const base = state.boundary;
    const suffix = completeLines.slice(base);
    if (state.singleBlockType === "paragraph") {
      const previous = state.completeLines;
      const appended = completeLines.slice(previous.length);
      if (
        appended.length > 0 &&
        !/\n[ \t]*\r?\n$/.test(previous) &&
        !appendedLinesBreakParagraph(appended)
      ) {
        state.completeLines = completeLines;
        return { head: text.slice(0, base), tail: text.slice(base) };
      }
    }
    if (startsWithUnclosedFence(suffix)) {
      state.completeLines = completeLines;
      state.boundary = base;
      state.singleBlockType = null;
      return { head: text.slice(0, base), tail: text.slice(base) };
    }
    const tree = fromMarkdown(suffix, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    });
    boundary = base;
    for (let index = 0; index < tree.children.length - 1; index++) {
      if (needsDocumentContext(tree.children[index])) break;
      const nextStart = tree.children[index + 1].position!.start.offset!;
      boundary = base + suffix.lastIndexOf("\n", nextStart - 1) + 1;
    }
    state.completeLines = completeLines;
    state.boundary = boundary;
    state.singleBlockType = tree.children.length === 1 ? tree.children[0]!.type : null;
    return { head: text.slice(0, boundary), tail: text.slice(boundary) };
  }
  let singleBlockType: string | null = null;
  if (!startsWithUnclosedFence(completeLines)) {
    const tree = fromMarkdown(completeLines, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    });
    singleBlockType = tree.children.length === 1 ? tree.children[0]!.type : null;
    for (let index = 0; index < tree.children.length - 1; index++) {
      if (needsDocumentContext(tree.children[index])) break;
      // mdast starts some nodes after their indentation; the next parser needs it too.
      const nextStart = tree.children[index + 1].position!.start.offset!;
      boundary = completeLines.lastIndexOf("\n", nextStart - 1) + 1;
    }
  }
  if (state) {
    state.completeLines = completeLines;
    state.boundary = boundary;
    state.singleBlockType = singleBlockType;
  }
  return { head: text.slice(0, boundary), tail: text.slice(boundary) };
}
