import type { ArenaRun, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

/** The run fields that hold a contestant's transcript, which only the battle panes draw. */
const TRANSCRIPT = new Set(["messages", "parts"]);
const RUNS = new Set(["runs"]);

// A run's first message or part adds its transcript field, which must not count as a change.
function sameFields(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
  skip: ReadonlySet<string>,
): boolean {
  const keys = Object.keys(next).filter((key) => !skip.has(key));
  const previousKeys = Object.keys(previous).filter((key) => !skip.has(key));
  if (keys.length !== previousKeys.length) return false;
  return keys.every((key) => Object.hasOwn(previous, key) && previous[key] === next[key]);
}

function sameControl(previous: ArenaSnapshot, next: ArenaSnapshot): boolean {
  if (previous === next) return true;
  if (previous.runs.length !== next.runs.length) return false;
  const sameRuns = next.runs.every((run, index) => {
    const previousRun = previous.runs[index];
    return previousRun !== undefined && sameFields(previousRun, run, TRANSCRIPT);
  });
  return sameRuns && sameFields(previous, next, RUNS);
}

function withoutTranscript(run: ArenaRun): ArenaRun {
  const { messages: _messages, parts: _parts, ...control } = run;
  return control;
}

/**
 * A selector for the snapshot's control view: the snapshot with each run's transcript left out,
 * as the engine compares control state (`control` in
 * `arena-backend/packages/opencode/src/arena/stream.ts`).
 *
 * A text, part or message packet replaces only the run it touches and keeps every other field's
 * object (`applyArenaChanges` in the protocol's `arena/stream.ts`). The selector keeps its last
 * view and returns it again until a field outside the transcripts changes, so a reader of the
 * view renders for the battle's state changes and not for each packet a contestant streams.
 *
 * Give each reader its own selector: it remembers one view.
 */
export function createArenaControlView(): (snapshot: ArenaSnapshot) => ArenaSnapshot {
  let source: ArenaSnapshot | undefined;
  let view: ArenaSnapshot | undefined;
  return (snapshot) => {
    const previousSource = source;
    const previousView = view;
    source = snapshot;
    if (previousSource && previousView && sameControl(previousSource, snapshot)) {
      return previousView;
    }
    // A run whose control fields stayed keeps its view, so a row drawn from it can skip a render.
    const runs = snapshot.runs.map((run, index) => {
      const previousRun = previousSource?.runs[index];
      const previousViewRun = previousView?.runs[index];
      return previousRun && previousViewRun && sameFields(previousRun, run, TRANSCRIPT)
        ? previousViewRun
        : withoutTranscript(run);
    });
    view = { ...snapshot, runs };
    return view;
  };
}
