import type { Side } from "./domain"
import { filePatches } from "./comparison-evidence"
import type { ComparisonLink } from "./records"

/**
 * Where each value of the brief is in the code, so the app can open that change from the summary.
 *
 * The judge names the place after the table, in lines only the app reads: "Where 2B: `src/upload.ts`
 * `retries: 3,`" gives the file and one added or removed line of B's base patch for row 2's B value,
 * and "Kept 2B: ..." a line A's patch removes that B kept. Those lines leave the report the card
 * shows. A place becomes a link only when its line is what its marker says, one of that side's
 * changed lines or one it kept, so a link never opens code the diff does not show: a model's line
 * numbers cannot be checked, a copied line can. A value the judge gave no usable place for can still
 * link through the code it quotes, when that code is one edit. An import is never a place: it says
 * only that a file uses a name.
 */

interface SidePatches {
  readonly baseToA: string
  readonly baseToATruncated: boolean
  readonly baseToB: string
  readonly baseToBTruncated: boolean
}

interface ChangedLine {
  readonly file: string
  readonly change: "add" | "remove" | "keep"
  readonly line: number
  readonly text: string
  /** Which of the file's hunks holds the line. */
  readonly hunk: number
}

interface Place {
  /** From 0; the judge counts rows from 1. */
  readonly row: number
  readonly side: Side
  /** From a Kept line: code the side kept where the other side changed it. */
  readonly kept: boolean
  readonly file: string
  readonly code: string
}

// "Where 2B: ..." or "Kept 2B: ...", as asked, also in a list item or in bold.
const PLACE = /^(?:[-*]\s+)?(?:\*\*)?(where|kept)\s+(\d{1,2})\s*([ab])\b\s*(?:\*\*)?\s*[:.)\-–—]?\s*(?:\*\*)?\s*(.*)$/i
// "Where:" or "Kept:" over "2B: ..." lines: the same places in a list of their own.
const HEADING = /^(?:#+\s*)?(?:\*\*)?(where|kept|locations?)(?:\*\*)?\s*:?\s*(?:\*\*)?$/i
const ITEM = /^(?:[-*]\s+)?(?:\*\*)?(\d{1,2})\s*([ab])\b\s*(?:\*\*)?\s*[:.)\-–—]\s*(?:\*\*)?\s*(.*)$/i
const SEPARATOR = /^\|[\s:|-]+\|?$/
// The line goes to the app with the link; a minified one is cut.
const MAX_TEXT = 300

export function linkReport(report: string, patches: SidePatches): { output: string; links: ComparisonLink[] } {
  const { output, places } = takePlaces(report)
  const rows = briefRows(output)
  if (!rows) return { output, links: [] }
  const patched: Record<Side, SideLines> = {
    a: changedLines(patches.baseToA, patches.baseToATruncated),
    b: changedLines(patches.baseToB, patches.baseToBTruncated),
  }
  const lines: Record<Side, { changed: ChangedLine[]; kept: ChangedLine[] }> = {
    a: { changed: patched.a.lines, kept: keptLines(patched.a, patched.b) },
    b: { changed: patched.b.lines, kept: keptLines(patched.b, patched.a) },
  }
  const links: ComparisonLink[] = []
  rows.forEach((row, index) => {
    for (const side of ["a", "b"] as const) {
      const { changed, kept } = lines[side]
      const named = places.filter((place) => place.row === index && place.side === side)
      // A value about code the side kept where the other side changed it, such as "Kept amber
      // `#e8944a`" or a 'no change' beside that change, has a Kept line, and its link opens where the
      // other side changed that code: the side's column shows it unchanged beside the change. The
      // marker decides, never the value's words: they are in the user's language, and a Where line on
      // a line the side kept is about the side's own change, which that line shows none of.
      const keeps = named.some((place) => place.kept)
      // A 'no change' value has no change of its side to open, whatever Where line the judge wrote.
      const unchanged = /^no change\b/i.test(row[side])
      if (unchanged && !keeps) continue
      const quoted = quotedCode(row[side])
      const at = (place: Place) => {
        if (place.kept) return locate(kept, place.file, place.code)
        return unchanged ? undefined : locate(changed, place.file, place.code, { byFileAlone: true })
      }
      const quotes = (candidates: readonly ChangedLine[]) => () =>
        quoted
          .map(({ code, words }) =>
            locate(words ? candidates.filter((line) => inString(line.text, code)) : candidates, "", code, {
              aspect: row.aspect,
            }),
          )
          .find((line) => line !== undefined)
      // The judge's places come first, in the order written, then code the value quotes.
      const found = [
        () => named.map(at).find((line) => line !== undefined),
        ...(keeps ? [quotes(kept)] : []),
        ...(unchanged ? [] : [quotes(changed)]),
      ].reduce<ChangedLine | undefined>((line, next) => line ?? next(), undefined)
      if (!found) continue
      links.push({
        row: index,
        side,
        file: found.file,
        change: found.change,
        line: found.line,
        text: found.text.slice(0, MAX_TEXT),
      })
    }
  })
  return { output, links }
}

/** The report without its place lines, and the places they name. */
function takePlaces(report: string) {
  const shown: string[] = []
  const places: Place[] = []
  // What the heading over a list of places says: "Where:" or "Kept:".
  let listing: string | undefined
  for (const line of report.split("\n")) {
    const text = line.trim()
    const marked = PLACE.exec(text)
    const listed = !marked && listing ? ITEM.exec(text) : null
    const entry = marked ? marked.slice(1) : listed ? [listing!, ...listed.slice(1)] : undefined
    if (entry) {
      const [marker, row, side, rest] = entry
      places.push({
        row: Number(row) - 1,
        side: side!.toLowerCase() as Side,
        kept: marker!.toLowerCase() === "kept",
        ...place(rest!),
      })
      continue
    }
    const heading = HEADING.exec(text)
    if (heading) {
      listing = heading[1]
      continue
    }
    if (text) listing = undefined
    shown.push(line)
  }
  if (shown.length === report.split("\n").length) return { output: report, places }
  return {
    output: shown
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    places,
  }
}

/** A place's file and code: "`file` `code`", or the file bare before the code. */
function place(rest: string) {
  const quoted = /^`([^`]+)`\s*[:,\-–—]?\s*(.*)$/.exec(rest)
  const bare = quoted ? null : /^(\S+?)[:,]?(?:\s+(.*))?$/.exec(rest)
  const file = quoted?.[1] ?? bare?.[1] ?? ""
  const code = quoted?.[2] ?? bare?.[2] ?? ""
  return {
    // "src/a.ts:12" names the file; the number cannot be checked, the code can.
    file: file.trim().replace(/:\d+(?:-\d+)?$/, ""),
    code: unquote(code),
  }
}

/** Code without its code span: as many backticks close it as opened it, and the rest is code. */
function unquote(code: string) {
  const text = code.trim()
  const fence = /^`+/.exec(text)?.[0]
  if (!fence) return text
  const inner = text.slice(fence.length)
  return (inner.endsWith(fence) ? inner.slice(0, -fence.length) : inner).trim()
}

/**
 * The table's rows as the app reads them (`packages/app/src/arena/summary-columns.ts`), so a link's
 * row is the row the app shows. Undefined when there is no table of three columns.
 */
function briefRows(report: string): Array<Record<Side | "aspect", string>> | undefined {
  const lines = report.split("\n").map((line) => line.trim())
  const first = lines.findIndex((line) => line.startsWith("|"))
  if (first === -1) return undefined
  let end = first
  while (end < lines.length && lines[end]!.startsWith("|")) end += 1
  const [header, ...body] = lines.slice(first, end)
  if (cells(header!).length !== 3) return undefined
  const rows: Array<Record<Side | "aspect", string>> = []
  for (const line of body) {
    if (SEPARATOR.test(line)) continue
    const row = cells(line)
    if (row.length !== 3) return undefined
    rows.push({ aspect: row[0]!, a: row[1]!, b: row[2]! })
  }
  return rows
}

/** A row's cells; a pipe inside inline code or escaped as `\|` belongs to its cell, as in the app. */
function cells(line: string) {
  const row = line.replace(/^\|/, "").replace(/(?<!\\)\|$/, "")
  const result: string[] = []
  let current = ""
  let inCode = false
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!
    if (char === "\\" && row[index + 1] === "|") {
      current += "|"
      index += 1
      continue
    }
    if (char === "`") inCode = !inCode
    if (char === "|" && !inCode) {
      result.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  result.push(current.trim())
  return result
}

// An import says only that a file uses something, so it is never where a value's fact is, even when
// the value names what it imports: a link to one opens the top of the file and shows nothing.
const IMPORT =
  /^\s*(?:import\b|from\s+\S+\s+import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|(?:const|let|var)\s+\S+\s*=\s*require\(|#include\b|use\s+[\w:]+;|using\s+[\w.]+;)/

const opens = (text: string) => (text.match(/[{(]/g)?.length ?? 0) > (text.match(/[})]/g)?.length ?? 0)

interface SideLines {
  /** Its added and removed lines, imports aside. */
  readonly lines: ChangedLine[]
  /** Every base line it removed, imports included, by file. */
  readonly removed: ReadonlyMap<string, ReadonlySet<number>>
  /** Files its patch cannot show, so nothing is known of what it kept there. */
  readonly unavailable: ReadonlySet<string>
  /** Cut short, so a file it does not name may still have changed past the cut. */
  readonly truncated: boolean
}

/**
 * Every added and removed line of a side's base patch, numbered as its file or the base has it,
 * except imports. An import that leaves a brace open runs on to the line that closes it, on the
 * hunk's old and new text alike.
 */
function changedLines(patch: string, truncated: boolean): SideLines {
  const lines: ChangedLine[] = []
  const removedByFile = new Map<string, Set<number>>()
  const unavailable = new Set<string>()
  for (const file of filePatches(patch, truncated)) {
    if (file.unavailable) {
      unavailable.add(file.name)
      continue
    }
    const gone = new Set<number>()
    removedByFile.set(file.name, gone)
    file.hunks.forEach((hunk, index) => {
      let removed = hunk.oldStart
      let added = hunk.newStart
      const inImport = { add: false, remove: false }
      for (const raw of hunk.lines) {
        const text = raw.slice(1)
        const changes = raw.startsWith(" ")
          ? (["add", "remove"] as const)
          : raw.startsWith("+")
            ? (["add"] as const)
            : raw.startsWith("-")
              ? (["remove"] as const)
              : []
        let isImport = false
        for (const change of changes) {
          if (inImport[change]) {
            isImport = true
            if (/[})]/.test(text)) inImport[change] = false
          } else if (IMPORT.test(text)) {
            isImport = true
            inImport[change] = opens(text)
          }
        }
        if (changes.length !== 1) {
          if (changes.length === 2) {
            removed += 1
            added += 1
          }
          continue
        }
        const change = changes[0]
        const line = change === "add" ? added++ : removed++
        if (change === "remove") gone.add(line)
        if (!isImport) lines.push({ file: file.name, change, line, text, hunk: index })
      }
    })
  }
  return { lines, removed: removedByFile, unavailable, truncated }
}

/**
 * The lines a side kept that the other side removed, numbered in the base: the diff shows each one
 * in the side's column beside the other's change. Not where the side's own patch cannot be read.
 */
function keptLines(own: SideLines, other: SideLines): ChangedLine[] {
  const kept = (file: string, line: number) => {
    const removed = own.removed.get(file)
    // A file the patch does not name is one the side left alone, unless the patch was cut short.
    if (!removed) return !own.truncated && !own.unavailable.has(file)
    return !removed.has(line)
  }
  return other.lines
    .filter((line) => line.change === "remove" && kept(line.file, line.line))
    .map((line) => ({ ...line, change: "keep" as const }))
}

/**
 * Code a value quotes, then text it quotes outside its code: a message the user would see is usually
 * a string in the code. Quoted plain words (`words`) may be prose as much as a message, so they count
 * only where a string holds them (`inString`); a comment can say them too.
 */
function quotedCode(cell: string) {
  const code = [...cell.matchAll(/`([^`]+)`/g)].map((match) => ({ code: match[1]!, words: false }))
  const prose = cell.replace(/`[^`]*`/g, " ")
  const text = [...prose.matchAll(/"([^"]+)"|“([^”]+)”/g)].map((match) => {
    const value = match[1] ?? match[2]!
    return { code: value, words: /^[\p{L}\p{N}\s'’,.!?-]+$/u.test(value) }
  })
  return [...code, ...text]
}

/** Whether the line holds the text between quotes, as a string literal does. */
function inString(line: string, text: string) {
  const squashed = squash(line)
  const wanted = squash(text)
  const at = squashed.indexOf(wanted)
  return at > 0 && /["'`]/.test(squashed.slice(0, at)) && /["'`]/.test(squashed.slice(at + wanted.length))
}

// Spaces aside, and curly quotes as straight ones: models retype `isn’t` as `isn't`.
const squash = (text: string) => text.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim()
// Without spaces at all: models retype `rgba(0, 0, 0, .88)` as `rgba(0,0,0,.88)`.
const bare = (text: string) => squash(text).replace(/ /g, "")

/**
 * The line a place names. Its code must be in one of the lines: in the named file, or in another
 * file as that file's whole line. Code that matches nothing is not trusted, file and all. A file
 * named without code is a place only when the side changed it in one spot (`byFileAlone`).
 */
function locate(
  lines: readonly ChangedLine[],
  file: string,
  code: string,
  options: { readonly byFileAlone?: boolean; readonly aspect?: string } = {},
): ChangedLine | undefined {
  const named = file ? namedFile(file, lines) : undefined
  // Spaced first, since a code's spaces can tell two lines apart.
  const tests = [squash, bare].flatMap((normal) =>
    variants(code).flatMap((value) => {
      const test = matcher(value, normal)
      return test ? [{ value: normal(value), normal, test }] : []
    }),
  )
  for (const { value, normal, test } of tests) {
    const found = lines.filter((line) => test(line.text))
    const inNamed = found.find((line) => line.file === named)
    if (inNamed) return inNamed
    // Code the named file does not hold, or a file the side did not change, comes from another file
    // only as that file's whole line: a name alone could be in any file.
    if (file) {
      const whole = found.find((line) => normal(line.text) === value)
      if (whole) return whole
      continue
    }
    // Code a value quotes names no file, so any one file may hold it, or several the same line: one
    // edit made in each file, which opens in the first. Spread over files otherwise, it is the lines
    // that name the row's aspect, if they are one place: "Accent colors" picks `--accent: #e8944a;`
    // in each file over the gradients that also use the colour.
    const edit = onePlace(found, normal) ?? onePlace(naming(found, options.aspect ?? ""), normal)
    if (edit) return edit
  }
  if (tests.length > 0 || !named || options.byFileAlone !== true) return undefined
  const inFile = lines.filter((line) => line.file === named)
  return inFile.length > 0 && inFile.every((line) => line.hunk === inFile[0]!.hunk) ? inFile[0] : undefined
}

/** The first of lines that are in one file, or are one line made the same in each file. */
function onePlace(lines: readonly ChangedLine[], normal: (text: string) => string) {
  const first = lines[0]
  if (!first) return undefined
  return lines.every((line) => line.file === first.file) ||
    lines.every((line) => normal(line.text) === normal(first.text))
    ? first
    : undefined
}

/** The lines that hold a word of the aspect, singular or plural: "Accent colors" holds `--accent`. */
function naming(lines: readonly ChangedLine[], aspect: string) {
  const stems = (aspect.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).map((word) => word.replace(/e?s$/, ""))
  if (stems.length === 0) return []
  return lines.filter((line) => {
    const text = line.text.toLowerCase()
    return stems.some((stem) => text.includes(stem))
  })
}

/**
 * The code as written, then without what a model adds to it: backslashes before backticks, which it
 * escapes inside its own code span (a template literal's), the patch's sign, or quotes around it.
 */
function variants(code: string) {
  const text = code.trim()
  return [
    ...new Set(
      [text, text.replace(/\\([`|*_\\])/g, "$1")].flatMap((value) => [
        value,
        value.replace(/^[+-] ?/, ""),
        value.replace(/^(["'])(.*)\1$/, "$2"),
      ]),
    ),
  ]
}

/**
 * Whether a line holds the code, both read the same way (`normal`). An ellipsis stands for code the
 * judge left out, so the parts around it must appear in order. Too little code to place anything
 * matches nothing.
 */
function matcher(code: string, normal: (text: string) => string) {
  const parts = normal(code)
    .split(/ ?(?:\.{3}|…) ?/)
    .filter(Boolean)
  const joined = parts.join(" ")
  if (joined.length < 4 || !/[\p{L}\p{N}]/u.test(joined)) return undefined
  return (text: string) => {
    const line = normal(text)
    let from = 0
    for (const part of parts) {
      const at = line.indexOf(part, from)
      if (at === -1) return false
      from = at + part.length
    }
    return true
  }
}

/** The changed file a name stands for: exact, else the one it is the end of, else by its last part. */
function namedFile(name: string, lines: readonly ChangedLine[]) {
  const files = [...new Set(lines.map((line) => line.file))]
  const wanted = name.replace(/^\.\//, "")
  if (files.includes(wanted)) return wanted
  const stripped = wanted.replace(/^[ab]\//, "")
  if (files.includes(stripped)) return stripped
  const tails = files.filter((file) => file.endsWith(`/${stripped}`) || stripped.endsWith(`/${file}`))
  if (tails.length === 1) return tails[0]
  const last = stripped.split("/").pop()
  const same = files.filter((file) => file.split("/").pop() === last)
  return same.length === 1 ? same[0] : undefined
}

export * as ArenaComparisonLinks from "./comparison-links"
