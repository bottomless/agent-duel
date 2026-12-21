import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { useSessionStore } from "@/stores/session-store";
import {
  HostedFrames,
  type HostedButtonChoice,
  type HostedButtonPage,
  type HostedButtonStatus,
} from "./hosted-frames";

export type { HostedButtonChoice, HostedButtonPage, HostedFrames } from "./hosted-frames";

const NO_PAGE: HostedButtonPage = { status: "none" };
const PENDING_PAGE: HostedButtonPage = { status: "pending" };

/** How often the daemon is asked again for a page it could not get. */
const PAGE_RETRY_MS = 20_000;

/** A button held for its page looks no different for this long: most pages are there sooner. */
export const HOSTED_BUTTON_LOADING_AFTER_MS = 150;

/**
 * The control plane's page for a battle turn's or rating's buttons, for `useHostedButtonFrames`.
 * Ask as soon as the turn or rating exists, not when its buttons show: the page then loads while
 * the agents work.
 */
export function useHostedButtonPage(
  serverId: string,
  kind: "battle" | "single",
  scopeId: string | undefined,
): HostedButtonPage {
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const query = useFetchQuery({
    queryKey: ["arena", "hosted-button", serverId, kind, scopeId],
    queryFn: async () => {
      if (!client || !scopeId) return NO_PAGE;
      return client.arenaHostedButtonPage(kind, scopeId);
    },
    enabled: isWeb && client !== null && scopeId !== undefined,
    dataShape: "value",
    // The URL stays the same until the vote, so a refetch leaves the page in place.
    staleTimeMs: 60 * 60_000,
    retry: 1,
    // No page is not an answer to keep: the control plane may have been out of reach for a moment.
    refetchInterval: (current) =>
      current.state.status === "error" || current.state.data?.status === "unavailable"
        ? PAGE_RETRY_MS
        : false,
  });
  if (!isWeb || scopeId === undefined) return NO_PAGE;
  if (query.data) return query.data;
  return query.isError ? { status: "unavailable", detail: "daemon" } : PENDING_PAGE;
}

const HostedFramesContext = createContext<HostedFrames | null>(null);

const noSubscription = () => () => {};

/**
 * Loads the control plane's pages for one battle turn's or rating's buttons, one per choice, as soon
 * as the page's URL is known. Call it from a component that is there for as long as the vote can
 * come, not from one that mounts with the buttons, and hand the result to `HostedButtonFrames`: a
 * page loaded while the agents work is ready when its button shows.
 */
export function useHostedButtonFrames(
  /** The battle turn or rating the pages are for; another one starts over. */
  scopeId: string | undefined,
  page: HostedButtonPage,
  /** Every choice a button can show for. Keep the array's identity stable. */
  choices: readonly HostedButtonChoice[],
): HostedFrames {
  const [frames] = useState(() => new HostedFrames());
  const url = page.status === "ready" ? page.url : null;
  const detail = page.status === "unavailable" ? page.detail : null;
  useEffect(() => {
    if (url !== null) frames.setPage(scopeId, { status: "ready", url }, choices);
    else if (detail !== null) frames.setPage(scopeId, { status: "unavailable", detail }, choices);
    else frames.setPage(scopeId, { status: page.status === "none" ? "none" : "pending" }, choices);
  }, [frames, scopeId, page.status, url, detail, choices]);
  useEffect(() => {
    const receive = (event: MessageEvent) => frames.receive(event);
    const check = () => frames.check();
    window.addEventListener("message", receive);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("message", receive);
      document.removeEventListener("visibilitychange", check);
      frames.dispose();
    };
  }, [frames]);
  // A chat in the background is suspended. Its layout effects run again when it returns, which is
  // when to ask its pages whether they are still there.
  useLayoutEffect(() => {
    frames.wake();
    return () => frames.sleep();
  }, [frames]);
  return frames;
}

/**
 * Gives the `HostedButton`s inside it their pages. The pages outlast the buttons: one stays while
 * its button changes its label, or leaves and returns. A `HostedButton` outside one has no page.
 */
export function HostedButtonFrames({
  frames,
  children,
}: {
  frames: HostedFrames;
  children: ReactNode;
}) {
  return <HostedFramesContext.Provider value={frames}>{children}</HostedFramesContext.Provider>;
}

const HostedButtonHoverContext = createContext(false);

/** Whether the pointer is over the enclosing hosted button; false outside one. */
export function useHostedButtonHovered(): boolean {
  return useContext(HostedButtonHoverContext);
}

/** True once `value` has stayed true for `delayMs`. */
function useLasting(value: boolean, delayMs: number): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!value) return;
    const timer = setTimeout(() => setLasting(true), delayMs);
    return () => {
      clearTimeout(timer);
      setLasting(false);
    };
  }, [value, delayMs]);
  return value && lasting;
}

/** What `HostedButton` hands the button underneath. */
export interface HostedButtonOwn {
  /**
   * The button's press. Use it, not the vote's own callback: it sends with the vote why the page
   * did not take the click, where there should have been one.
   */
  onPress: () => void;
  /** The button is held for a page that is taking long enough to say so. */
  loading: boolean;
}

interface HostedButtonProps {
  choice: HostedButtonChoice;
  label: string;
  /** What a screen reader says after the label, as a Pressable's `accessibilityHint`. */
  hint?: string;
  disabled?: boolean;
  /** The vote: with the page's token, or from the button underneath with what `onPress` sends. */
  onVote: (token?: string) => void;
  // The page takes the pointer and the focus from the button underneath, so the button's own
  // hover and focus handlers never fire. These fire instead, wherever the pointer or focus lands,
  // and match a Pressable's names, so a HostedButton can be a TooltipTrigger's `asChild` child.
  ref?: Ref<View>;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  children: (own: HostedButtonOwn) => ReactNode;
}

/**
 * A button the control plane's page takes the click for, from the enclosing `HostedButtonFrames`.
 *
 * Where a page is expected, the button underneath never takes the click in its place while it
 * loads: it is held, and shows that once the wait is long enough to notice. Under a ready page it
 * is inert, so the keyboard and screen readers find one button, not two with the same name. Only
 * when the page could not be loaded, after another try, does the button underneath work again, and
 * its vote then says so. Without a control plane the button is the app's own throughout. Content
 * that reacts to hover reads `useHostedButtonHovered()`.
 */
export function HostedButton({
  choice,
  label,
  hint,
  disabled = false,
  onVote,
  ref,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  children,
}: HostedButtonProps) {
  const frames = useContext(HostedFramesContext);
  const status = useSyncExternalStore<HostedButtonStatus>(
    frames?.subscribe ?? noSubscription,
    () => frames?.status(choice) ?? "none",
    () => "none",
  );
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const ownButtonRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const hosted = isWeb && status !== "none";
  // The page takes the click; the button underneath shows through it.
  const taken = hosted && status === "ready" && !disabled;
  const held = hosted && status === "waiting" && !disabled;
  const loading = useLasting(held, HOSTED_BUTTON_LOADING_AFTER_MS);

  const handleHoverChange = useCallback(
    (next: boolean) => {
      setHovered(next);
      (next ? onHoverIn : onHoverOut)?.();
    },
    [onHoverIn, onHoverOut],
  );
  const handleFocusChange = useCallback(
    (next: boolean) => {
      setFocused(next);
      (next ? onFocus : onBlur)?.();
    },
    [onBlur, onFocus],
  );
  const handlePointerEnter = useCallback(() => handleHoverChange(true), [handleHoverChange]);
  const handlePointerLeave = useCallback(() => handleHoverChange(false), [handleHoverChange]);

  // Effect events, so the page's reports reach the latest handlers without the button letting go
  // of its page: a TooltipTrigger parent passes new handlers on every render.
  const vote = useEffectEvent((token: string) => onVote(token));
  const reportFocus = useEffectEvent(handleFocusChange);
  const reportHover = useEffectEvent(handleHoverChange);
  const reportTaking = useEffectEvent(() => {
    // The button underneath turns inert and would drop its focus; the page takes it over.
    if (ownButtonRef.current?.contains(document.activeElement)) frames?.focus(choice);
  });
  const firstLabel = useRef(label);
  // A passive effect: it outlives a chat's time in the background, so a click made just before the
  // chat was left still finds its button.
  useEffect(() => {
    if (!frames) return;
    const release = frames.hold(
      choice,
      {
        vote: (token) => vote(token),
        focus: (next) => reportFocus(next),
        hover: (next) => reportHover(next),
        taking: () => reportTaking(),
      },
      firstLabel.current,
    );
    return () => {
      release();
      reportFocus(false);
      reportHover(false);
    };
  }, [frames, choice]);
  useEffect(() => {
    frames?.describe(choice, { label, hint, disabled });
  }, [frames, choice, label, hint, disabled]);
  // Before paint, so a page that is ready shows over its button in the button's first frame.
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!frames || !slot) return;
    return frames.place(choice, slot);
  }, [frames, choice, hosted]);

  // The frame gets no pointer leave when the pointer moves back onto this page, and this page
  // gets no pointer moves while the pointer is over the frame. So the first move this page sees
  // ends the hover, and the frame is told, so that it reports the next entry.
  useEffect(() => {
    if (!hovered || !taken || !frames) return;
    function leave(event: PointerEvent) {
      if (frames?.owns(choice, event.target)) return;
      reportHover(false);
      frames?.unhover(choice);
    }
    document.addEventListener("pointermove", leave, true);
    return () => document.removeEventListener("pointermove", leave, true);
  }, [hovered, taken, frames, choice]);

  const handlePress = useCallback(
    () => onVote(frames?.pressToken(choice)),
    [onVote, frames, choice],
  );
  // The page covers the button, and a click on it never reaches this document. One that does found
  // no page there, whatever the page reported.
  const handleUncovered = useCallback(() => {
    if (frames) onVote(frames.uncoveredToken(choice));
  }, [onVote, frames, choice]);

  const content = (
    <HostedButtonHoverContext.Provider value={hovered}>
      {children({ onPress: handlePress, loading })}
    </HostedButtonHoverContext.Provider>
  );
  return (
    <View
      ref={ref}
      style={[styles.host, taken && focused ? styles.focused : null]}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      {isWeb ? (
        <div ref={ownButtonRef} style={ownButtonStyle} inert={taken || held}>
          {content}
        </div>
      ) : (
        content
      )}
      {hosted ? (
        <div
          ref={slotRef}
          style={taken ? takingSlotStyle : idleSlotStyle}
          onClick={taken ? handleUncovered : undefined}
        />
      ) : null}
    </View>
  );
}

// Where a button's page sits: over the whole button, taking the pointer only once it is ready.
const takingSlotStyle: CSSProperties = { position: "absolute", inset: 0 };
const idleSlotStyle: CSSProperties = { ...takingSlotStyle, pointerEvents: "none" };
// Only carries `inert`; the button keeps the layout it has without it.
const ownButtonStyle: CSSProperties = { display: "contents" };

const styles = StyleSheet.create((theme) => ({
  host: {
    position: "relative",
  },
  focused: {
    borderRadius: theme.borderRadius.full,
    outlineWidth: 2,
    outlineStyle: "solid",
    outlineOffset: 2,
    outlineColor: theme.colors.foreground,
  },
}));
