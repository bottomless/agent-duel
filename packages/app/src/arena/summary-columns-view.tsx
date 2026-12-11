import { createContext, Fragment, useCallback, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { FileDiff } from "lucide-react-native";
import type { ArenaSide, ArenaSummaryLink } from "@getpaseo/protocol/arena/rpc-schemas";
import { useContainerWidth } from "@/hooks/use-container-width";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { LIVE_SUMMARY_STACKED_BREAKPOINT, summaryColumnsStacked } from "./battle-layout";
import { PaneIconAction } from "./pane-icon-action";
import type { SummaryBrief, SummaryColumns, SummaryRow, SummarySides } from "./summary-columns";
import { FOLD_ROW_DATASET } from "./summary-fold";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";

const ThemedFileDiff = withUnistyles(FileDiff);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/** A brief's links, by row and side, and what following one does. */
interface SummaryLinks {
  links: readonly ArenaSummaryLink[];
  onOpen: (link: ArenaSummaryLink) => void;
}

function linkOf(links: SummaryLinks | null, row: number, side: ArenaSide) {
  return links?.links.find((link) => link.row === row && link.side === side);
}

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
 * Opens the change a value describes in Files changed. The glyph stays muted beside the value, as
 * a toolbar's does, and brightens on hover.
 */
function LinkAction({
  link,
  onOpen,
  testID,
}: {
  link: ArenaSummaryLink;
  onOpen: (link: ArenaSummaryLink) => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => onOpen(link), [link, onOpen]);
  return (
    <View style={styles.linkSlot}>
      <PaneIconAction
        accessibilityLabel={t("arena.showChange", { file: link.file })}
        onPress={open}
        testID={testID}
      >
        {({ hovered, pressed }) => (
          <ThemedFileDiff
            size={ICON_SIZE.sm}
            uniProps={hovered || pressed ? foregroundColorMapping : mutedColorMapping}
          />
        )}
      </PaneIconAction>
    </View>
  );
}

/** One side's cell of a row: the aspect above that side's value, and the value's link. */
function RowCell({
  shown,
  side,
  links,
}: {
  shown: ShownRow;
  side: ArenaSide;
  links: SummaryLinks | null;
}) {
  const { row, index } = shown;
  const link = linkOf(links, index, side);
  const text = side === "a" ? row.a : row.b;
  return (
    <>
      <InlineText text={row.aspect} style={styles.aspect} codeStyle={styles.aspectCode} />
      {link && links ? (
        <View style={styles.valueLine}>
          <InlineText
            text={text}
            style={[styles.value, styles.valueBeside]}
            codeStyle={styles.valueCode}
          />
          <LinkAction
            link={link}
            onOpen={links.onOpen}
            testID={`arena-summary-link-${index}-${side}`}
          />
        </View>
      ) : (
        <InlineText text={text} style={styles.value} codeStyle={styles.valueCode} />
      )}
    </>
  );
}

interface ShownRow {
  /** The aspect, numbered when the judge used it twice. */
  id: string;
  /** Its place in the table, which a link names. */
  index: number;
  row: SummaryRow;
}

function shownRows(rows: SummaryRow[]): ShownRow[] {
  const seen = new Map<string, number>();
  return rows.map((row, index) => {
    const count = (seen.get(row.aspect) ?? 0) + 1;
    seen.set(row.aspect, count);
    return { id: count === 1 ? row.aspect : `${row.aspect} ${count}`, index, row };
  });
}

function SideColumn({
  side,
  sentence,
  rows,
  links,
}: {
  side: "a" | "b";
  sentence: string | null;
  rows: ShownRow[];
  links: SummaryLinks | null;
}) {
  return (
    <View style={styles.column} testID={`arena-summary-column-${side}`}>
      {sentence ? (
        <InlineText text={sentence} style={styles.sentence} codeStyle={styles.sentenceCode} />
      ) : null}
      {rows.map((shown, index) => (
        <View
          key={shown.id}
          dataSet={FOLD_ROW_DATASET}
          style={[
            styles.row,
            index > 0 && styles.stackedRow,
            index === 0 && sentence !== null && styles.afterLead,
          ]}
        >
          <RowCell shown={shown} side={side} links={links} />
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
  links,
}: {
  /** Each side's own sentence, which only a report from before the brief has. */
  leadA: string | null;
  leadB: string | null;
  rows: ShownRow[];
  links: SummaryLinks | null;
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
      {rows.map((shown, index) => (
        <View
          key={shown.id}
          dataSet={FOLD_ROW_DATASET}
          style={[
            styles.pair,
            index > 0 && styles.rowPair,
            index === 0 && leads && styles.afterLead,
          ]}
        >
          <View style={[styles.cell, styles.row]}>
            <RowCell shown={shown} side="a" links={links} />
          </View>
          <View style={[styles.cell, styles.row]}>
            <RowCell shown={shown} side="b" links={links} />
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
          <SideColumn side="a" sentence={columns.a} rows={rows} links={null} />
          <SideColumn side="b" sentence={columns.b} rows={rows} links={null} />
        </View>
      ) : (
        <SideBySideRows leadA={columns.a} leadB={columns.b} rows={rows} links={null} />
      )}
    </>
  );
}

/**
 * A brief: its lead spans both answers, being about both; each row's values sit under their sides;
 * the line on what both share spans the width again, quieter, under the table.
 */
function BriefView({
  brief,
  stacked,
  links,
}: {
  brief: SummaryBrief;
  stacked: boolean;
  links: SummaryLinks | null;
}) {
  const rows = shownRows(brief.rows);
  return (
    <>
      {brief.lead ? (
        <InlineText text={brief.lead} style={styles.sentence} codeStyle={styles.sentenceCode} />
      ) : null}
      {rows.length > 0 ? (
        <View style={brief.lead ? styles.afterBriefLead : null}>
          {stacked ? (
            <View style={styles.columnsStacked}>
              <SideColumn side="a" sentence={null} rows={rows} links={links} />
              <SideColumn side="b" sentence={null} rows={rows} links={links} />
            </View>
          ) : (
            <SideBySideRows leadA={null} leadB={null} rows={rows} links={links} />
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
 * still reads. It stacks A's part above B's exactly when the answers stack. A brief's value that
 * the engine tied to a changed line carries a link to it (`links`).
 */
export function SummaryColumnsView({
  columns,
  links,
  onOpenLink,
}: {
  columns: SummaryColumns;
  links?: readonly ArenaSummaryLink[];
  onOpenLink?: (link: ArenaSummaryLink) => void;
}) {
  const { width, onLayout } = useContainerWidth();
  const stacked = summaryColumnsStacked(width, useContext(SummaryStackedBreakpoint));
  const summaryLinks = useMemo(
    () => (links?.length && onOpenLink ? { links, onOpen: onOpenLink } : null),
    [links, onOpenLink],
  );
  return (
    <View style={styles.root} onLayout={onLayout} testID="arena-summary-columns">
      {columns.kind === "brief" ? (
        <BriefView brief={columns} stacked={stacked} links={summaryLinks} />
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
  // A linked value and its action share the line; a value that wraps keeps the action on its first.
  valueLine: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  valueBeside: {
    flexShrink: 1,
    minWidth: 0,
  },
  // The action's 28px box reaches past the value's 20px line by as much above as below, so it sits
  // centred on the line without moving it.
  linkSlot: {
    flexShrink: 0,
    marginVertical: -4,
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
