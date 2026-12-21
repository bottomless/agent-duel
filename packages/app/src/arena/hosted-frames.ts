import { z } from "zod";
import { ArenaVoteTokenSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { getDesktopHost } from "@/desktop/host";

export type HostedButtonChoice = "a" | "b" | "tie" | "up" | "down";

/** The control plane's page for a set of buttons, as far as the app knows. */
export type HostedButtonPage =
  /** No control plane: the app's own buttons take the click. */
  | { status: "none" }
  /** Asked, not answered yet. */
  | { status: "pending" }
  | { status: "ready"; url: string }
  /** There is a control plane and it gave no page. */
  | { status: "unavailable"; detail: string };

/**
 * How one button stands with its page. While `waiting`, the button underneath is held: a click on
 * it would be a vote the page never saw. `unavailable` is the app giving up on the page for now:
 * the button underneath takes the click and the vote says why.
 */
export type HostedButtonStatus = "none" | "waiting" | "ready" | "unavailable";

/** The button a page stands over: where what the page reports goes. */
export interface HostedButtonHolder {
  vote(token: string): void;
  focus(focused: boolean): void;
  hover(hovered: boolean): void;
  /** The page is about to take the click from the button underneath. */
  taking(): void;
}

interface HostedButtonDescription {
  label: string;
  hint: string | undefined;
  disabled: boolean;
}

const channel = "agent-duel-hosted-button";
const opaque = z.string().max(16_384);

// The control plane's page takes the click on top of the app's own button. The app relays the
// page's requests to the desktop host and hands its token to the vote; it reads neither.
const HostedButtonMessageSchema = z.discriminatedUnion("type", [
  z.object({
    channel: z.literal(channel),
    type: z.literal("ready"),
    id: z.string().max(64).optional(),
  }),
  z.object({ channel: z.literal(channel), type: z.literal("focus"), focused: z.boolean() }),
  z.object({ channel: z.literal(channel), type: z.literal("hover"), hovered: z.boolean() }),
  z.object({
    channel: z.literal(channel),
    type: z.literal("call"),
    requestId: z.string().min(1).max(64),
    request: opaque,
  }),
  z.object({
    channel: z.literal(channel),
    type: z.literal("submit"),
    token: ArenaVoteTokenSchema,
    id: z.string().max(64).optional(),
  }),
]);

/** A page that has shown nothing by then is loaded again. A cold control plane takes about 5s. */
export const HOSTED_PAGE_LOAD_MS = 12_000;
/** How long a loaded page has to say it is ready, and a ready one to say it still is. */
export const HOSTED_PAGE_ANSWER_MS = 4_000;
export const HOSTED_PAGE_RETRY_MS = 1_000;
/** Between further tries once the button underneath has the click. */
export const HOSTED_PAGE_RETRY_LATER_MS = 30_000;
/** How often a ready page is asked whether it still is. */
export const HOSTED_PAGE_CHECK_MS = 15_000;
/** Loads that fail in a row before the button underneath takes the click. */
const TRIES = 2;

type Failure = "no_load" | "no_answer";

interface Held {
  holder: HostedButtonHolder;
  description: HostedButtonDescription;
  /**
   * Names the button the voter sees: a new holder or label is another button. The page is told it
   * with the label and repeats it with a click, so a click made on a button that has since gone or
   * changed is told from one made on this one.
   */
  id: string;
}

interface Frame {
  readonly choice: HostedButtonChoice;
  /** Holds the frame, and moves with it between its button and where pages wait. */
  readonly container: HTMLElement;
  /** When its first load began. */
  readonly since: number;
  /** Loads tried. Each is a new frame: the old one may still hold a page that failed. */
  attempt: number;
  shown: Exclude<HostedButtonStatus, "none">;
  /** This page has said it is ready. */
  answered: boolean;
  /** The frame fired `load`: a page that then stays silent is not the control plane's. */
  loaded: boolean;
  /** This page answers when asked, so its silence means it is gone. */
  speaks: boolean;
  failures: number;
  failure: Failure | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  element: HTMLIFrameElement | null;
  window: Window | null;
  /** The button that showed when the page last asked the desktop host about a click. */
  click: string | null;
}

async function callHost(request: string): Promise<string | null> {
  const extension = getDesktopHost()?.extension;
  if (!extension) return null;
  try {
    return await extension.call(request);
  } catch {
    return null;
  }
}

/**
 * Moves a page without loading it again where the browser can (`moveBefore`, as Electron's can).
 * Returns whether a page that was already loading or loaded survived the move.
 */
function movePage(parent: HTMLElement, container: HTMLElement): boolean {
  if (container.parentNode === parent) return true;
  const wasConnected = container.isConnected;
  const mover: { moveBefore?: (node: Node, child: Node | null) => void } = parent;
  if (wasConnected && parent.isConnected && typeof mover.moveBefore === "function") {
    try {
      mover.moveBefore.call(parent, container, null);
      return true;
    } catch {
      // Falls through to a plain move.
    }
  }
  parent.appendChild(container);
  return !wasConnected;
}

/**
 * What a vote carries in the token's place when the button underneath took the click: why the page
 * did not. The control plane reads it; the app, daemon and engine pass it along like a token.
 */
function unavailableToken(report: {
  reason: "no_url" | "no_page" | "uncovered";
  detail?: string;
  attempts?: number;
  waitedMs?: number;
}): string {
  const text = JSON.stringify(report).replace(/[^\x20-\x7e]/g, "?");
  return `none.${btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * The control plane's pages for one battle turn's or rating's buttons, one per choice.
 *
 * A page is loaded as soon as its URL is known, before its button shows, and kept while the button
 * changes or comes and goes: a click that reaches the button underneath is a vote the page never
 * saw, so the button waits for the page, and the page should already be there. A page that does not
 * load is tried again; only after that does the button underneath take the click.
 *
 * The frames are this object's own, not React's, and so is what they report. A chat in the
 * background is suspended: React detaches its refs and holds its updates while its pages keep
 * loading and reporting, and a report that went to a ref or to state was lost. The buttons read
 * this object when they render again.
 */
export class HostedFrames {
  private scope: string | undefined;
  private page: HostedButtonPage = { status: "pending" };
  private url: string | null = null;
  private since = Date.now();
  private readonly frames = new Map<HostedButtonChoice, Frame>();
  private readonly held = new Map<HostedButtonChoice, Held>();
  private readonly slots = new Map<HostedButtonChoice, HTMLElement>();
  private readonly listeners = new Set<() => void>();
  private park: HTMLElement | null = null;
  private checking: ReturnType<typeof setInterval> | null = null;
  private awake = false;
  private sequence = 0;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  status(choice: HostedButtonChoice): HostedButtonStatus {
    if (this.url === null) return this.page.status === "pending" ? "waiting" : this.page.status;
    return this.frames.get(choice)?.shown ?? "waiting";
  }

  /**
   * What is known of the page for `scope`, the battle turn or rating. Within one scope a URL, once
   * known, stays: a later answer without one does not take working pages away.
   */
  setPage(
    scope: string | undefined,
    page: HostedButtonPage,
    choices: readonly HostedButtonChoice[],
  ) {
    if (scope !== this.scope) {
      this.clear();
      this.scope = scope;
      this.since = Date.now();
    }
    this.page = page;
    if (page.status === "ready" && page.url !== this.url) {
      this.clear();
      this.url = page.url;
      for (const choice of choices) this.create(choice);
      this.checking ??= setInterval(() => this.check(), HOSTED_PAGE_CHECK_MS);
    }
    this.changed();
  }

  receive(event: MessageEvent) {
    const frame = [...this.frames.values()].find(
      (candidate) => candidate.window !== null && candidate.window === event.source,
    );
    if (!frame) return;
    const parsed = HostedButtonMessageSchema.safeParse(event.data);
    if (!parsed.success) return;
    const message = parsed.data;
    const held = this.held.get(frame.choice);
    if (message.type === "ready") {
      this.ready(frame, message.id);
    } else if (message.type === "focus") {
      held?.holder.focus(message.focused);
    } else if (message.type === "hover") {
      held?.holder.hover(message.hovered);
    } else if (message.type === "call") {
      frame.click = held?.id ?? "";
      void callHost(message.request).then((reply) =>
        this.post(frame, { type: "reply", requestId: message.requestId, reply }),
      );
    } else {
      // A page that names no button is told by the question it asked while the click was made.
      const clicked = message.id ?? frame.click;
      frame.click = null;
      if (!held || held.description.disabled) return;
      // The click was on a button that has since gone or changed: a reply or a retry replaced the
      // results, or the choice became another one. The voter chooses again.
      if (clicked === null || clicked === held.id) held.holder.vote(message.token);
    }
  }

  /** A button shows for this choice. Returns its release. */
  hold(choice: HostedButtonChoice, holder: HostedButtonHolder, label: string) {
    const held: Held = {
      holder,
      description: { label, hint: undefined, disabled: false },
      id: this.next(),
    };
    this.held.set(choice, held);
    this.describeFrame(choice);
    return () => {
      if (this.held.get(choice) !== held) return;
      this.held.delete(choice);
      this.changed();
    };
  }

  describe(choice: HostedButtonChoice, description: HostedButtonDescription) {
    const held = this.held.get(choice);
    if (!held) return;
    if (held.description.label !== description.label) held.id = this.next();
    held.description = description;
    this.describeFrame(choice);
  }

  /** Puts the choice's page over its button. Returns the way back to where pages wait. */
  place(choice: HostedButtonChoice, slot: HTMLElement) {
    this.slots.set(choice, slot);
    const frame = this.frames.get(choice);
    if (frame) this.move(frame, slot);
    return () => {
      if (this.slots.get(choice) !== slot) return;
      this.slots.delete(choice);
      const parked = this.frames.get(choice);
      if (parked) this.move(parked, this.waiting());
    };
  }

  /**
   * What a press on the button underneath sends with the vote. Nothing where there is no control
   * plane. Nothing either under a page that is ready or still expected: the page was there to take
   * the click, and the press went around it.
   */
  pressToken(choice: HostedButtonChoice): string | undefined {
    if (this.status(choice) !== "unavailable") return undefined;
    const frame = this.frames.get(choice);
    if (!frame) {
      const detail = this.page.status === "unavailable" ? this.page.detail : undefined;
      return unavailableToken({ reason: "no_url", detail, waitedMs: Date.now() - this.since });
    }
    return unavailableToken({
      reason: "no_page",
      detail: frame.failure,
      attempts: frame.attempt,
      waitedMs: Date.now() - frame.since,
    });
  }

  /** A click reached the button's place while a ready page should have covered it. */
  uncoveredToken(choice: HostedButtonChoice): string {
    const frame = this.frames.get(choice);
    return unavailableToken({
      reason: "uncovered",
      attempts: frame?.attempt,
      waitedMs: frame ? Date.now() - frame.since : undefined,
    });
  }

  focus(choice: HostedButtonChoice) {
    this.frames.get(choice)?.element?.focus();
  }

  owns(choice: HostedButtonChoice, target: EventTarget | null): boolean {
    const element = this.frames.get(choice)?.element;
    return element !== null && element !== undefined && element === target;
  }

  unhover(choice: HostedButtonChoice) {
    const frame = this.frames.get(choice);
    if (frame) this.post(frame, { type: "unhovered" });
  }

  /** The chat is on screen again: what its pages reported meanwhile may not have arrived. */
  wake() {
    this.awake = true;
    this.check();
  }

  sleep() {
    this.awake = false;
  }

  /**
   * Asks every ready page whether it still is. A page reports ready once on its own; its frame can
   * die after that, and the button underneath would stay held under a page that takes no click.
   */
  check() {
    if (!this.awake || document.visibilityState !== "visible") return;
    for (const frame of this.frames.values()) {
      if (frame.shown !== "ready" || !frame.speaks) continue;
      this.ask(frame);
      this.arm(frame, HOSTED_PAGE_ANSWER_MS, () => {
        frame.shown = "waiting";
        frame.failures = 0;
        this.begin(frame);
      });
    }
  }

  dispose() {
    this.clear();
    this.park?.remove();
    this.park = null;
  }

  private clear() {
    if (this.checking) clearInterval(this.checking);
    this.checking = null;
    for (const frame of this.frames.values()) {
      if (frame.timer) clearTimeout(frame.timer);
      frame.timer = null;
      frame.container.remove();
    }
    this.frames.clear();
    this.url = null;
  }

  /** Where pages wait while no button shows for them: in the document, so they load, and unseen. */
  private waiting(): HTMLElement {
    if (this.park) return this.park;
    const park = document.createElement("div");
    park.style.display = "none";
    document.body.appendChild(park);
    this.park = park;
    return park;
  }

  private create(choice: HostedButtonChoice) {
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;inset:0";
    const frame: Frame = {
      choice,
      container,
      since: Date.now(),
      attempt: 0,
      shown: "waiting",
      answered: false,
      loaded: false,
      speaks: false,
      failures: 0,
      failure: undefined,
      timer: null,
      element: null,
      window: null,
      click: null,
    };
    this.frames.set(choice, frame);
    (this.slots.get(choice) ?? this.waiting()).appendChild(container);
    this.begin(frame);
  }

  /** A new load, in a new frame. */
  private begin(frame: Frame) {
    if (this.url === null) return;
    const page = new URL(this.url);
    const description = this.held.get(frame.choice)?.description;
    page.searchParams.set("choice", frame.choice);
    if (description) page.searchParams.set("label", description.label);
    if (description?.hint) page.searchParams.set("hint", description.hint);
    const element = document.createElement("iframe");
    element.setAttribute("sandbox", "allow-scripts");
    // Invisible but hit-testable: the button underneath stays what the voter sees. Not opacity 0:
    // Chromium then drops clicks on the cross-origin frame inside an ancestor that clips to rounded
    // corners (`overflow: hidden` with a border radius, as the rating card's). The page is
    // transparent.
    element.style.cssText = "display:block;width:100%;height:100%;border:0;opacity:0.01";
    element.src = page.toString();
    // For the control plane's page, or for an error page in its place.
    element.addEventListener("load", () => {
      if (frame.element !== element) return;
      frame.window = element.contentWindow ?? frame.window;
      frame.loaded = true;
      this.ask(frame);
      if (!frame.answered) this.arm(frame, HOSTED_PAGE_ANSWER_MS, () => this.failed(frame));
    });
    frame.attempt += 1;
    frame.element = element;
    frame.container.replaceChildren(element);
    // The sandbox gives the frame an opaque origin, so the page is known by its window: only this
    // frame's own document can post from it.
    frame.window = element.contentWindow;
    this.reset(frame);
    this.changed();
  }

  /** The page in this frame starts over: a new load, or the browser's own after a plain move. */
  private reset(frame: Frame) {
    frame.answered = false;
    frame.loaded = false;
    frame.speaks = false;
    frame.click = null;
    this.arm(frame, HOSTED_PAGE_LOAD_MS, () => this.failed(frame));
  }

  private move(frame: Frame, parent: HTMLElement) {
    if (movePage(parent, frame.container)) return;
    // A plain move took the frame out of the document and put it back: a new window, a new load.
    frame.window = frame.element?.contentWindow ?? null;
    if (frame.shown === "ready") frame.shown = "waiting";
    this.reset(frame);
    this.changed();
  }

  private failed(frame: Frame) {
    frame.failures += 1;
    frame.failure = frame.loaded ? "no_answer" : "no_load";
    if (frame.failures >= TRIES) frame.shown = "unavailable";
    const wait = frame.failures < TRIES ? HOSTED_PAGE_RETRY_MS : HOSTED_PAGE_RETRY_LATER_MS;
    this.arm(frame, wait, () => this.begin(frame));
    this.changed();
  }

  private ready(frame: Frame, id: string | undefined) {
    // Only a page that answers questions repeats their id.
    if (id !== undefined) frame.speaks = true;
    frame.answered = true;
    frame.failures = 0;
    frame.failure = undefined;
    if (frame.timer) clearTimeout(frame.timer);
    frame.timer = null;
    if (frame.shown === "ready") return;
    this.held.get(frame.choice)?.holder.taking();
    frame.shown = "ready";
    this.tellLabel(frame);
    this.changed();
  }

  private next() {
    this.sequence += 1;
    return String(this.sequence);
  }

  private ask(frame: Frame) {
    this.post(frame, { type: "hello", id: this.next() });
  }

  private arm(frame: Frame, delayMs: number, run: () => void) {
    if (frame.timer) clearTimeout(frame.timer);
    frame.timer = setTimeout(() => {
      frame.timer = null;
      run();
    }, delayMs);
  }

  private post(frame: Frame, message: Record<string, unknown>) {
    frame.window?.postMessage({ channel, ...message }, "*");
  }

  // The page is loaded before its button shows and kept while the button changes, so what the
  // button says reaches it in a message, not only in its URL.
  private tellLabel(frame: Frame) {
    const held = this.held.get(frame.choice);
    if (!held || !frame.answered) return;
    const { label, hint } = held.description;
    this.post(frame, { type: "label", label, hint, id: held.id });
  }

  private describeFrame(choice: HostedButtonChoice) {
    const frame = this.frames.get(choice);
    if (frame) this.tellLabel(frame);
    this.changed();
  }

  private changed() {
    for (const frame of this.frames.values()) {
      const description = this.held.get(frame.choice)?.description;
      const takes = frame.shown === "ready" && description !== undefined && !description.disabled;
      if (!frame.element) continue;
      frame.element.title = description?.label ?? "";
      frame.element.tabIndex = takes ? 0 : -1;
    }
    for (const listener of this.listeners) listener();
  }
}
