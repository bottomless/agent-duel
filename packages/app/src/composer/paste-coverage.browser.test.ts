import { describe, expect, it } from "vitest";
import { PasteCoverage } from "./paste-coverage";

function editor() {
  const input = document.createElement("textarea");
  const coverage = new PasteCoverage();
  coverage.observe(input);
  function edit(kind: string, text: string, from = input.value.length, to = from) {
    input.setSelectionRange(from, to);
    input.dispatchEvent(new InputEvent("beforeinput", { inputType: kind }));
    input.setRangeText(text, from, to, "end");
    input.dispatchEvent(new InputEvent("input", { inputType: kind }));
    return coverage.count(input.value);
  }
  return { input, coverage, edit };
}

describe("whole prompt pastes", () => {
  const paragraph = "a".repeat(400);
  it("counts only the submitted text across several pastes, including selection replacements", () => {
    const { edit } = editor();
    expect(edit("insertText", "typed")).toBe(0);
    expect(edit("insertFromPaste", paragraph)).toBe(0);
    expect(edit("insertFromPaste", "word", 0, 5)).toBe(404);
    expect(edit("insertFromPaste", "\nmore")).toBe(409);
    expect(edit("insertText", "!")).toBe(0);
  });
  it("never counts a same-length typed replacement, stale draft, undo or retyped text", () => {
    const { edit, coverage } = editor();
    expect(edit("insertFromPaste", paragraph)).toBe(400);
    expect(coverage.count("b".repeat(400))).toBe(0);
    expect(edit("insertText", "a", 25, 26)).toBe(0);
    expect(edit("insertFromPaste", paragraph, 0, 400)).toBe(400);
    expect(edit("historyUndo", "", 0, 400)).toBe(0);
    expect(edit("insertText", paragraph)).toBe(0);
  });
  it("keeps a paste when a typed prefix is deleted and ignores outer whitespace", () => {
    const { edit } = editor();
    edit("insertText", "review");
    expect(edit("insertFromPaste", " " + paragraph + "  ")).toBe(0);
    expect(edit("deleteContentBackward", "", 0, 6)).toBe(400);
    expect(edit("insertText", " ", 200)).toBe(0);
  });
  it("counts only the actual inserted Markdown and resets on a draft switch", () => {
    const { input, coverage } = editor();
    const inserted = coverage.capture(input);
    input.value = "[docs](https://example.com)";
    inserted(true);
    expect(coverage.count(input.value)).toBe(input.value.length);
    coverage.reset();
    expect(coverage.count(input.value)).toBe(0);
  });
});
