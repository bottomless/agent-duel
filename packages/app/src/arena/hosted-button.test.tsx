/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedButton } from "./hosted-button";

vi.stubGlobal("React", React);

const channel = "agent-duel-hosted-button";
const url = "https://control.test/api/arena/hosted-button/ticket";

function frameOf(view: ReturnType<typeof render>) {
  const frame = view.container.querySelector("iframe");
  if (!frame?.contentWindow) throw new Error("The hosted page is not mounted");
  return frame;
}

function post(view: ReturnType<typeof render>, message: Record<string, unknown>) {
  const source = frameOf(view).contentWindow;
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { source, data: { channel, ...message } }));
  });
}

function isInert(element: HTMLElement) {
  return element.closest("[inert]") !== null;
}

interface Options {
  pageUrl?: string | null;
  label?: string;
  hint?: string;
  disabled?: boolean;
}

describe("HostedButton", () => {
  const onVote = vi.fn();
  const onPress = vi.fn();

  function button({ pageUrl = url, label = "Choose A", hint, disabled }: Options = {}) {
    return (
      <HostedButton
        url={pageUrl}
        choice="a"
        label={label}
        hint={hint}
        disabled={disabled}
        onVote={onVote}
      >
        <button type="button" data-testid="own" onClick={onPress}>
          {label}
        </button>
      </HostedButton>
    );
  }

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("leaves the button underneath working until the page is ready", () => {
    const view = render(button());
    expect(isInert(view.getByTestId("own"))).toBe(false);
    fireEvent.click(view.getByTestId("own"));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("makes the button underneath inert once the page is ready, so there is one tab stop", () => {
    const view = render(button());
    post(view, { type: "ready" });
    expect(isInert(view.getByTestId("own"))).toBe(true);
    expect(isInert(frameOf(view))).toBe(false);
    expect(frameOf(view).tabIndex).toBe(0);
    post(view, { type: "submit", token: "token-1" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("token-1");
  });

  it("keeps a button without a hosted page working", () => {
    const view = render(button({ pageUrl: null }));
    expect(view.container.querySelector("iframe")).toBeNull();
    expect(isInert(view.getByTestId("own"))).toBe(false);
  });

  it("moves focus from the button to the page that takes over", () => {
    const view = render(button());
    view.getByTestId("own").focus();
    post(view, { type: "ready" });
    expect(document.activeElement).toBe(frameOf(view));
  });

  it("does not take focus from elsewhere when the page becomes ready", () => {
    const view = render(button());
    post(view, { type: "ready" });
    expect(document.activeElement).toBe(document.body);
  });

  it("shows the disabled button itself, and takes the page back when it is enabled", () => {
    const view = render(button());
    post(view, { type: "ready" });
    view.rerender(button({ disabled: true }));
    expect(isInert(view.getByTestId("own"))).toBe(false);
    expect(frameOf(view).tabIndex).toBe(-1);
    view.rerender(button());
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("gives the button back while a new page loads, and when the page goes away", () => {
    const view = render(button());
    post(view, { type: "ready" });
    view.rerender(button({ label: "Accept A" }));
    expect(isInert(view.getByTestId("own"))).toBe(false);
    post(view, { type: "ready" });
    expect(isInert(view.getByTestId("own"))).toBe(true);
    view.rerender(button({ label: "Accept A", pageUrl: null }));
    expect(isInert(view.getByTestId("own"))).toBe(false);
  });

  it("passes the label and the hint to the page", () => {
    const view = render(button({ label: "Tie", hint: "Keeps Agent A's work" }));
    const { searchParams } = new URL(frameOf(view).src);
    expect(searchParams.get("label")).toBe("Tie");
    expect(searchParams.get("hint")).toBe("Keeps Agent A's work");
  });
});
