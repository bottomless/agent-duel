import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import type { StreamItem } from "@/types/stream";

const SHELL_RESTART_ERROR_TEXT = "[System Error] OpenCode server exited with code null";

export function replaceShellRestartErrors(
  items: StreamItem[],
  stops: ArenaSnapshot["chat"]["shellStops"] = [],
  notice: string,
): StreamItem[] {
  if (stops.length === 0) return items;
  const hasError = items.some(
    (item) => item.kind === "assistant_message" && item.text === SHELL_RESTART_ERROR_TEXT,
  );
  if (!hasError) return items;
  let changed = false;
  const result = items.map((item) => {
    if (item.kind !== "assistant_message") return item;
    if (item.text !== SHELL_RESTART_ERROR_TEXT) return item;
    const at = item.timestamp.getTime();
    if (!stops.some((stop) => at >= stop.startedAt && at <= stop.stoppedAt)) return item;
    changed = true;
    return { ...item, text: notice };
  });
  return changed ? result : items;
}
