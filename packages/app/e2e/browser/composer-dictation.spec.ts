import { expect, test, type Page } from "../support/fixtures";
import {
  attachFileFromMenu,
  composerLocator,
  dropFileOnComposer,
  expectComposerDraft,
  expectComposerEditable,
  expectComposerVisible,
  fillComposerDraft,
  submitMessage,
} from "../support/helpers/composer";
import { controlDictation } from "../support/helpers/dictation";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const NOTES = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") };

function userMessages(page: Page) {
  return page.getByTestId("user-message");
}

function sendButton(page: Page) {
  return page.getByRole("button", { name: "Insert transcription and send", exact: true });
}

function attachButton(page: Page) {
  return page.getByTestId("message-input-attach-button").filter({ visible: true });
}

function attachments(page: Page) {
  return page
    .getByTestId("composer-pending-file-attachment")
    .or(page.getByTestId("composer-file-attachment-pill"));
}

async function disableBattleMode(page: Page): Promise<void> {
  const toggle = page.getByTestId("arena-battle-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
}

async function startDictation(page: Page, waitForAudio: () => Promise<void>): Promise<void> {
  await page.getByRole("button", { name: "Start dictation", exact: true }).click();
  await waitForAudio();
}

test.describe("Composer dictation", () => {
  test("nothing can join the message between Send and the transcript", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-lock-",
      title: "Dictation lock",
    });
    const dictation = await controlDictation(page);
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await disableBattleMode(page);
      await submitMessage(page, "earlier message");
      await expect(userMessages(page)).toHaveCount(1, { timeout: 30_000 });
      await expectComposerDraft(page, "");

      const plus = await attachButton(page).boundingBox();
      await startDictation(page, dictation.waitForAudio);
      const cancel = page.getByRole("button", { name: "Cancel dictation", exact: true });
      await expect(cancel).toBeEnabled();
      await expect(attachButton(page)).toHaveCount(0);
      expect(await cancel.boundingBox()).toEqual(plus);

      await sendButton(page).click();
      await dictation.waitForFinish();
      await expect(composerLocator(page)).not.toBeEditable();
      await expect(cancel).toBeDisabled();

      await composerLocator(page).press("ArrowUp");
      await page.keyboard.type("typed late");
      await composerLocator(page).press("Enter");
      await composerLocator(page).press("ControlOrMeta+d");
      await dropFileOnComposer(page, NOTES);
      await expectComposerDraft(page, "");
      await expect(attachments(page)).toHaveCount(0);

      await dictation.transcribe("spoken words");
      await expect(userMessages(page)).toHaveCount(2, { timeout: 30_000 });
      await expect(userMessages(page).last()).toContainText("spoken words");
      await expect(userMessages(page).last()).not.toContainText("earlier message");
      await expectComposerEditable(page);
      await expectComposerDraft(page, "");
      await expect(attachButton(page)).toHaveCount(1);
      expect(dictation.startCount()).toBe(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("a dictated message waits for its upload and stays a draft when the upload fails", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-upload-",
      title: "Dictation upload",
    });
    const dictation = await controlDictation(page);
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await fillComposerDraft(page, "Read the file.");
      await attachFileFromMenu(page, NOTES);
      await dictation.waitForUpload();
      await startDictation(page, dictation.waitForAudio);
      await expect(page.getByTestId("composer-dictation-draft")).toHaveText(
        "Read the file. Listening…",
      );
      await expect(sendButton(page)).toBeDisabled();

      await composerLocator(page).press("ControlOrMeta+d");
      await dictation.transcribe("Then fix it.");
      await expectComposerDraft(page, "Read the file. Then fix it.");
      await expectComposerEditable(page);

      await dictation.failUpload("Upload failed in this test.");
      await expect(attachments(page)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
      await expectComposerDraft(page, "Read the file. Then fix it.");
      await expect(userMessages(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });
});
