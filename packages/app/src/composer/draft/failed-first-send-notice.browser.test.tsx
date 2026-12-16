import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ScrollView, View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAccountSessionStore } from "@/accounts/session-store";
import { ComposerDock } from "@/composer/dock";
import { i18n } from "@/i18n/i18next";
import { FailedFirstSendNotice } from "./failed-first-send-notice";
import { useFailedFirstSendNotice } from "./failed-first-send";

void i18n;
const surfaceStyle = { height: 300, width: 360 };
const scrollStyle = { flex: 1 };
const composerStyle = { height: 80, flexShrink: 0 };
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  useFailedFirstSendNotice.getState().dismiss();
  useAccountSessionStore.setState(useAccountSessionStore.getInitialState());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([true, false])(
  "keeps a long persistent failure out of the composer (centered=%s) and dismisses it",
  async (centered) => {
    act(() => {
      useFailedFirstSendNotice.getState().show({
        error: "Backup failed. ".repeat(1000),
        nextStep: "Your message is saved. Resolve the error above, then send it again.",
      });
      root.render(
        <View style={surfaceStyle}>
          <ComposerDock centered={centered}>
            {centered ? (
              <FailedFirstSendNotice />
            ) : (
              <ScrollView style={scrollStyle}>
                <FailedFirstSendNotice />
              </ScrollView>
            )}
            <textarea data-testid="composer" style={composerStyle} defaultValue="Saved prompt" />
          </ComposerDock>
        </View>,
      );
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const composer = container.querySelector<HTMLTextAreaElement>("textarea");
    const dismiss = container.querySelector<HTMLElement>(
      '[data-testid="failed-first-send-notice-dismiss"]',
    );
    expect(composer).not.toBeNull();
    expect(dismiss).not.toBeNull();
    if (!composer || !dismiss) throw new Error("Missing failure controls");
    expect(dismiss.getAttribute("aria-label")).toBe(i18n.t("common.actions.dismiss"));
    const closeBounds = dismiss.getBoundingClientRect();
    expect(closeBounds.width).toBeGreaterThanOrEqual(20);
    expect(closeBounds.height).toBeGreaterThanOrEqual(20);
    const bounds = composer.getBoundingClientRect();
    expect(bounds.height).toBeGreaterThanOrEqual(80);
    expect(bounds.bottom).toBeLessThanOrEqual(container.getBoundingClientRect().bottom);
    expect(document.elementFromPoint(bounds.left + 10, bounds.top + 10)).toBe(composer);
    composer.focus();
    expect(document.activeElement).toBe(composer);
    act(() => dismiss.click());
    expect(container.querySelector('[data-testid="failed-first-send-notice"]')).toBeNull();
    expect(composer.value).toBe("Saved prompt");
  },
);

function renderTermsFailure() {
  useAccountSessionStore.setState({ checkStatus: "failed" });
  const session = useAccountSessionStore.getState();
  const refusal = { sessionChanges: session.sessionChanges, acceptances: session.termsAcceptances };
  act(() => {
    useFailedFirstSendNotice
      .getState()
      .show({ error: "Terms required", nextStep: "Send again", terms: refusal });
    root.render(<FailedFirstSendNotice />);
  });
  return { session, refusal };
}

it("rechecks the terms on request without sending or dismissing the draft", () => {
  const { session, refusal } = renderTermsFailure();
  const review = container.querySelector<HTMLElement>('[data-testid="first-send-review-terms"]');
  if (!review) throw new Error("Missing Review terms");
  expect(container.textContent).not.toContain("Send again");
  expect(container.textContent).toContain("Couldn't load the updated terms");
  act(() => review.click());
  expect(useAccountSessionStore.getState().checkRequest).toBe(session.checkRequest + 1);
  expect(useFailedFirstSendNotice.getState().notice?.terms).toEqual(refusal);
  expect(useAccountSessionStore.getState().termsAcceptances).toBe(refusal.acceptances);
});

it.each(["acceptance", "sign-out", "accepted on another device"])(
  "hides a resolved terms notice after %s",
  (resolution) => {
    const { session } = renderTermsFailure();
    const alert = () => container.querySelector('[data-testid="failed-first-send-notice"]');
    expect(alert()).not.toBeNull();
    act(() => {
      if (resolution === "acceptance") session.noteTermsAccepted();
      if (resolution === "sign-out") session.clearSession();
      if (resolution === "accepted on another device") {
        useAccountSessionStore.setState({ checkStatus: "current" });
      }
    });
    expect(alert()).toBeNull();
  },
);
