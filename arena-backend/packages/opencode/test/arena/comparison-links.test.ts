import { describe, expect, test } from "bun:test"
import { linkReport } from "@/arena/comparison-links"

function patch(file: string, hunk: string) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${hunk}`
}

// Base: `export async function upload(file: File) {`, `  return send(file)`, `}`.
const baseToA = patch(
  "src/upload.ts",
  [
    "@@ -1,3 +1,4 @@",
    " export async function upload(file: File) {",
    "-  return send(file)",
    "+  const timeout = 30_000",
    "+  return retry(() => send(file, timeout), { attempts: 3 })",
    " }",
    "",
  ].join("\n"),
)
const baseToB = [
  patch(
    "src/upload.ts",
    [
      "@@ -1,3 +1,7 @@",
      " export async function upload(file: File) {",
      "-  return send(file)",
      "+  try {",
      "+    return await send(file)",
      "+  } catch {",
      '+    toast("Upload failed")',
      "+  }",
      " }",
      "",
    ].join("\n"),
  ),
  patch(
    "src/strings.ts",
    ["@@ -1 +1 @@", '-export const failed = "Error"', '+export const failed = "Upload failed"', ""].join("\n"),
  ),
].join("")
const patches = { baseToA, baseToATruncated: false, baseToB, baseToBTruncated: false }

const brief = [
  "Agent A retries a failed upload; Agent B shows the error at once.",
  "",
  "| Aspect | Agent A | Agent B |",
  "|---|---|---|",
  "| Failed upload | Retries three times | Shows the error |",
  "| Timeout | 30 seconds | no change |",
].join("\n")

describe("linkReport", () => {
  test("takes the Where lines off the report and links each value to the changed line they name", () => {
    const report = [
      brief,
      "",
      "Where 1A: `src/upload.ts` `return retry(() => send(file, timeout), { attempts: 3 })`",
      'Where 1B: `src/upload.ts` `toast("Upload failed")`',
      "Where 2A: `src/upload.ts` `return send(file)`",
    ].join("\n")
    expect(linkReport(report, patches)).toEqual({
      output: brief,
      links: [
        {
          row: 0,
          side: "a",
          file: "src/upload.ts",
          change: "add",
          line: 3,
          text: "  return retry(() => send(file, timeout), { attempts: 3 })",
        },
        { row: 0, side: "b", file: "src/upload.ts", change: "add", line: 5, text: '    toast("Upload failed")' },
        // A removed line is numbered in the base.
        { row: 1, side: "a", file: "src/upload.ts", change: "remove", line: 2, text: "  return send(file)" },
      ],
    })
  })

  test("leaves a report without Where lines exactly as the judge wrote it", () => {
    const report = `${brief}\n\n\n`
    expect(linkReport(report, patches).output).toBe(report)
  })

  test("links nothing for a line that is not one of that side's changed lines", () => {
    const report = [
      brief,
      "",
      // B's line, placed under A.
      'Where 1A: `src/upload.ts` `toast("Upload failed")`',
      // A line both sides kept.
      "Where 1B: `src/upload.ts` `export async function upload(file: File) {`",
      "Where 2A: `src/upload.ts` `const timeout = 60_000`",
    ].join("\n")
    expect(linkReport(report, patches)).toEqual({ output: brief, links: [] })
  })

  test("reads a place the way models write it: a bare or partial path, the patch's sign, an ellipsis", () => {
    const report = [
      brief,
      "",
      "- **Where 1A:** upload.ts: `return retry(...{ attempts: 3 })`",
      'Where 1B — `./src/upload.ts:5` `+    toast("Upload failed")`',
      "Where 2A: `a/src/upload.ts` `+  const timeout = 30_000`",
    ].join("\n")
    const { output, links } = linkReport(report, patches)
    expect(output).toBe(brief)
    expect(links.map((link) => [link.row, link.side, link.change, link.line])).toEqual([
      [0, "a", "add", 3],
      [0, "b", "add", 5],
      [1, "a", "add", 2],
    ])
  })

  test("matches a line the judge retyped, with straight quotes or backticks escaped in its code span", () => {
    const messages = patch(
      "src/messages.ts",
      [
        "@@ -1 +1,2 @@",
        "-export const busy = 'Try later'",
        "+export const busy = (who: string) => `${who} isn’t free yet`",
        "+export const done = 'Saved'",
        "",
      ].join("\n"),
    )
    const report = [
      brief,
      "",
      "Where 1A: `src/messages.ts` `export const busy = (who: string) => \\`${who} isn't free yet\\``",
    ].join("\n")
    const { links } = linkReport(report, { ...patches, baseToA: messages })
    expect(links.map((link) => [link.file, link.line])).toEqual([["src/messages.ts", 1]])
  })

  test("never links an import, and counts past one so the lines after it keep their numbers", () => {
    const withImport = patch(
      "src/upload.ts",
      [
        "@@ -1,3 +1,5 @@",
        '+import { retry } from "./retry"',
        " export async function upload(file: File) {",
        "-  return send(file)",
        "+  const timeout = 30_000",
        "+  return retry(() => send(file, timeout), { attempts: 3 })",
        " }",
        "",
      ].join("\n"),
    )
    const report = [
      brief,
      "",
      'Where 1A: `src/upload.ts` `import { retry } from "./retry"`',
      "Where 2A: `src/upload.ts` `const timeout = 30_000`",
    ].join("\n")
    const { links } = linkReport(report, { ...patches, baseToA: withImport })
    // Row 1's place is an import, and "Retries three times" quotes no code to fall back on.
    expect(links.map((link) => [link.row, link.line])).toEqual([[1, 3]])

    // The names inside an import's braces are the import too, until the brace closes.
    const multiline = patch(
      "src/upload.ts",
      [
        "@@ -1,3 +1,7 @@",
        "+import {",
        "+  retry,",
        '+} from "./retry"',
        "+const attempts = retry.count",
        " export async function upload(file: File) {",
        "-  return send(file)",
        "+  return retry(() => send(file), { attempts })",
        " }",
        "",
      ].join("\n"),
    )
    const named = [brief, "", "Where 1A: `src/upload.ts` `retry,`"].join("\n")
    expect(linkReport(named, { ...patches, baseToA: multiline }).links).toEqual([])
    const after = [brief, "", "Where 1A: `src/upload.ts` `const attempts = retry.count`"].join("\n")
    expect(linkReport(after, { ...patches, baseToA: multiline }).links.map((link) => link.line)).toEqual([4])
  })

  test("reads places listed under a Where heading", () => {
    const report = [
      brief,
      "",
      "Where:",
      "1A: `src/upload.ts` `const timeout = 30_000`",
      '1B: `src/upload.ts` `toast("Upload failed")`',
    ].join("\n")
    const { output, links } = linkReport(report, patches)
    expect(output).toBe(brief)
    expect(links.map((link) => [link.row, link.side, link.line])).toEqual([
      [0, "a", 2],
      [0, "b", 5],
    ])
  })

  test("takes a whole line from another file when the code is changed only there", () => {
    const report = [brief, "", 'Where 1B: `src/upload.ts` `export const failed = "Upload failed"`'].join("\n")
    expect(linkReport(report, patches).links).toEqual([
      {
        row: 0,
        side: "b",
        file: "src/strings.ts",
        change: "add",
        line: 1,
        text: 'export const failed = "Upload failed"',
      },
    ])
    // Part of a line could be in any file, so the named file must hold it.
    const partial = [brief, "", "Where 1B: `src/upload.ts` `export const failed`"].join("\n")
    expect(linkReport(partial, patches).links).toEqual([])
  })

  test("links a file named without a line only when the side changed it in one spot", () => {
    const report = [brief, "", "Where 1A: `src/upload.ts`", "Where 1B: `src/upload.ts` `}`"].join("\n")
    expect(linkReport(report, patches).links.map((link) => [link.side, link.change, link.line])).toEqual([
      ["a", "remove", 2],
      ["b", "remove", 2],
    ])
  })

  test("links a value through the code it quotes when that code is changed in one file of its side", () => {
    const quoting = [
      "A retries; B shows the error.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      "| Timeout | `30_000` ms | no change |",
      "| Failed upload | `retry` | Shows `Upload failed` |",
      "| Argument | `fn` | no change |",
      "| Message | no change | Says “Upload failed” |",
      '| Wrapper | no change | Wraps the send in "try {" |',
    ].join("\n")
    // `Upload failed` is changed in two of B's files, so it names no one place; `fn` is too short to.
    // Quoted text links as code does.
    expect(linkReport(quoting, patches).links.map((link) => [link.row, link.side, link.line])).toEqual([
      [0, "a", 2],
      [1, "a", 3],
      [4, "b", 2],
    ])
  })

  test("links code the judge spaced differently, and one edit made in several files to the first", () => {
    const page = (file: string) =>
      patch(
        file,
        [
          "@@ -1,3 +1,3 @@",
          " <!doctype html>",
          '-<html lang="en" data-theme="dark">',
          "-    header { background: rgba(23, 17, 14, .82); }",
          '+<html lang="en" data-theme="black">',
          "+    header { background: rgba(0, 0, 0, .78); }",
          "",
        ].join("\n"),
      )
    const report = [
      "Both turned the palette black; B also renamed the theme.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      '| Theme attribute | no change | Changed to `data-theme="black"` |',
      "| Header background | no change | `rgba(0,0,0,.78)`, more transparent |",
    ].join("\n")
    const { links } = linkReport(report, {
      ...patches,
      baseToB: [page("index.html"), page("subscription.html")].join(""),
    })
    expect(links.map((link) => [link.row, link.side, link.file, link.line])).toEqual([
      [0, "b", "index.html", 2],
      [1, "b", "index.html", 3],
    ])
  })

  // Base: `:root {`, `  --accent: #e8944a;`, `  --text: #f6ead8;`, `}`, `.glow { background: rgba(232, 148, 74, .16); }`.
  const silver = patch(
    "index.html",
    [
      "@@ -1,5 +1,5 @@",
      " :root {",
      "-  --accent: #e8944a;",
      "+  --accent: #f2f2f2;",
      "   --text: #f6ead8;",
      " }",
      "-.glow { background: rgba(232, 148, 74, .16); }",
      "+.glow { background: rgba(255, 255, 255, .09); }",
      "",
    ].join("\n"),
  )
  const cream = patch(
    "index.html",
    [
      "@@ -1,4 +1,4 @@",
      " :root {",
      "   --accent: #e8944a;",
      "-  --text: #f6ead8;",
      "+  --text: #fff4e6;",
      " }",
      "",
    ].join("\n"),
  )

  test("links a value its Kept line marks to the code its side kept, beside the other side's change", () => {
    // The values' words, here Polish, say nothing to the linker: the Kept lines do.
    const brief = [
      "A przechodzi na srebro, B zostaje przy bursztynie.",
      "",
      "| Aspekt | Agent A | Agent B |",
      "|---|---|---|",
      "| Akcent | Srebrny `#f2f2f2` | Bursztynowy `#e8944a` |",
      "| Poświata | Biała | bez zmian |",
    ].join("\n")
    const report = [
      brief,
      "",
      "Kept 1B: `index.html` `--accent: #e8944a;`",
      "Kept 2B: `index.html` `.glow { background: rgba(232, 148, 74, .16); }`",
    ].join("\n")
    const { output, links } = linkReport(report, { ...patches, baseToA: silver, baseToB: cream })
    expect(output).toBe(brief)
    expect(links.map((link) => [link.row, link.side, link.change, link.line, link.text])).toEqual([
      [0, "a", "add", 2, "  --accent: #f2f2f2;"],
      [0, "b", "keep", 2, "  --accent: #e8944a;"],
      [1, "b", "keep", 5, ".glow { background: rgba(232, 148, 74, .16); }"],
    ])
  })

  test("links a 'no change' value to the code its side kept, from a Kept line or a Kept heading", () => {
    const brief = [
      "A went silver; B kept the amber.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      "| Accent | Silver `#f2f2f2` | no change |",
    ].join("\n")
    const listings = [
      ["Kept 1B: `index.html` `--accent: #e8944a;`"],
      ["**Kept:**", "- 1B: `index.html` `--accent: #e8944a;`"],
    ]
    for (const places of listings) {
      const { output, links } = linkReport([brief, "", ...places].join("\n"), {
        ...patches,
        baseToA: silver,
        baseToB: cream,
      })
      expect(output).toBe(brief)
      expect(links.map((link) => [link.row, link.side, link.change, link.line])).toEqual([
        [0, "a", "add", 2],
        [0, "b", "keep", 2],
      ])
    }
  })

  test("takes a line its side kept only from a Kept line, and only where its patch is whole", () => {
    const report = (value: string, place: string) =>
      [
        "A went silver.",
        "",
        "| Aspect | Agent A | Agent B |",
        "|---|---|---|",
        `| Accent | no change | ${value} |`,
        "",
        place,
      ].join("\n")
    const kept = { ...patches, baseToA: silver, baseToB: cream }
    // A Where line is about the side's own change, which a line it kept shows none of, whatever
    // the value's words say.
    const where = linkReport(report("Kept amber `#e8944a`", "Where 1B: `index.html` `--accent: #e8944a;`"), kept)
    expect(where.links).toEqual([])
    // B removed the cream it claims to keep, so the value opens that change.
    const removed = linkReport(report("Kept cream `#f6ead8`", "Kept 1B: `index.html` `--text: #f6ead8;`"), kept)
    expect(removed.links.map((link) => link.change)).toEqual(["remove"])
    const cut = patch("src/strings.ts", ["@@ -1 +1 @@", '-export const failed = "Error"', ""].join("\n"))
    const truncated = { ...kept, baseToB: cut, baseToBTruncated: true }
    expect(linkReport(report("Kept amber", "Kept 1B: `index.html` `--accent: #e8944a;`"), truncated).links).toEqual([])
  })

  test("takes the lines that name the row's aspect when the code a value quotes is spread over files", () => {
    const page = (file: string, end: string) =>
      patch(
        file,
        [
          "@@ -1,3 +1,3 @@",
          " :root {",
          "-  --accent: #e8944a;",
          `-  --grad: linear-gradient(#e8944a, ${end});`,
          "+  --accent: #f2f2f2;",
          `+  --grad: linear-gradient(#f2f2f2, ${end});`,
          "",
        ].join("\n"),
      )
    const report = [
      "A went silver.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      "| Accent colors | Silver `#f2f2f2` | no change |",
      "| Shading | Silver `#f2f2f2` | no change |",
    ].join("\n")
    const { links } = linkReport(report, {
      ...patches,
      baseToA: [page("index.html", "#ffffff"), page("subscription.html", "#eeeeee")].join(""),
    })
    expect(links.map((link) => [link.row, link.file, link.line])).toEqual([[0, "index.html", 2]])
  })

  test("takes no quoted words from inside a value's code", () => {
    const meta = patch(
      "index.html",
      [
        "@@ -1,2 +1,2 @@",
        " <!doctype html>",
        '-<meta name="color-scheme" content="light">',
        '+<meta name="color-scheme" content="dark">',
        "",
      ].join("\n"),
    )
    const report = [
      "B renamed the theme; A left it.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      '| Theme attribute | Left `data-theme="dark"` unchanged | no change |',
    ].join("\n")
    expect(linkReport(report, { ...patches, baseToA: meta }).links).toEqual([])
  })

  test("links words a value quotes only where a string holds them, not a comment", () => {
    const reply = patch(
      "src/reply.ts",
      [
        "@@ -1 +1,3 @@",
        " send()",
        "+// Marks the Reply sent state once the send succeeds",
        '+notify("Reply sent")',
        "",
      ].join("\n"),
    )
    const report = [
      "Agent A confirms a reply.",
      "",
      "| Aspect | Agent A | Agent B |",
      "|---|---|---|",
      '| Confirmation | Says "Reply sent" | no change |',
    ].join("\n")
    const { links } = linkReport(report, { ...patches, baseToA: reply })
    expect(links.map((link) => [link.file, link.line])).toEqual([["src/reply.ts", 3]])
  })

  test("gives a 'no change' value no link to a change, whatever Where line the judge wrote", () => {
    const report = [brief, "", "Where 2B: `src/upload.ts` `return await send(file)`"].join("\n")
    expect(linkReport(report, patches).links).toEqual([])
  })

  test("counts rows as the app shows them, with a pipe inside code kept in its cell", () => {
    const report = [
      "A pipes; B does not.",
      "",
      "| Aspect | Agent A | Agent B |",
      "| :-- | :-- | :-- |",
      "| Command | `a | b` | no change |",
      "|---|---|---|",
      "| Timeout | 30 seconds | no change |",
      "",
      "Where 2A: `src/upload.ts` `const timeout = 30_000`",
    ].join("\n")
    expect(linkReport(report, patches).links.map((link) => [link.row, link.side])).toEqual([[1, "a"]])
  })

  test("still takes the Where lines off a report without a table", () => {
    const report = "Both agents did the same.\n\nWhere 1A: `src/upload.ts` `const timeout = 30_000`"
    expect(linkReport(report, patches)).toEqual({ output: "Both agents did the same.", links: [] })
  })
})
