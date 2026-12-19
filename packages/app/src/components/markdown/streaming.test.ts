import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createStreamingMarkdownSplitState, splitStreamingMarkdown } from "./streaming";

describe("native streaming Markdown", () => {
  it("keeps completed messages together for selection", () => {
    const text = "First.\n\nSecond.\n\nThird.";
    expect(splitStreamingMarkdown(text, false)).toEqual({ head: text, tail: "" });
  });
  it("commits earlier blocks only after the following source line is complete", () => {
    expect(splitStreamingMarkdown("First.\n\nSecond", true).head).toBe("");
    expect(splitStreamingMarkdown("First.\n\nSecond\n", true)).toEqual({
      head: "First.\n\n",
      tail: "Second\n",
    });
  });
  it.each([
    "- one\n\n- two\n",
    "> first\n> second\n",
    "Title\n---\n",
    "```mermaid\ngraph LR\nA --> B\n```\n",
    "- one\n  - nested\n\n    paragraph\n",
    "    indented code\n\n    still code\n",
    "| A | B |\n| --- | --- |\n| x | y |\n",
    "```ts\nconst value = 1;\n```\n",
    "<div>\nbody\n\nmore\n</div>\n",
    "[label]\n\n[label]: /target\n",
    "[label]: /target\n\n[label]\n",
  ])("keeps an unfinished construct together: %s", (block) => {
    const prefix = "Introduction.\n\n";
    const source = prefix + block;
    const split = splitStreamingMarkdown(source, true);
    expect(split.head.length).toBeLessThanOrEqual(prefix.length);
    expect(split.head + split.tail).toBe(source);
    let previous = 0;
    for (let end = 0; end <= source.length; end++) {
      const prefixSplit = splitStreamingMarkdown(source.slice(0, end), true);
      expect(prefixSplit.head.length, `prefix ${end} of ${source}`).toBeGreaterThanOrEqual(
        previous,
      );
      previous = prefixSplit.head.length;
    }
  });
  it("preserves the indentation that controls fence content and list continuation", () => {
    for (const tail of ["   ```ts\n   const n = 1;\n", "   - first\n     continued\n"]) {
      expect(splitStreamingMarkdown(`Intro.\n\n${tail}`, true)).toEqual({
        head: "Intro.\n\n",
        tail,
      });
    }
  });
  it("keeps unresolved references and HTML in the tail even after later blocks", () => {
    for (const block of ["[label]", "[label]: /target", "<div>body</div>"]) {
      expect(splitStreamingMarkdown(`Intro.\n\n${block}\n\nNext.\n\nEnd.\n`, true).head).toBe(
        "Intro.\n\n",
      );
    }
  });
  it("never retreats or loses source across every prefix of mixed Markdown", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    let previous = 0;
    for (let end = 0; end <= fixture.length; end++) {
      const text = fixture.slice(0, end);
      const { head, tail } = splitStreamingMarkdown(text, true);
      expect(head.length, `prefix ${end}`).toBeGreaterThanOrEqual(previous);
      expect(head + tail).toBe(text);
      previous = head.length;
    }
    expect(previous).toBeGreaterThan(1000);
  }, 15000);
  it("keeps the same split when state is reused across streaming prefixes", () => {
    const fixture = readFileSync(new URL("./streaming.fixture.md", import.meta.url), "utf8");
    const state = createStreamingMarkdownSplitState();
    for (let end = 0; end <= fixture.length; end++) {
      const text = fixture.slice(0, end);
      expect(splitStreamingMarkdown(text, true, state), `prefix ${end}`).toEqual(
        splitStreamingMarkdown(text, true),
      );
    }
  }, 15000);
  it("keeps an open code fence with tag-like code in the tail without reparsing", () => {
    const source = [
      "Intro.",
      "",
      "```ts",
      "const value = new Map<string, Array<number>>();",
      "",
      'const next = value.get("key");',
      "",
      "```",
      "",
      "Following paragraph.",
      "",
    ].join("\n");
    const state = createStreamingMarkdownSplitState();
    for (let end = 0; end <= source.length; end += 2) {
      const text = source.slice(0, end);
      expect(splitStreamingMarkdown(text, true, state), `prefix ${end}`).toEqual(
        splitStreamingMarkdown(text, true),
      );
    }
    expect(splitStreamingMarkdown("Intro.\n\n```ts\nconst x: Foo<Bar> = 1;\n\n", true)).toEqual({
      head: "Intro.\n\n",
      tail: "```ts\nconst x: Foo<Bar> = 1;\n\n",
    });
  });
  it("starts over when the source is replaced instead of extended", () => {
    const state = createStreamingMarkdownSplitState();
    splitStreamingMarkdown("Intro.\n\nNext\n", true, state);
    expect(splitStreamingMarkdown("Other.\n\nMore\n", true, state)).toEqual(
      splitStreamingMarkdown("Other.\n\nMore\n", true),
    );
  });
  it("keeps the same split across CRLF, setext, list and table interruptions", () => {
    const sources = [
      "Intro.\r\n\r\n```ts\r\nconst x = a < b;\r\n```\r\n\r\nNext.\r\n",
      "Intro.\n\nFirst line\nSecond line\n---\n\nNext.\n",
      "Intro.\n\nParagraph line\n- item\n\nNext.\n",
      "Intro.\n\nParagraph line\n| A | B |\n| - | - |\n| x | y |\n\nNext.\n",
      "Intro.\n\nParagraph line\n\nNext paragraph\nmore text\n\nEnd.\n",
    ];
    for (const source of sources) {
      const state = createStreamingMarkdownSplitState();
      for (let end = 0; end <= source.length; end += 1) {
        const text = source.slice(0, end);
        expect(splitStreamingMarkdown(text, true, state), `prefix ${end} of ${source}`).toEqual(
          splitStreamingMarkdown(text, true),
        );
      }
    }
  }, 15000);
});
