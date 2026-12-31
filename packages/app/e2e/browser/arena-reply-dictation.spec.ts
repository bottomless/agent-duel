import path from "node:path";
import { expect, test } from "../support/fixtures";
import { seedArenaReplay } from "../support/helpers/arena-replay";
import { fillComposerDraft } from "../support/helpers/composer";
import { controlDictation } from "../support/helpers/dictation";
import { openAgentRoute } from "../support/helpers/mock-agent";

test.use({
  e2eDaemonEnvironment: {
    PASEO_ARENA_BACKEND_ROOT: path.resolve(__dirname, "../../../../arena-backend"),
    PASEO_CONTROL_PLANE_URL: "",
  },
});

test("A dictated reply can change who it goes to until it is sent", async ({ page }) => {
  test.setTimeout(120_000);
  const replay = await seedArenaReplay(async (_worktree, side) => `Contestant ${side} is done.`);
  const dictation = await controlDictation(page, { holdRequest: "arena.turn.reply.request" });
  try {
    await openAgentRoute(page, replay);
    const targets = page.getByTestId("arena-reply-target-control").filter({ visible: true });
    const target = (name: "both" | "a" | "b") => targets.getByTestId(`arena-reply-target-${name}`);
    await target("a").click();
    await fillComposerDraft(page, "Rename the file.\nRun it again.");
    const before = await targets.boundingBox();
    const composer = page.getByTestId("message-input-root").filter({ visible: true });
    const boxBefore = await composer.boundingBox();

    await page.getByRole("button", { name: "Start dictation", exact: true }).click();
    await dictation.waitForAudio();
    await expect(target("a")).toHaveAttribute("aria-pressed", "true");
    expect(await targets.boundingBox()).toEqual(before);
    expect(await composer.boundingBox()).toEqual(boxBefore);
    const meter = await page.getByTestId("composer-dictation-waveform").boundingBox();
    const stop = await page
      .getByRole("button", { name: "Stop dictation", exact: true })
      .boundingBox();
    expect(meter!.width).toBeLessThan(120);
    expect(stop!.x - (meter!.x + meter!.width)).toBeLessThan(16);
    await expect(page.getByTestId("arena-battle-toggle").filter({ visible: true })).toHaveCount(0);
    // Enter on a focused target picks it. Anywhere else it would send the recording.
    await target("b").focus();
    await page.keyboard.press("Enter");
    await expect(target("b")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Stop dictation", exact: true })).toBeEnabled();

    await page.getByRole("button", { name: "Insert transcription and send", exact: true }).click();
    await dictation.waitForFinish();
    for (const name of ["both", "a", "b"] as const) await expect(target(name)).toBeDisabled();
    await expect(target("b")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("composer-dictation-status")).toBeVisible();
    expect(await composer.boundingBox()).toEqual(boxBefore);

    await dictation.transcribe("spoken words");
    expect(await dictation.heldRequest()).toMatchObject({
      target: "b",
      prompt: "Rename the file.\nRun it again. spoken words",
    });
  } finally {
    await replay.cleanup();
  }
});
