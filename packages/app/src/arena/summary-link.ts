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

/**
 * The row of the linked line among a file's rows: by its number, else by its text, for a line the
 * patch numbered from another start than the file's view. A line the side kept is its unchanged line
 * beside the other side's removal of it. Only that line is highlighted, as GitHub highlights a linked
 * line: two values about one block of changes then point at different lines of it.
 */
export function locateSummaryLink(
  rows: readonly ThreeWayRow[],
  link: Pick<ArenaSummaryLink, "side" | "change" | "line" | "text">,
): string | null {
  const { side, change } = link;
  const other: ArenaSide = side === "a" ? "b" : "a";
  const matches = (row: ThreeWayRow) =>
    change === "keep"
      ? row[side]?.type === "context" && row[other]?.type === "remove"
      : row[side]?.type === change;
  const number = (row: ThreeWayRow) =>
    change === "add" ? row[side]?.lineNumber : row.base?.lineNumber;
  const candidates = rows.filter(matches);
  const wanted = link.text.trim();
  const found =
    candidates.find((row) => number(row) === link.line) ??
    candidates
      .filter((row) => wanted !== "" && row[side]!.content.trim().startsWith(wanted))
      .sort(
        (one, another) =>
          Math.abs((number(one) ?? 0) - link.line) - Math.abs((number(another) ?? 0) - link.line),
      )[0];
  return found?.key ?? null;
}
