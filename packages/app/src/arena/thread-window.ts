import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/** The rows a thread draws while it follows its latest output, and how many more each step adds. */
const SHOWN_ROWS = 40;
/** Rows leave the top of a thread that follows its end this many at a time, not one per new row. */
const DROPPED_ROWS = 20;

interface WindowState {
  /** Rows hidden above the reader, who scrolled away from the end. Null while following it. */
  held: number | null;
  /** The rows to draw while following: more than `SHOWN_ROWS` in a pane too tall for them. */
  shown: number;
}

const FOLLOWING: WindowState = { held: null, shown: SHOWN_ROWS };

export function hiddenThreadRows(state: WindowState, total: number): number {
  const spare = Math.max(0, total - state.shown);
  const following = Math.floor(spare / DROPPED_ROWS) * DROPPED_ROWS;
  // Finished work folds into one row, so a thread can end up with fewer rows than it hid.
  return state.held === null ? following : Math.min(state.held, following);
}

export interface ArenaThreadWindow {
  state: WindowState;
  onDrawn: (hidden: number) => void;
  openRows: Set<string>;
}

const ArenaThreadWindowContext = createContext<ArenaThreadWindow | null>(null);

export const ArenaThreadWindowProvider = ArenaThreadWindowContext.Provider;

/**
 * How many of a thread's first rows to leave out. A long battle runs to hundreds of steps on each
 * side, and drawing them all takes most of a gigabyte. A thread outside a pane draws every row.
 */
export function useHiddenThreadRows(total: number, firstRequired: number, enabled: boolean) {
  const window = useContext(ArenaThreadWindowContext);
  const active = enabled ? window : null;
  const hidden = active ? Math.min(hiddenThreadRows(active.state, total), firstRequired) : 0;
  useLayoutEffect(() => {
    active?.onDrawn(hidden);
  });
  return hidden;
}

/** A row's open state, kept by its pane so a row left out for a while comes back as it was. */
export function useThreadRowExpanded(key: string): [boolean, () => void] {
  const openRows = useContext(ArenaThreadWindowContext)?.openRows;
  const [expanded, setExpanded] = useState(() => openRows?.has(key) ?? false);
  const toggle = useCallback(() => {
    setExpanded(!expanded);
    if (expanded) openRows?.delete(key);
    else openRows?.add(key);
  }, [expanded, key, openRows]);
  return [expanded, toggle];
}

/** Owned by the pane, which knows where the reader is. */
export function useArenaThreadWindow() {
  const [state, setState] = useState(FOLLOWING);
  const hiddenRef = useRef(0);
  const growingRef = useRef(false);
  const [openRows] = useState(() => new Set<string>());
  const onDrawn = useCallback((hidden: number) => {
    hiddenRef.current = hidden;
    growingRef.current = false;
  }, []);
  const window = useMemo<ArenaThreadWindow>(
    () => ({ state, onDrawn, openRows }),
    [onDrawn, openRows, state],
  );
  /** The reader left the end: rows stay as they are until they ask for more. */
  const hold = useCallback(() => {
    setState((current) =>
      current.held === null ? { ...current, held: hiddenRef.current } : current,
    );
  }, []);
  const follow = useCallback(() => {
    setState((current) => (current.held === null ? current : FOLLOWING));
  }, []);
  const hasEarlier = useCallback(() => hiddenRef.current > 0, []);
  const showEarlier = useCallback(() => {
    // Several scroll events can arrive before the rows the first one asked for are drawn.
    if (hiddenRef.current === 0 || growingRef.current) return;
    growingRef.current = true;
    const hidden = hiddenRef.current;
    setState((current) =>
      current.held === null
        ? { held: null, shown: current.shown + SHOWN_ROWS }
        : { ...current, held: Math.max(0, hidden - SHOWN_ROWS) },
    );
  }, []);
  const showAll = useCallback(() => setState((current) => ({ ...current, held: 0 })), []);
  return { window, hold, follow, hasEarlier, showEarlier, showAll };
}
