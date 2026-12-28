/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArenaHistoryItem } from "@getpaseo/protocol/arena/rpc-schemas";
import { openExternalUrl } from "@/utils/open-external-url";

vi.stubGlobal("React", React);
vi.mock("@/utils/open-external-url", () => ({ openExternalUrl: vi.fn() }));

// The shown battle loads its runs over the daemon; this suite is about the collapsed line.
vi.mock("./run-thread", () => ({ ArenaRunThread: () => null }));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), show: vi.fn() }),
}));

import { WinnerPushActions } from "./winner-push-actions";
import { ArenaBattleSummary, WinnerPushResult } from "./battle-summary";
import { useArenaShownBattleStore } from "./shown-battle";

function TestQueryProvider({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() => new QueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const discarded = {
  id: "turn-1",
  index: 0,
  state: "discarded",
  resolution: { kind: "stopped", resolution: "discard" },
  identities: { a: { name: "Qwen 3.8 Max" }, b: { name: "GLM 5.3 FlashX" } },
} as unknown as ArenaHistoryItem;

const keptEmpty = {
  ...discarded,
  state: "complete",
  appliedSide: "a",
  resolution: { kind: "stopped", resolution: "apply_a", appliedSide: "a" },
} as unknown as ArenaHistoryItem;

afterEach(() => {
  cleanup();
  useArenaShownBattleStore.setState({ byAgent: {} });
});

describe("a battle that kept no answer", () => {
  it("says so in a line with both models, not in a card", () => {
    const view = render(
      <ArenaBattleSummary serverId="s" workspaceId="w" agentId="agent" item={discarded} />,
      { wrapper: TestQueryProvider },
    );
    const line = view.getByTestId("arena-unkept-turn-1");
    expect(line.textContent).toContain("Battle discarded");
    expect(line.textContent).toContain("Qwen 3.8 Max");
    expect(line.textContent).toContain("GLM 5.3 FlashX");
    // No header to expand: the battle opens from Show battle, as a kept answer's does.
    expect(view.queryByRole("button", { expanded: false })).toBeNull();

    fireEvent.click(view.getByTestId("arena-show-battle-turn-1"));
    expect(useArenaShownBattleStore.getState().byAgent.agent).toBe("turn-1");
  });
});

describe("a side chosen at a Stop before it did anything", () => {
  it("shows its result in a line of its own when no footer in the chat carries it", () => {
    const view = render(
      <ArenaBattleSummary
        serverId="s"
        workspaceId="w"
        agentId="agent"
        item={keptEmpty}
        answered={false}
      />,
      { wrapper: TestQueryProvider },
    );
    // It reads as a win, as at the vote: nothing says how the battle ended.
    const line = view.getByTestId("arena-battle-result-turn-1");
    expect(line.textContent).not.toContain("Battle stopped");
    expect(view.getByTestId("arena-battle-result-tag-won").textContent).toBe("Won");

    fireEvent.click(view.getByTestId("arena-show-battle-turn-1"));
    expect(useArenaShownBattleStore.getState().byAgent.agent).toBe("turn-1");
  });

  it("leaves its result to the footer of an answer that has one", () => {
    const view = render(
      <ArenaBattleSummary serverId="s" workspaceId="w" agentId="agent" item={keptEmpty} />,
      { wrapper: TestQueryProvider },
    );
    expect(view.queryByTestId("arena-battle-result-turn-1")).toBeNull();
  });
});

const appliedItem: ArenaHistoryItem = { ...keptEmpty, gitApplication: { state: "applied" } };

const publicationCases = (["published", "failed"] as const).map((state) => ({
  state,
  item: {
    ...keptEmpty,
    gitApplication: { state: "applied" as const, push: { state, branch: "topic" } },
  },
}));

const twoBranchChoice = {
  side: "b" as const,
  id: "proposal-b",
  commit: "0123456789",
  actions: [
    { args: ["origin", "HEAD:docs/notes"], branches: ["docs/notes"] },
    { args: ["origin", "HEAD:release/notes"], branches: ["release/notes"] },
  ],
  branch: "docs/notes",
  branches: ["docs/notes", "release/notes"],
};

const choice = {
  side: "a" as const,
  commit: "abcdef12345",
  id: "proposal-a",
  branch: "docs/topic",
  pullRequest: {
    head: "docs/topic",
    base: "main",
    title: "Fix notes",
    body: "Full description",
  },
};

const pullRequestUrl = "https://github.com/example/release-notes/pull/17";
const publishedPrItem: ArenaHistoryItem = {
  ...keptEmpty,
  gitApplication: {
    state: "applied",
    push: { state: "published", branch: "topic", pullRequestUrl },
  },
};

describe("winner publication", () => {
  it("opens the created pull request only when the URL is clicked", () => {
    const view = render(<WinnerPushResult item={publishedPrItem} />);
    fireEvent.click(view.getByText("Pull request created:"));
    fireEvent.click(view.getByTestId("arena-push-result-turn-1"));
    expect(openExternalUrl).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("link", { name: pullRequestUrl }));
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenCalledWith(pullRequestUrl);
  });
  it("shows only the action and branches in the PR row and initially focuses Cancel", () => {
    const view = render(
      <WinnerPushActions
        serverId="s"
        agentId="agent"
        item={appliedItem}
        choice={choice}
        side="a"
      />,
      { wrapper: TestQueryProvider },
    );
    expect(view.getByTestId("arena-push-destination").textContent).toContain("origin/docs/topic");
    expect(view.getByTestId("arena-requested-pr").textContent).toContain("docs/topic → main");
    expect(view.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Cancel",
      "Run actions",
    ]);
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Cancel" }));
    expect(view.queryByText(choice.pullRequest.title)).toBeNull();
    expect(view.queryByText(choice.pullRequest.body)).toBeNull();
  });
  it("names the winning side and lists each requested destination above the actions", () => {
    const view = render(
      <WinnerPushActions
        serverId="s"
        agentId="agent"
        item={appliedItem}
        choice={twoBranchChoice}
        side="b"
      />,
      { wrapper: TestQueryProvider },
    );
    expect(
      view.getByText("Actions requested by Agent B", {
        exact: true,
      }),
    ).toBeTruthy();
    expect(view.getByTestId("arena-push-destination").textContent).toContain("origin/docs/notes");
    expect(view.getByTestId("arena-push-destination").textContent).toContain(
      "origin/release/notes",
    );
    expect(view.getByText("Push commit 01234567")).toBeTruthy();
    expect(view.queryByTestId("arena-requested-pr")).toBeNull();
    expect(view.getByTestId("arena-run-actions").textContent).toBe("Run actions");
  });
  it.each(publicationCases)(
    "shows the $state result when the kept answer has no rows",
    ({ item, state }) => {
      const view = render(
        <ArenaBattleSummary
          serverId="s"
          workspaceId="w"
          agentId="agent"
          item={item}
          answered={false}
        />,
        { wrapper: TestQueryProvider },
      );
      expect(view.getByTestId("arena-push-result-turn-1").textContent).toContain(
        state === "published" ? "Pushed commit" : "Push failed",
      );
      expect(view.getByTestId("arena-push-result-turn-1").textContent).toContain("origin/topic");
    },
  );
});

function failedStart(reason: string): ArenaHistoryItem {
  return { ...discarded, identities: undefined, resolution: { kind: "aborted", reason } };
}

describe("Git errors before a battle starts", () => {
  it.each([
    ["arena_git_corruption", "Git found damaged data"],
    ["arena_git_transfer_failed", "Git could not verify the transferred data"],
  ])("explains %s on the failed battle card", (reason, explanation) => {
    const item = failedStart(reason);
    const view = render(
      <ArenaBattleSummary serverId="s" workspaceId="w" agentId="agent" item={item} />,
      { wrapper: TestQueryProvider },
    );
    const card = view.getByTestId("arena-summary-turn-1");
    expect(card.textContent).toContain(explanation);
    expect(card.textContent).toContain("git fsck");
    expect(card.textContent).not.toContain("Restore it");
  });
});
