import path from "node:path";
import { expect, test } from "../support/fixtures";
import { seedArenaReplay } from "../support/helpers/arena-replay";
import { expectComposerDraft, submitMessage } from "../support/helpers/composer";
import { openAgentRoute } from "../support/helpers/mock-agent";

test.use({
  e2eDaemonEnvironment: {
    PASEO_ARENA_BACKEND_ROOT: path.resolve(__dirname, "../../../../arena-backend"),
    PASEO_CONTROL_PLANE_URL: "",
  },
});

test("The composer offers no Stop while a battle applies its winner", async ({ page }) => {
  test.setTimeout(120_000);
  const replay = await seedArenaReplay(async (_worktree, side) => `Contestant ${side} is done.`, {
    applyingWinner: "a",
  });
  try {
    await openAgentRoute(page, replay);
    await expect(page.getByText("Preparing the selected result").first()).toBeVisible();
    // The composer queues the next prompt, but the agent has no turn for Stop to cancel.
    await expect(page.getByRole("button", { name: "Stop agent" })).toHaveCount(0);

    // Without Stop, a prompt typed now still queues as the next battle.
    const prompt = "Queue this while the winner is applied.";
    await submitMessage(page, prompt);
    await expectComposerDraft(page, "");
    await expect(page.getByTestId("arena-queued-battle-view")).toContainText(prompt);
  } finally {
    await replay.cleanup();
  }
});
