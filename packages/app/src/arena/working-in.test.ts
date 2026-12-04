import { describe, expect, it } from "vitest";
import { arenaWorkingInPathForms } from "./working-in";

describe("arenaWorkingInPathForms", () => {
  it("shortens a battle copy's path from the end of its middle, always keeping the start and the side", () => {
    expect(
      arenaWorkingInPathForms(
        "/Users/szymon/code/perf-repo/.agent-duel/worktrees/fbee955dd1d94ad8/generation-1-a",
      ),
    ).toEqual([
      "~/code/perf-repo/.agent-duel/worktrees/fbee955d…/generation-1-a",
      "~/code/perf-repo/.agent-duel/worktrees/…/generation-1-a",
      "~/code/perf-repo/.agent-duel/…/generation-1-a",
      "~/code/perf-repo/…/generation-1-a",
      "~/code/…/generation-1-a",
      "~/…/generation-1-a",
    ]);
  });

  it("keeps a root folder whole as the start", () => {
    expect(arenaWorkingInPathForms("/private/tmp/repo/generation-1-b")).toEqual([
      "/private/tmp/repo/generation-1-b",
      "/private/tmp/…/generation-1-b",
      "/private/…/generation-1-b",
    ]);
  });

  it("uses a Windows path's own separator", () => {
    expect(
      arenaWorkingInPathForms(
        "C:\\Users\\james\\.agent-duel\\worktrees\\ae0a80c3afbbf65b\\generation-1-b",
      ),
    ).toEqual([
      "C:\\Users\\james\\.agent-duel\\worktrees\\ae0a80c3…\\generation-1-b",
      "C:\\Users\\james\\.agent-duel\\worktrees\\…\\generation-1-b",
      "C:\\Users\\james\\.agent-duel\\…\\generation-1-b",
      "C:\\Users\\james\\…\\generation-1-b",
      "C:\\Users\\…\\generation-1-b",
      "C:\\…\\generation-1-b",
    ]);
  });

  it("has only the whole path when there is nothing between the start and the end", () => {
    expect(arenaWorkingInPathForms("/Users/szymon/repo/")).toEqual(["~/repo"]);
  });

  it("has nothing to show before the side has a folder", () => {
    expect(arenaWorkingInPathForms(undefined)).toBeUndefined();
    expect(arenaWorkingInPathForms("")).toBeUndefined();
  });
});
