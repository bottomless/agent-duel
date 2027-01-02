/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatFeedbackCard } from "./chat-feedback-card";

vi.stubGlobal("React", React);
const { submit, check, add } = vi.hoisted(() => ({
  submit: vi.fn(async () => ({})),
  check: vi.fn(async (): Promise<string | null> => "alice"),
  add: vi.fn(async (_login: string) => true),
}));
vi.mock("./availability", () => ({ useFeedbackAvailable: () => true }));
vi.mock("./prompt-store", () => ({
  useChatFeedbackPrompt: () => ({ show: true, finish: () => {} }),
}));
vi.mock("./client", () => ({ submitFeedback: submit, buildFeedbackDetails: () => ({}) }));
vi.mock("@/accounts/endpoint", () => ({ useAccountsEndpoint: () => ({}) }));
vi.mock("@/accounts/session-store", () => ({
  useAccountSessionStore: (select: (state: unknown) => unknown) =>
    select({ session: { user: { id: "user" }, token: "token" } }),
}));
vi.mock("@/desktop/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/desktop/host")>()),
  getDesktopHost: () => ({ githubStar: { check, add } }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});
function mount() {
  return render(
    <ChatFeedbackCard battleId="battle" agentId="agent" workspaceId="workspace" promptEligible />,
  );
}
function click(id: string) {
  fireEvent.click(screen.getByTestId("chat-feedback-" + id));
}

it("offers once after successful Great feedback and only stars on click", async () => {
  const card = mount();
  expect(check).not.toHaveBeenCalled();
  click("submit");
  await screen.findByTestId("chat-feedback-star");
  expect(screen.getByText(/@alice/)).toBeTruthy();
  expect(add).not.toHaveBeenCalled();
  click("star");
  await screen.findByTestId("chat-feedback-starred");
  expect(add).toHaveBeenCalledExactlyOnceWith("alice");
  card.unmount();
  mount();
  click("submit");
  await screen.findByTestId("chat-feedback-success");
  expect(check).toHaveBeenCalledTimes(1);
});
it.each(["okay", "not-great"])("skips GitHub for %s", async (rating) => {
  mount();
  click(rating);
  click("submit");
  await screen.findByTestId("chat-feedback-success");
  expect(check).not.toHaveBeenCalled();
});
it("skips GitHub when submission fails", async () => {
  submit.mockRejectedValueOnce(new Error("offline"));
  mount();
  click("submit");
  await screen.findByTestId("chat-feedback-error");
  expect(check).not.toHaveBeenCalled();
});
it("leaves just the thank-you when the CLI cannot offer a star", async () => {
  check.mockResolvedValueOnce(null);
  mount();
  click("submit");
  await screen.findByTestId("chat-feedback-success");
  expect(check).toHaveBeenCalledOnce();
  expect(screen.queryByTestId("chat-feedback-star")).toBeNull();
});
it("remembers Maybe later without writing to GitHub", async () => {
  const card = mount();
  click("submit");
  await screen.findByTestId("chat-feedback-later");
  click("later");
  expect(screen.queryByTestId("chat-feedback-card")).toBeNull();
  card.unmount();
  mount();
  click("submit");
  await screen.findByTestId("chat-feedback-success");
  expect(check).toHaveBeenCalledOnce();
  expect(add).not.toHaveBeenCalled();
});
