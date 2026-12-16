import { describe, expect, it } from "vitest";
import { buildBaseRelativeDiff } from "./base-relative-diff";
import { threeWayFile } from "./review-fixtures.test-helpers";
import { locateSummaryLink } from "./summary-link";
import type { ThreeWayRow } from "./three-way-diff";

const lines = (...items: string[]) => items.join("\n") + "\n";

function rowsOf(base: string, a: string, b: string): ThreeWayRow[] {
  const result = buildBaseRelativeDiff(threeWayFile({ file: "src/upload.ts", base, a, b }));
  if (result.kind !== "ready") throw new Error(result.message);
  return result.diff.rows;
}

// A replaced the send with a retry; B wrapped it in a try and kept it.
const rows = rowsOf(
  lines("export function upload(file) {", "  return send(file)", "}"),
  lines(
    "export function upload(file) {",
    "  const timeout = 30_000",
    "  return retry(() => send(file, timeout), { attempts: 3 })",
    "}",
  ),
  lines(
    "export function upload(file) {",
    "  try {",
    "    return send(file)",
    "  } catch {",
    '    toast("Upload failed")',
    "  }",
    "}",
  ),
);

describe("locateSummaryLink", () => {
  it("finds an added line by its number on its side", () => {
    const key = locateSummaryLink(rows, {
      side: "a",
      change: "add",
      line: 3,
      text: "  return retry(() => send(file, timeout), { attempts: 3 })",
    });
    const row = rows.find((candidate) => candidate.key === key);
    expect(row?.a?.content).toBe("  return retry(() => send(file, timeout), { attempts: 3 })");
  });

  it("finds a removed line by its number in the base", () => {
    const key = locateSummaryLink(rows, {
      side: "a",
      change: "remove",
      line: 2,
      text: "  return send(file)",
    });
    const row = rows.find((candidate) => candidate.key === key);
    expect(row?.a?.type).toBe("remove");
    expect(row?.base?.lineNumber).toBe(2);
  });

  it("falls back to the line's text when the patch numbered it from another start", () => {
    const key = locateSummaryLink(rows, {
      side: "b",
      change: "add",
      line: 40,
      text: '    toast("Upload failed")',
    });
    const row = rows.find((candidate) => candidate.key === key);
    expect(row?.b?.content).toBe('    toast("Upload failed")');
    expect(row?.b?.lineNumber).toBe(5);
  });

  it("finds nothing for a line that is not one of that side's changes", () => {
    // Unchanged on A, and B's line is not A's.
    expect(
      locateSummaryLink(rows, { side: "a", change: "add", line: 1, text: "export function" }),
    ).toBeNull();
    expect(
      locateSummaryLink(rows, { side: "a", change: "add", line: 9, text: "    toast(" }),
    ).toBeNull();
  });

  it("finds a line the side kept beside the other side's removal of it", () => {
    // A changed the accent and the glow; B changed only the text colour.
    const themeRows = rowsOf(
      lines(
        ":root {",
        "  --accent: #e8944a;",
        "  --text: #f6ead8;",
        "}",
        ".glow { opacity: .16; }",
      ),
      lines(
        ":root {",
        "  --accent: #f2f2f2;",
        "  --text: #f6ead8;",
        "}",
        ".glow { opacity: .09; }",
      ),
      lines(
        ":root {",
        "  --accent: #e8944a;",
        "  --text: #fff4e6;",
        "}",
        ".glow { opacity: .16; }",
      ),
    );
    const kept = locateSummaryLink(themeRows, {
      side: "b",
      change: "keep",
      line: 2,
      text: "  --accent: #e8944a;",
    });
    const row = themeRows.find((candidate) => candidate.key === kept);
    expect([row?.a?.type, row?.b?.type, row?.b?.content]).toEqual([
      "remove",
      "context",
      "  --accent: #e8944a;",
    ]);
    // By its text, when the number is off.
    const moved = locateSummaryLink(themeRows, {
      side: "b",
      change: "keep",
      line: 40,
      text: ".glow { opacity: .16; }",
    });
    expect(themeRows.find((candidate) => candidate.key === moved)?.base?.lineNumber).toBe(5);
    // B changed its text colour, so it kept nothing there.
    expect(
      locateSummaryLink(themeRows, {
        side: "b",
        change: "keep",
        line: 3,
        text: "  --text: #f6ead8;",
      }),
    ).toBeNull();
  });
});
