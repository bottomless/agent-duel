import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { z } from "zod";
import { ArenaVoteTokenSchema } from "@getpaseo/protocol/arena/rpc-schemas";
import { isWeb } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { getDesktopHost } from "@/desktop/host";
import { useSessionStore } from "@/stores/session-store";

export type HostedButtonChoice = "a" | "b" | "tie" | "up" | "down";

const channel = "agent-duel-hosted-button";
const opaque = z.string().max(16_384);

// The control plane's page takes the click on top of the app's own button. The app relays the
// page's requests to the desktop host and hands its token to the vote; it reads neither.
const HostedButtonMessageSchema = z.discriminatedUnion("type", [
  z.object({ channel: z.literal(channel), type: z.literal("ready") }),
  z.object({ channel: z.literal(channel), type: z.literal("focus"), focused: z.boolean() }),
  z.object({ channel: z.literal(channel), type: z.literal("hover"), hovered: z.boolean() }),
  z.object({
    channel: z.literal(channel),
    type: z.literal("call"),
    requestId: z.string().min(1).max(64),
    request: opaque,
  }),
  z.object({ channel: z.literal(channel), type: z.literal("submit"), token: ArenaVoteTokenSchema }),
]);

async function callHost(request: string): Promise<string | null> {
  const extension = getDesktopHost()?.extension;
  if (!extension) return null;
  try {
    return await extension.call(request);
  } catch {
    return null;
  }
}

/** The hosted page for a battle turn's or rating's buttons, or null when the daemon has none. */
export function useHostedButtonUrl(
  serverId: string,
  kind: "battle" | "single",
  scopeId: string | undefined,
): string | null {
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const query = useFetchQuery({
    queryKey: ["arena", "hosted-button", serverId, kind, scopeId],
    queryFn: async () => {
      if (!client || !scopeId) return null;
      return client.arenaHostedButtonUrl(kind, scopeId);
    },
    enabled: isWeb && client !== null && scopeId !== undefined,
    dataShape: "value",
    // The URL stays the same until the vote, so a refetch leaves the page in place.
    staleTimeMs: 60 * 60_000,
    retry: false,
  });
  return query.data ?? null;
}

const HostedButtonHoverContext = createContext(false);

/** Whether the pointer is over the enclosing hosted button; false outside one. */
export function useHostedButtonHovered(): boolean {
  return useContext(HostedButtonHoverContext);
}

interface HostedButtonProps {
  url: string | null;
  choice: HostedButtonChoice;
  label: string;
  /** What a screen reader says after the label, as a Pressable's `accessibilityHint`. */
  hint?: string;
  disabled?: boolean;
  onVote: (token: string) => void;
  // The page takes the pointer and the focus from the button underneath, so the button's own
  // hover and focus handlers never fire. These fire instead, wherever the pointer or focus lands,
  // and match a Pressable's names, so a HostedButton can be a TooltipTrigger's `asChild` child.
  ref?: Ref<View>;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  children: ReactNode;
}

/**
 * Lays the control plane's page over a button. Until the page reports ready, and wherever there is
 * none, the button underneath takes the click. Once the page takes it, the button underneath is
 * inert, so the keyboard and screen readers find one button, not two with the same name. Content
 * that reacts to hover reads `useHostedButtonHovered()`.
 */
export function HostedButton({
  url,
  choice,
  label,
  hint,
  disabled,
  onVote,
  ref,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  children,
}: HostedButtonProps) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [ready, setReady] = useState(false);
  const ownButtonRef = useRef<HTMLDivElement>(null);
  const overlayUrl = isWeb ? url : null;
  const content = (
    <HostedButtonHoverContext.Provider value={hovered}>
      {children}
    </HostedButtonHoverContext.Provider>
  );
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
  return (
    <View
      ref={ref}
      style={[styles.host, overlayUrl && focused && !disabled ? styles.focused : null]}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      {isWeb ? (
        <div ref={ownButtonRef} style={ownButtonStyle} inert={ready && !disabled}>
          {content}
        </div>
      ) : (
        content
      )}
      {overlayUrl ? (
        <HostedButtonOverlay
          // A new page starts over: the button underneath works until that page is ready.
          key={`${overlayUrl} ${choice} ${label}`}
          url={overlayUrl}
          choice={choice}
          label={label}
          hint={hint}
          disabled={disabled === true}
          ready={ready}
          onReadyChange={setReady}
          ownButtonRef={ownButtonRef}
          onVote={onVote}
          onFocusChange={handleFocusChange}
          onHoverChange={handleHoverChange}
        />
      ) : null}
    </View>
  );
}

interface HostedButtonOverlayProps {
  url: string;
  choice: HostedButtonChoice;
  label: string;
  hint?: string;
  disabled: boolean;
  ready: boolean;
  onReadyChange: (ready: boolean) => void;
  ownButtonRef: RefObject<HTMLDivElement | null>;
  onVote: (token: string) => void;
  onFocusChange: (focused: boolean) => void;
  onHoverChange: (hovered: boolean) => void;
}

// Stays mounted while its button is disabled: a remount reloads the page, which costs the control
// plane a new one and leaves the button underneath taking the click until it is ready.
function HostedButtonOverlay({
  url,
  choice,
  label,
  hint,
  disabled,
  ready,
  onReadyChange,
  ownButtonRef,
  onVote,
  onFocusChange,
  onHoverChange,
}: HostedButtonOverlayProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const src = useMemo(() => {
    const page = new URL(url);
    page.searchParams.set("choice", choice);
    page.searchParams.set("label", label);
    if (hint) page.searchParams.set("hint", hint);
    return page.toString();
  }, [choice, url, label, hint]);

  const [hovered, setHovered] = useState(false);
  const reportHover = useEffectEvent((next: boolean) => {
    setHovered(next);
    onHoverChange(next);
  });

  // The sandbox gives the frame an opaque origin, so the frame is known by its window: only this
  // iframe's own document can post from it. An effect event, so the listener outlives re-renders:
  // a TooltipTrigger parent passes new handlers on every render.
  const receive = useEffectEvent(async (event: MessageEvent) => {
    const frame = iframeRef.current?.contentWindow;
    if (!frame || event.source !== frame) return;
    const parsed = HostedButtonMessageSchema.safeParse(event.data);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === "ready") {
      // The button underneath turns inert and would drop its focus; the page takes it over.
      if (ownButtonRef.current?.contains(document.activeElement)) iframeRef.current?.focus();
      onReadyChange(true);
    } else if (message.type === "focus") {
      onFocusChange(message.focused);
    } else if (message.type === "hover") {
      reportHover(message.hovered);
    } else if (message.type === "call") {
      const reply = await callHost(message.request);
      frame.postMessage({ channel, type: "reply", requestId: message.requestId, reply }, "*");
    } else if (!disabled) {
      onVote(message.token);
    }
  });
  const reportGone = useEffectEvent(() => {
    onReadyChange(false);
    onFocusChange(false);
    onHoverChange(false);
  });
  useEffect(() => {
    const listener = (event: MessageEvent) => void receive(event);
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      reportGone();
    };
  }, []);

  // The frame gets no pointer leave when the pointer moves back onto this page, and this page
  // gets no pointer moves while the pointer is over the frame. So the first move this page sees
  // ends the hover, and the frame is told, so that it reports the next entry.
  useEffect(() => {
    if (!hovered) return;
    function leave(event: PointerEvent) {
      if (event.target === iframeRef.current) return;
      reportHover(false);
      iframeRef.current?.contentWindow?.postMessage({ channel, type: "unhovered" }, "*");
    }
    document.addEventListener("pointermove", leave, true);
    return () => document.removeEventListener("pointermove", leave, true);
  }, [hovered]);

  return (
    <iframe
      ref={iframeRef}
      title={label}
      src={src}
      sandbox="allow-scripts"
      tabIndex={disabled ? -1 : 0}
      style={ready && !disabled ? readyFrameStyle : inertFrameStyle}
    />
  );
}

// Invisible but hit-testable: the button underneath stays what the voter sees. Not opacity 0:
// Chromium then drops clicks on the cross-origin frame inside an ancestor that clips to rounded
// corners (`overflow: hidden` with a border radius, as the rating card's). The page is transparent.
const readyFrameStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  border: 0,
  opacity: 0.01,
};
const inertFrameStyle: CSSProperties = { ...readyFrameStyle, pointerEvents: "none" };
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
