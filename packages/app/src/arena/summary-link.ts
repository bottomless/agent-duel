import type { ArenaSide, ArenaSummaryLink } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ThreeWayRow } from "./three-way-diff";

/**
 * A summary value's link the reader followed (`ArenaSummaryLink`, verified by the engine in
 * `arena/comparison-links.ts`). `id` tells one press from the next on the same link, and `shown`
 * says the file's diff already brought it into view, so the diff does not scroll to it again when
 * it opens a second time.
 */
export interface ArenaReviewLink extends ArenaSummaryLink {
  id: number;
  shown: boolean;
}

export interface LocatedLink {
  /** The row of the linked line. */
  key: string;
  /** The rows to highlight on the link's side. */
  keys: ReadonlySet<string>;
}

/** A run of changed lines longer than this is a whole new file or block, so only the line shows. */
const MAX_HIGHLIGHTED_ROWS = 12;

function changedOn(row: ThreeWayRow, side: ArenaSide) {
  const cell = row[side];
  return cell !== null && cell.type !== "context";
}

/**
 * The linked line among a file's rows: by its number, else by its text, for a line the patch
 * numbered from another start than the file's view. Highlighted is the run of that side's changed
 * lines around it, which a line of the other side's alone does not break. A line the side kept is
 * its unchanged line beside the other side's removal of it, and is highlighted alone.
 */
export function locateSummaryLink(
  rows: readonly ThreeWayRow[],
  link: Pick<ArenaSummaryLink, "side" | "change" | "line" | "text">,
): LocatedLink | null {
  const { side, change } = link;
  const other: ArenaSide = side === "a" ? "b" : "a";
  const matches = (row: ThreeWayRow) =>
    change === "keep"
      ? row[side]?.type === "context" && row[other]?.type === "remove"
      : row[side]?.type === change;
  const number = (row: ThreeWayRow) =>
    change === "add" ? row[side]?.lineNumber : row.base?.lineNumber;
  const candidates = rows.map((row, index) => ({ row, index })).filter(({ row }) => matches(row));
  const wanted = link.text.trim();
  const found =
    candidates.find(({ row }) => number(row) === link.line) ??
    candidates
      .filter(({ row }) => wanted !== "" && row[side]!.content.trim().startsWith(wanted))
      .sort(
        (one, another) =>
          Math.abs((number(one.row) ?? 0) - link.line) -
          Math.abs((number(another.row) ?? 0) - link.line),
      )[0];
  if (!found) return null;
  if (change === "keep") return { key: found.row.key, keys: new Set([found.row.key]) };
  let start = found.index;
  while (start > 0 && rows[start - 1]![side]?.type !== "context") start -= 1;
  let end = found.index;
  while (end < rows.length - 1 && rows[end + 1]![side]?.type !== "context") end += 1;
  const run = rows.slice(start, end + 1).filter((row) => changedOn(row, side));
  const keys = new Set(
    run.length <= MAX_HIGHLIGHTED_ROWS ? run.map((row) => row.key) : [found.row.key],
  );
  return { key: found.row.key, keys };
}
