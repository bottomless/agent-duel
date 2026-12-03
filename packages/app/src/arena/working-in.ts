import { shortenPath } from "@/utils/shorten-path";

// A side's battle copy sits under a 16-character battle id that means nothing to the reader; its
// first 8 characters keep the folder findable while leaving room for the rest of the path.
const BATTLE_ID = /([\\/]\.agent-duel[\\/]worktrees[\\/])([0-9a-f]{8})[0-9a-f]{8}(?=[\\/])/g;

/**
 * The folder a side works in, as its pane's first line shows it: the whole path first, then
 * shorter forms for a narrow pane, longest first. Each keeps the path's start and its last folder,
 * which names the side, and folds the folders before that last one into "…", one more at a time.
 * Copy uses the full path.
 */
export function arenaWorkingInPathForms(worktree: string | undefined): string[] | undefined {
  if (!worktree) return undefined;
  const path = shortenPath(worktree)
    .replace(/[\\/]+$/, "")
    .replace(BATTLE_ID, "$1$2…");
  const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const segments = path.split(separator);
  // A path that starts at the root keeps its first folder with the leading separator.
  const parts =
    segments[0] === "" && segments.length > 1
      ? [`${separator}${segments[1]}`, ...segments.slice(2)]
      : segments;
  const forms = [path];
  const last = parts[parts.length - 1];
  for (let kept = parts.length - 2; kept >= 1; kept--) {
    forms.push([...parts.slice(0, kept), "…", last].join(separator));
  }
  return forms;
}
