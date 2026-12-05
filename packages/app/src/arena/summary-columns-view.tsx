import { createContext, Fragment, useContext, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useContainerWidth } from "@/hooks/use-container-width";
import { LIVE_SUMMARY_STACKED_BREAKPOINT, summaryColumnsStacked } from "./battle-layout";
import type { SummaryBrief, SummaryColumns, SummaryRow, SummarySides } from "./summary-columns";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";

/**
 * The summary width below which it stacks, set by the battle around it so the summary stacks with
 * its answers (`SHOWN_SUMMARY_STACKED_BREAKPOINT` for a shown battle).
 */
export const SummaryStackedBreakpoint = createContext(LIVE_SUMMARY_STACKED_BREAKPOINT);

/**
 * Inline code and bold, the only markdown the judge puts inside a sentence or a table cell. Code
 * is set a pixel under its text, which mono's wider glyphs need to sit level with it, on the chat's
 * code chip.
 */
function InlineText({
  text,
  style,
  codeStyle,
}: {
  text: string;
  style: object;
  codeStyle: object;
}) {
  const parts = useMemo(
    () =>
      text
        .split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
        .filter(Boolean)
        .map((part, position) => ({ id: `${position}:${part}`, part })),
    [text],
  );
  return (
    <Text style={style}>
      {parts.map(({ id, part }) => {
        if (part.startsWith("`") && part.endsWith("`")) {
          return (
            // Without the code-surface marker the app-wide interface font replaces mono on web.
            <Text key={id} dataSet={CODE_SURFACE_DATASET} style={[styles.code, codeStyle]}>
              {part.slice(1, -1)}
            </Text>
          );
        }
        if (part.startsWith("**") && part.endsWith("**")) {
          return (
            <Text key={id} style={styles.strong}>
              {part.slice(2, -2)}
            </Text>
          );
        }
        return <Fragment key={id}>{part}</Fragment>;
      })}
    </Text>
  );
}

/**
 * The engine's Checks value with its marks in their status colours, so a failed check stands out
 * in a row the voter scans. The marks keep their glyphs: colour alone would not carry the result.
 */
function ChecksText({ text }: { text: string }) {
  const parts = useMemo(
    () =>
      text
        .split(/([✓✗])/)
        .filter(Boolean)
        .map((part, position) => ({ id: `${position}:${part}`, part })),
    [text],
  );
  return (
    <Text style={styles.value}>
      {parts.map(({ id, part }) => {
        if (part === "✓") {
          return (
            <Text key={id} style={styles.passed} testID="arena-summary-check-passed">
              {part}
            </Text>
          );
        }
        if (part === "✗") {
          return (
            <Text key={id} style={styles.failed} testID="arena-summary-check-failed">
              {part}
            </Text>
          );
        }
        return <Fragment key={id}>{part}</Fragment>;
      })}
    </Text>
  );
}

/** One side's cell of a row: the aspect above that side's value. */
function RowCell({ row, side, checks }: { row: SummaryRow; side: "a" | "b"; checks: boolean }) {
  const value = side === "a" ? row.a : row.b;
  return (
    <>
      <InlineText text={row.aspect} style={styles.aspect} codeStyle={styles.aspectCode} />
      {checks ? (
        <ChecksText text={value} />
      ) : (
        <InlineText text={value} style={styles.value} codeStyle={styles.valueCode} />
      )}
    </>
  );
}

interface ShownRow {
  /** The aspect, numbered when the judge used it twice. */
  id: string;
  row: SummaryRow;
  checks: boolean;
}

function shownRows(rows: SummaryRow[], checks: SummaryRow | null = null): ShownRow[] {
  const seen = new Map<string, number>();
  const shown = rows.map((row) => {
    const count = (seen.get(row.aspect) ?? 0) + 1;
    seen.set(row.aspect, count);
    return { id: count === 1 ? row.aspect : `${row.aspect} ${count}`, row, checks: false };
  });
  return checks ? [...shown, { id: "arena-checks", row: checks, checks: true }] : shown;
}

function SideColumn({
  side,
  sentence,
  rows,
}: {
  side: "a" | "b";
  sentence: string | null;
  rows: ShownRow[];
}) {
  return (
    <View style={styles.column} testID={`arena-summary-column-${side}`}>
      {sentence ? (
        <InlineText text={sentence} style={styles.sentence} codeStyle={styles.sentenceCode} />
      ) : null}
      {rows.map(({ id, row, checks }, index) => (
        <View
          key={id}
          style={[
            styles.row,
            index > 0 && styles.stackedRow,
            index === 0 && sentence !== null && styles.afterLead,
          ]}
        >
          <RowCell row={row} side={side} checks={checks} />
        </View>
      ))}
    </View>
  );
}

/**
 * Side by side, the table is laid out a row at a time across both answers, so each pair of cells
 * shares one height: a longer sentence or value on one side pushes both sides' next row down
 * together, and each aspect stays level with the same aspect on the other side.
 */
function SideBySideRows({
  leadA,
  leadB,
  rows,
}: {
  /** Each side's own sentence, which only a report from before the brief has. */
  leadA: string | null;
  leadB: string | null;
  rows: ShownRow[];
}) {
  const leads = leadA !== null && leadB !== null;
  return (
    <View testID="arena-summary-rows">
      {leads ? (
        <View style={styles.pair}>
          <View style={styles.cell} testID="arena-summary-column-a">
            <InlineText text={leadA} style={styles.sentence} codeStyle={styles.sentenceCode} />
          </View>
          <View style={styles.cell} testID="arena-summary-column-b">
            <InlineText text={leadB} style={styles.sentence} codeStyle={styles.sentenceCode} />
          </View>
        </View>
      ) : null}
      {rows.map(({ id, row, checks }, index) => (
        <View
          key={id}
          style={[
            styles.pair,
            index > 0 && styles.rowPair,
            index === 0 && leads && styles.afterLead,
          ]}
        >
          <View style={[styles.cell, styles.row]}>
            <RowCell row={row} side="a" checks={checks} />
          </View>
          <View style={[styles.cell, styles.row]}>
            <RowCell row={row} side="b" checks={checks} />
          </View>
        </View>
      ))}
    </View>
  );
}

function SidesView({ columns, stacked }: { columns: SummarySides; stacked: boolean }) {
  const rows = shownRows(columns.rows);
  return (
    <>
      {columns.shared ? (
        <InlineText text={columns.shared} style={styles.shared} codeStyle={styles.sharedCode} />
      ) : null}
      {stacked ? (
        <View style={styles.columnsStacked}>
          <SideColumn side="a" sentence={columns.a} rows={rows} />
          <SideColumn side="b" sentence={columns.b} rows={rows} />
        </View>
      ) : (
        <SideBySideRows leadA={columns.a} leadB={columns.b} rows={rows} />
      )}
    </>
  );
}

/**
 * A brief: its lead spans both answers, being about both; each row's values sit under their sides,
 * the Checks row last; the line on what both share spans the width again, quieter, under the table.
 */
function BriefView({ brief, stacked }: { brief: SummaryBrief; stacked: boolean }) {
  const rows = shownRows(brief.rows, brief.checks);
  return (
    <>
      {brief.lead ? (
        <InlineText text={brief.lead} style={styles.sentence} codeStyle={styles.sentenceCode} />
      ) : null}
      {rows.length > 0 ? (
        <View style={brief.lead ? styles.afterBriefLead : null}>
          {stacked ? (
            <View style={styles.columnsStacked}>
              <SideColumn side="a" sentence={null} rows={rows} />
              <SideColumn side="b" sentence={null} rows={rows} />
            </View>
          ) : (
            <SideBySideRows leadA={null} leadB={null} rows={rows} />
          )}
        </View>
      ) : null}
      {brief.note ? (
        <View style={styles.note} testID="arena-summary-note">
          <InlineText text={brief.note} style={styles.shared} codeStyle={styles.sharedCode} />
        </View>
      ) : null}
    </>
  );
}

/**
 * The summary under the two answers: Agent A's part under Agent A, Agent B's under Agent B, each
 * compared aspect a row level with the same row on the other side. What is about both spans the
 * columns. Each row is one cell, its aspect above its value, so a column as narrow as its answer
 * still reads. It stacks A's part above B's exactly when the answers stack.
 */
export function SummaryColumnsView({ columns }: { columns: SummaryColumns }) {
  const { width, onLayout } = useContainerWidth();
  const stacked = summaryColumnsStacked(width, useContext(SummaryStackedBreakpoint));
  return (
    <View style={styles.root} onLayout={onLayout} testID="arena-summary-columns">
      {columns.kind === "brief" ? (
        <BriefView brief={columns} stacked={stacked} />
      ) : (
        <SidesView columns={columns} stacked={stacked} />
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    gap: theme.spacing[3],
  },
  shared: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  columnsStacked: {
    flexDirection: "column",
    rowGap: theme.spacing[6],
  },
  // One row of the table across both answers, at the answers' own gutter so each cell sits under
  // its answer. The cells stretch to the taller one, which carries both hairlines below level.
  pair: {
    flexDirection: "row",
    alignItems: "stretch",
    columnGap: theme.spacing[8] + theme.spacing[2],
  },
  rowPair: {
    marginTop: theme.spacing[3],
  },
  cell: {
    flex: 1,
    minWidth: 0,
  },
  // A column opens with its lead, straight under the review's tabs: a hairline above it made the
  // lead read as one more row of the table, which starts at the first row's hairline below it.
  column: {
    flex: 1,
    minWidth: 0,
  },
  // The answer's gist, above its compared aspects: set in medium weight with room below, so it
  // reads as the lead rather than as a row whose label is missing.
  sentence: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 23,
  },
  afterLead: {
    marginTop: theme.spacing[6],
  },
  // A brief's lead sits a sibling above the rows, so its distance to the first row's hairline is
  // the root's gap plus this: the same as a column lead's.
  afterBriefLead: {
    marginTop: theme.spacing[3],
  },
  // The line on what both share spans the width under the table, after one hairline across both
  // columns at a row's rhythm: under the last row without it, it read as part of that row.
  note: {
    paddingTop: theme.spacing[2] + theme.spacing[0.5],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  passed: {
    color: theme.colors.statusSuccess,
  },
  failed: {
    color: theme.colors.statusDanger,
  },
  // Rows of the comparison, each set off by a hairline so the two sides read across. The aspect
  // sits above its value in the same cell: beside it, a fixed label column left a narrow answer's
  // value a few words wide.
  row: {
    flexDirection: "column",
    gap: theme.spacing[0.5],
    paddingTop: theme.spacing[2] + theme.spacing[0.5],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  stackedRow: {
    marginTop: theme.spacing[3],
  },
  aspect: {
    color: theme.colors.foregroundMuted,
    fontSize: Math.round((theme.fontSize.base * 13) / 14),
    lineHeight: 20,
  },
  value: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  // The chat's inline code chip (the markdown renderer's `code`), so a file or symbol name reads
  // as code here too rather than as text that shrank mid-sentence.
  code: {
    fontFamily: theme.fontFamily.mono,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    borderRadius: 3,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  sentenceCode: {
    fontSize: theme.fontSize.content - 1,
  },
  // A row's label stays muted, its code included, so the label does not outweigh its value.
  aspectCode: {
    fontSize: Math.round((theme.fontSize.base * 13) / 14) - 1,
    color: theme.colors.foregroundMuted,
  },
  valueCode: {
    fontSize: theme.fontSize.base - 1,
  },
  sharedCode: {
    fontSize: theme.fontSize.base - 1,
  },
  strong: {
    fontWeight: theme.fontWeight.semibold,
  },
}));
