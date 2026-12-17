import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import {
  confirmDialogWithChoice,
  type ConfirmDialogAnswer,
  type ConfirmDialogChoices,
} from "@/utils/confirm-dialog";
import { ConfirmDialogHost } from "./confirm-dialog-host";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<ConfirmDialogHost />);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

/** The free-text field's testID may land on a wrapper rather than the actual input node. */
function freeTextInput(): HTMLInputElement | HTMLTextAreaElement | null {
  const node = byTestId("confirm-dialog-free-text");
  if (!node) return null;
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return node;
  return node.querySelector("input, textarea");
}

function click(testId: string): void {
  act(() => {
    byTestId(testId)?.click();
  });
}

function askWithChoice(title: string, choices: ConfirmDialogChoices): Promise<ConfirmDialogAnswer> {
  let answer: Promise<ConfirmDialogAnswer> = Promise.resolve({ confirmed: false });
  act(() => {
    answer = confirmDialogWithChoice({ title, message: "Gone.", choices });
  });
  return answer;
}

const discardChoices: ConfirmDialogChoices = {
  label: "Why? (optional)",
  options: [
    { id: "both_wrong", label: "Both wrong" },
    { id: "changed_mind", label: "Changed my mind" },
    { id: "other", label: "Other" },
  ],
  freeTextOptionId: "other",
  freeTextPlaceholder: "Say more",
};

it("hides the free-text field until the matching choice is picked", async () => {
  askWithChoice("Discard this battle?", discardChoices);
  expect(byTestId("confirm-dialog-free-text")).toBeNull();

  click("confirm-dialog-choice-both_wrong");
  // A different choice should not reveal the field: only "other" does.
  expect(byTestId("confirm-dialog-free-text")).toBeNull();

  click("confirm-dialog-choice-other");
  expect(byTestId("confirm-dialog-free-text")).not.toBeNull();
});

it("sends the typed reason alongside the choice, trimmed, only when non-empty", async () => {
  const answer = askWithChoice("Discard this battle?", discardChoices);
  click("confirm-dialog-choice-other");
  await userEvent.fill(freeTextInput()!, "Realized the goal was wrong");
  click("confirm-dialog-confirm");
  await expect(answer).resolves.toEqual({
    confirmed: true,
    choice: "other",
    text: "Realized the goal was wrong",
  });
});

it("omits text when the field is left empty", async () => {
  const answer = askWithChoice("Discard this battle?", discardChoices);
  click("confirm-dialog-choice-other");
  click("confirm-dialog-confirm");
  await expect(answer).resolves.toEqual({ confirmed: true, choice: "other" });
});

it("closes on Escape even while the free-text field has focus", async () => {
  const answer = askWithChoice("Discard this battle?", discardChoices);
  click("confirm-dialog-choice-other");
  await userEvent.click(freeTextInput()!);
  await userEvent.keyboard("some text");
  await userEvent.keyboard("{Escape}");
  await expect(answer).resolves.toEqual({ confirmed: false });
});

it("clears the field's value for the next question", async () => {
  const first = askWithChoice("Discard this battle?", discardChoices);
  click("confirm-dialog-choice-other");
  await userEvent.fill(freeTextInput()!, "Leftover text");
  click("confirm-dialog-confirm");
  await first;

  const second = askWithChoice("Discard this battle?", discardChoices);
  click("confirm-dialog-choice-other");
  const secondInput = freeTextInput()!;
  expect(secondInput.value).toBe("");
  click("confirm-dialog-confirm");
  await expect(second).resolves.toEqual({ confirmed: true, choice: "other" });
});
