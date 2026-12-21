/** @vitest-environment jsdom */
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { useAccountSessionStore, type AccountSession } from "./session-store";
import { TermsAcceptanceModal } from "./terms-acceptance-modal";

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: React.PropsWithChildren) => children,
}));

void i18n;
const session: AccountSession = {
  user: { id: "u", email: "dev@example.com", name: null, image: null },
  method: "email",
  token: "session",
};
const documents = {
  termsVersion: "1",
  termsUrl: "https://example.com/terms",
  privacyPolicyVersion: "1",
  privacyPolicyUrl: "https://example.com/privacy",
};
const endpoint = { baseUrl: "http://localhost", authHeader: null, daemonPassword: null };

afterEach(() => {
  cleanup();
  useAccountSessionStore.setState(useAccountSessionStore.getInitialState());
  vi.unstubAllGlobals();
});

function submitAcceptance() {
  vi.stubGlobal("React", React);
  useAccountSessionStore.getState().setSession(session);
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <TermsAcceptanceModal endpoint={endpoint} session={session} documents={documents} />
    </QueryClientProvider>,
  );
  const checkbox = view.getByTestId("legal-checkbox");
  const submit = view.getByTestId("accept-terms");
  fireEvent.click(checkbox);
  fireEvent.click(submit);
  return { view, checkbox, submit };
}

it("shows the server's version conflict and requires agreement again", async () => {
  const conflict = Response.json({ error: "The terms have changed." }, { status: 409 });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(conflict));
  const { view, checkbox } = submitAcceptance();
  expect((await view.findByRole("alert")).textContent).toBe("The terms have changed.");
  expect(checkbox.textContent).toBe("");
  expect(useAccountSessionStore.getState().termsAcceptances).toBe(0);
});

it.each([
  ["fetch fails", () => Promise.reject(new TypeError("Failed to fetch"))],
  [
    "the control plane is unreachable",
    () =>
      Promise.resolve(
        Response.json(
          { code: "control_plane_unreachable", error: "Server unreachable" },
          { status: 503 },
        ),
      ),
  ],
] as const)("keeps the checkbox checked and allows retry when %s", async (_, fail) => {
  const accepted = {
    termsVersion: "1",
    privacyPolicyVersion: "1",
    acceptedAt: "2026-12-16T00:00:00.000Z",
  };
  const response = { user: { ...session.user, legalAcceptance: accepted }, method: session.method };
  const request = vi
    .fn()
    .mockImplementationOnce(fail)
    .mockResolvedValueOnce(Response.json(response));
  vi.stubGlobal("fetch", request);
  const { view, checkbox, submit } = submitAcceptance();
  expect((await view.findByRole("alert")).textContent).toBe(
    "Couldn't save your acceptance. Check your connection and try again.",
  );
  expect(checkbox.textContent).toBe("✓");
  expect(useAccountSessionStore.getState().termsAcceptances).toBe(0);
  fireEvent.click(submit);
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  await waitFor(() => expect(useAccountSessionStore.getState().termsAcceptances).toBe(1));
  expect(request).toHaveBeenCalledTimes(2);
});
