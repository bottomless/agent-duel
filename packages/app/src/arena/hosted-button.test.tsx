/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { Freeze } from "react-freeze";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOSTED_BUTTON_LOADING_AFTER_MS,
  HostedButton,
  HostedButtonFrames,
  useHostedButtonFrames,
  type HostedButtonChoice,
  type HostedButtonPage,
} from "./hosted-button";
import { keepHostedPages, toldHostedPage, type MovingElement } from "./hosted-button.test-helpers";
import {
  HOSTED_PAGE_ANSWER_MS,
  HOSTED_PAGE_CHECK_MS,
  HOSTED_PAGE_LOAD_MS,
  HOSTED_PAGE_RETRY_LATER_MS,
  HOSTED_PAGE_RETRY_MS,
} from "./hosted-frames";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const channel = "agent-duel-hosted-button";
const ready: HostedButtonPage = {
  status: "ready",
  url: "https://control.test/api/arena/hosted-button/ticket",
};
const choices: readonly HostedButtonChoice[] = ["a", "tie"];

type View = ReturnType<typeof render>;

/** The pages loaded, over a button or waiting for one. */
function frames() {
  return [...document.querySelectorAll<HTMLIFrameElement>("iframe:not([data-backing])")];
}

function frameOf(_view: View, choice: HostedButtonChoice = "a") {
  const frame = frames().find(
    (candidate) => new URL(candidate.src).searchParams.get("choice") === choice,
  );
  if (!frame?.contentWindow) throw new Error(`No hosted page for ${choice}`);
  return frame;
}

/** A message from the page in `frame`. */
function postFrom(frame: HTMLIFrameElement, message: Record<string, unknown>) {
  const source = frame.contentWindow;
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { source, data: { channel, ...message } }));
  });
}

function post(view: View, message: Record<string, unknown>, choice: HostedButtonChoice = "a") {
  postFrom(frameOf(view, choice), message);
}

const told = toldHostedPage;

function isInert(element: HTMLElement) {
  return element.closest("[inert]") !== null;
}

function pass(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** What a vote from the button underneath says about its page. */
function reason(token: unknown) {
  if (typeof token !== "string" || !token.startsWith("none.")) throw new Error("No reason sent");
  return JSON.parse(atob(token.slice(5).replace(/-/g, "+").replace(/_/g, "/")));
}

interface Options {
  page?: HostedButtonPage;
  /** The battle turn the buttons are for. */
  scope?: string;
  label?: string;
  hint?: string;
  disabled?: boolean;
  /** False for a pill that shows no button for the choice yet. */
  button?: boolean;
  frozen?: boolean;
}

describe("HostedButton", () => {
  const onVote = vi.fn();

  // As the battle's pill: there from the battle's start, with buttons only once there is a choice.
  function Pill({
    page,
    scope,
    children,
  }: {
    page: HostedButtonPage;
    scope: string;
    children: React.ReactNode;
  }) {
    const hostedFrames = useHostedButtonFrames(scope, page, choices);
    return <HostedButtonFrames frames={hostedFrames}>{children}</HostedButtonFrames>;
  }

  function pill({
    page = ready,
    scope = "turn-1",
    label = "Choose A",
    hint,
    disabled,
    button = true,
    frozen = false,
  }: Options = {}) {
    return (
      <Freeze freeze={frozen}>
        <Pill page={page} scope={scope}>
          {button ? (
            <HostedButton choice="a" label={label} hint={hint} disabled={disabled} onVote={onVote}>
              {(own) => (
                <button
                  type="button"
                  data-testid="own"
                  data-loading={own.loading}
                  onClick={own.onPress}
                >
                  {label}
                </button>
              )}
            </HostedButton>
          ) : null}
        </Pill>
      </Freeze>
    );
  }

  let restorePages = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    restorePages = keepHostedPages();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    restorePages();
  });

  it("holds the button underneath until the page is ready, then hands the page's token to the vote", () => {
    const view = render(pill());
    const own = view.getByTestId("own");
    expect(isInert(own)).toBe(true);
    // Most pages are there before anyone notices the wait.
    expect(own.dataset.loading).toBe("false");
    pass(HOSTED_BUTTON_LOADING_AFTER_MS);
    expect(own.dataset.loading).toBe("true");

    post(view, { type: "ready" });
    expect(isInert(own)).toBe(true);
    expect(own.dataset.loading).toBe("false");
    expect(isInert(frameOf(view))).toBe(false);
    expect(frameOf(view).tabIndex).toBe(0);
    post(view, { type: "submit", token: "token-1" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("token-1");
  });

  it("holds the button while the daemon is still asked for the page", () => {
    const view = render(pill({ page: { status: "pending" } }));
    expect(frames()).toEqual([]);
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("leaves a button without a control plane as the app's own, and sends nothing with its vote", () => {
    const view = render(pill({ page: { status: "none" } }));
    expect(frames()).toEqual([]);
    const own = view.getByTestId("own");
    expect(isInert(own)).toBe(false);
    pass(HOSTED_BUTTON_LOADING_AFTER_MS);
    expect(own.dataset.loading).toBe("false");
    fireEvent.click(own);
    expect(onVote).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("loads every choice's page before a button shows, and has it over the button from its first frame", () => {
    const view = render(pill({ button: false }));
    const early = frameOf(view);
    expect(new URL(frameOf(view, "tie").src).searchParams.get("choice")).toBe("tie");
    postFrom(early, { type: "ready" });

    view.rerender(pill());
    const own = view.getByTestId("own");
    expect(frameOf(view)).toBe(early);
    expect(isInert(own)).toBe(true);
    expect(own.dataset.loading).toBe("false");
    expect(own.closest("[inert]")?.parentElement?.contains(early)).toBe(true);
    expect(early.title).toBe("Choose A");
    expect(told(early)).toContainEqual(
      expect.objectContaining({ type: "label", label: "Choose A" }),
    );
  });

  it("keeps the page when the button's label changes or the button leaves and returns", () => {
    const view = render(pill({ label: "Choose A early" }));
    const frame = frameOf(view);
    post(view, { type: "ready" });
    expect(told(frame)).toContainEqual(expect.objectContaining({ label: "Choose A early" }));

    view.rerender(pill({ label: "Choose A", hint: "Applies its work" }));
    expect(frameOf(view)).toBe(frame);
    expect(isInert(view.getByTestId("own"))).toBe(true);
    expect(told(frame)).toContainEqual(
      expect.objectContaining({ type: "label", label: "Choose A", hint: "Applies its work" }),
    );

    view.rerender(pill({ button: false }));
    expect(frameOf(view)).toBe(frame);
    expect(frame.tabIndex).toBe(-1);
    view.rerender(pill());
    expect(frameOf(view)).toBe(frame);
    expect(isInert(view.getByTestId("own"))).toBe(true);
    post(view, { type: "submit", token: "token-2" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("token-2");
  });

  it("gives a click to the button it was made on, not to the one that replaced it", () => {
    const view = render(pill({ label: "Choose A early" }));
    const frame = frameOf(view);
    post(view, { type: "ready" });
    const shown = () => told(frame).findLast((message) => message.type === "label")?.id;
    const early = shown();
    expect(early).toEqual(expect.any(String));

    // The page was still asking the desktop host when the other side finished.
    post(view, { type: "call", requestId: "1", request: "{}" });
    view.rerender(pill({ label: "Choose A" }));
    post(view, { type: "submit", token: "late", id: early });
    expect(onVote).not.toHaveBeenCalled();

    post(view, { type: "submit", token: "current", id: shown() });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("current");
  });

  it("tells a late click by the question it asked, from a page that names no button", () => {
    const view = render(pill({ label: "Choose A early" }));
    post(view, { type: "ready" });
    post(view, { type: "call", requestId: "1", request: "{}" });
    view.rerender(pill({ label: "Choose A" }));
    post(view, { type: "submit", token: "late" });
    expect(onVote).not.toHaveBeenCalled();

    post(view, { type: "call", requestId: "2", request: "{}" });
    post(view, { type: "submit", token: "current" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("current");
  });

  it("asks a loaded page whether it is ready, so a report it missed is not the only one", () => {
    const view = render(pill());
    const frame = frameOf(view);
    fireEvent.load(frame);
    const [hello] = told(frame);
    expect(hello).toMatchObject({ channel, type: "hello", id: expect.any(String) });
    post(view, { type: "ready", id: hello?.id });
    expect(view.getByTestId("own").dataset.loading).toBe("false");
    post(view, { type: "submit", token: "token-3" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("token-3");
  });

  it("loads a page again when it does not come, then lets the button underneath vote and say why", () => {
    const view = render(pill());
    const first = frameOf(view);
    const own = view.getByTestId("own");

    pass(HOSTED_PAGE_LOAD_MS);
    expect(isInert(own)).toBe(true);
    pass(HOSTED_PAGE_RETRY_MS);
    const second = frameOf(view);
    expect(second).not.toBe(first);
    expect(isInert(own)).toBe(true);

    pass(HOSTED_PAGE_LOAD_MS);
    expect(isInert(own)).toBe(false);
    expect(own.dataset.loading).toBe("false");
    fireEvent.click(own);
    expect(onVote).toHaveBeenCalledTimes(1);
    expect(reason(onVote.mock.calls[0]?.[0])).toEqual({
      reason: "no_page",
      detail: "no_load",
      attempts: 2,
      waitedMs: HOSTED_PAGE_LOAD_MS * 2 + HOSTED_PAGE_RETRY_MS,
    });

    // It keeps trying, and takes the click back when a page comes.
    pass(HOSTED_PAGE_RETRY_LATER_MS);
    expect(frameOf(view)).not.toBe(second);
    post(view, { type: "ready" });
    expect(isInert(own)).toBe(true);
  });

  it("takes a frame that loaded something silent for no page, sooner than one that loaded nothing", () => {
    const view = render(pill());
    fireEvent.load(frameOf(view));
    pass(HOSTED_PAGE_ANSWER_MS + HOSTED_PAGE_RETRY_MS);
    fireEvent.load(frameOf(view));
    pass(HOSTED_PAGE_ANSWER_MS);
    const own = view.getByTestId("own");
    expect(isInert(own)).toBe(false);
    fireEvent.click(own);
    expect(reason(onVote.mock.calls[0]?.[0])).toMatchObject({
      reason: "no_page",
      detail: "no_answer",
      attempts: 2,
    });
  });

  it("uses a page that answers after the app stopped waiting for it", () => {
    const view = render(pill());
    const slow = frameOf(view);
    pass(HOSTED_PAGE_LOAD_MS);
    postFrom(slow, { type: "ready" });
    pass(HOSTED_PAGE_RETRY_MS);
    expect(frameOf(view)).toBe(slow);
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("lets the button underneath vote and say why when the control plane gave no page", () => {
    const view = render(pill({ page: { status: "unavailable", detail: "http_503" } }));
    const own = view.getByTestId("own");
    expect(isInert(own)).toBe(false);
    pass(1_000);
    fireEvent.click(own);
    expect(reason(onVote.mock.calls[0]?.[0])).toEqual({
      reason: "no_url",
      detail: "http_503",
      waitedMs: 1_000,
    });

    // The daemon is asked again, and a page that comes then takes the click.
    view.rerender(pill());
    expect(isInert(own)).toBe(true);
    post(view, { type: "ready" });
    expect(isInert(own)).toBe(true);
  });

  it("keeps a working page when a later answer from the daemon has none", () => {
    const view = render(pill());
    const frame = frameOf(view);
    post(view, { type: "ready" });
    view.rerender(pill({ page: { status: "unavailable", detail: "network" } }));
    expect(frameOf(view)).toBe(frame);
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("sends nothing with a press that went around a page that was there", () => {
    const view = render(pill());
    post(view, { type: "ready" });
    // An inert button takes no pointer or key press; `click()` still reaches it.
    fireEvent.click(view.getByTestId("own"));
    expect(onVote).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("votes, and says so, when a click lands where a ready page should have been", () => {
    const view = render(pill());
    post(view, { type: "ready" });
    const slot = frameOf(view).parentElement?.parentElement;
    if (!slot) throw new Error("The page is not over its button");
    fireEvent.click(slot);
    expect(reason(onVote.mock.calls[0]?.[0])).toMatchObject({ reason: "uncovered", attempts: 1 });
  });

  describe("in a chat that goes to the background", () => {
    it("hears a page that became ready meanwhile", () => {
      const view = render(pill());
      const frame = frameOf(view);
      view.rerender(pill({ frozen: true }));
      postFrom(frame, { type: "ready" });

      view.rerender(pill());
      const own = view.getByTestId("own");
      expect(isInert(own)).toBe(true);
      expect(own.dataset.loading).toBe("false");
      postFrom(frame, { type: "submit", token: "token-4" });
      expect(onVote).toHaveBeenCalledExactlyOnceWith("token-4");
    });

    it("takes the vote of a click made just before the chat was left", () => {
      const view = render(pill());
      const frame = frameOf(view);
      post(view, { type: "ready" });
      post(view, { type: "call", requestId: "1", request: "{}" });
      view.rerender(pill({ frozen: true }));
      postFrom(frame, { type: "submit", token: "token-5" });
      expect(onVote).toHaveBeenCalledExactlyOnceWith("token-5");
    });

    it("asks its pages again when the chat returns, and loads one that has gone", () => {
      const view = render(pill());
      const frame = frameOf(view);
      fireEvent.load(frame);
      post(view, { type: "ready", id: told(frame)[0]?.id });
      view.rerender(pill({ frozen: true }));
      told(frame);

      view.rerender(pill());
      expect(told(frame)).toContainEqual(expect.objectContaining({ type: "hello" }));
      const own = view.getByTestId("own");
      expect(isInert(own)).toBe(true);
      pass(HOSTED_PAGE_ANSWER_MS);
      expect(frameOf(view)).not.toBe(frame);
      expect(isInert(own)).toBe(true);
      pass(HOSTED_BUTTON_LOADING_AFTER_MS);
      expect(own.dataset.loading).toBe("true");
    });
  });

  it("asks a ready page from time to time whether it still is, and leaves one that answers", () => {
    const view = render(pill());
    const frame = frameOf(view);
    fireEvent.load(frame);
    post(view, { type: "ready", id: told(frame)[0]?.id });
    told(frame);

    pass(HOSTED_PAGE_CHECK_MS);
    const [hello] = told(frame);
    expect(hello).toMatchObject({ type: "hello" });
    post(view, { type: "ready", id: hello?.id });
    pass(HOSTED_PAGE_ANSWER_MS);
    expect(frameOf(view)).toBe(frame);
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("does not take a page that never answers questions for gone", () => {
    const view = render(pill());
    const frame = frameOf(view);
    post(view, { type: "ready" });
    pass(HOSTED_PAGE_CHECK_MS + HOSTED_PAGE_ANSWER_MS);
    expect(frameOf(view)).toBe(frame);
    expect(isInert(view.getByTestId("own"))).toBe(true);
  });

  it("moves focus from the button to the page that takes over", () => {
    const view = render(pill());
    pass(HOSTED_PAGE_LOAD_MS + HOSTED_PAGE_RETRY_MS + HOSTED_PAGE_LOAD_MS);
    const own = view.getByTestId("own");
    own.focus();
    expect(document.activeElement).toBe(own);
    pass(HOSTED_PAGE_RETRY_LATER_MS);
    post(view, { type: "ready" });
    expect(document.activeElement).toBe(frameOf(view));
  });

  it("does not take focus from elsewhere when the page becomes ready", () => {
    const view = render(pill());
    post(view, { type: "ready" });
    expect(document.activeElement).toBe(document.body);
  });

  it("shows the disabled button itself, and takes the page back when it is enabled", () => {
    const view = render(pill());
    post(view, { type: "ready" });
    view.rerender(pill({ disabled: true }));
    expect(isInert(view.getByTestId("own"))).toBe(false);
    expect(frameOf(view).tabIndex).toBe(-1);
    post(view, { type: "submit", token: "while-disabled" });
    expect(onVote).not.toHaveBeenCalled();
    view.rerender(pill());
    expect(isInert(view.getByTestId("own"))).toBe(true);
    expect(frameOf(view).tabIndex).toBe(0);
  });

  it("passes the label and the hint in the address of a page that loads under a button", () => {
    const view = render(pill({ label: "Tie", hint: "Keeps Agent A's work" }));
    const { searchParams } = new URL(frameOf(view).src);
    expect(searchParams.get("label")).toBe("Tie");
    expect(searchParams.get("hint")).toBe("Keeps Agent A's work");
    expect(frameOf(view).title).toBe("Tie");
  });

  it("waits for the page to load again where the browser cannot move it intact", () => {
    const prototype: MovingElement = Element.prototype;
    delete prototype.moveBefore;
    const view = render(pill({ button: false }));
    const frame = frameOf(view);
    postFrom(frame, { type: "ready" });

    view.rerender(pill());
    const own = view.getByTestId("own");
    expect(frameOf(view)).toBe(frame);
    expect(isInert(own)).toBe(true);
    pass(HOSTED_BUTTON_LOADING_AFTER_MS);
    expect(own.dataset.loading).toBe("true");
    postFrom(frame, { type: "ready" });
    expect(own.dataset.loading).toBe("false");
    postFrom(frame, { type: "submit", token: "token-6" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("token-6");
  });

  it("starts over for another turn, and takes no vote from the turn before", () => {
    const view = render(pill());
    const old = frameOf(view);
    post(view, { type: "ready" });

    const next: HostedButtonPage = { status: "ready", url: `${ready.url}-2` };
    view.rerender(pill({ scope: "turn-2", page: { status: "pending" } }));
    expect(frames()).toEqual([]);
    expect(isInert(view.getByTestId("own"))).toBe(true);
    postFrom(old, { type: "submit", token: "old-turn" });
    expect(onVote).not.toHaveBeenCalled();

    view.rerender(pill({ scope: "turn-2", page: next }));
    expect(frameOf(view).src.startsWith(`${ready.url}-2?`)).toBe(true);
    post(view, { type: "ready" });
    post(view, { type: "submit", token: "new-turn" });
    expect(onVote).toHaveBeenCalledExactlyOnceWith("new-turn");
  });

  it("takes its pages away with the pill", () => {
    const view = render(pill());
    expect(frames()).toHaveLength(2);
    view.unmount();
    expect(frames()).toEqual([]);
  });

  it("has no page outside a set of frames", () => {
    const view = render(
      <HostedButton choice="a" label="Choose A" onVote={onVote}>
        {(own) => (
          <button type="button" data-testid="own" onClick={own.onPress}>
            Choose A
          </button>
        )}
      </HostedButton>,
    );
    expect(isInert(view.getByTestId("own"))).toBe(false);
    fireEvent.click(view.getByTestId("own"));
    expect(onVote).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});
