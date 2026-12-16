import type { ArenaSubscription } from "./stream-subscription";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useTranslation } from "react-i18next";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Check, ChevronDown } from "lucide-react-native";
import { useReducedMotion } from "react-native-reanimated";
import { isWeb } from "@/constants/platform";
import type {
  ArenaHistoryItem,
  ArenaSide,
  ArenaSnapshot,
} from "@getpaseo/protocol/arena/rpc-schemas";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { MenuTriggerState } from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { ComposerSendError, type ComposerSendErrorStore } from "@/composer/send-error";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { usePaneFocus } from "@/panels/pane-context";
import type { BattleLimit } from "./limit-refusal";
import type { ArenaReplyTarget } from "@getpaseo/protocol/arena/rpc-schemas";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ArenaTransitionStatus } from "./transition-status";
import { arenaSetupStatus } from "./transition-progress";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { tint } from "@/styles/tint";
import { createControlGeometry } from "@/components/ui/control-geometry";
import type { Theme } from "@/styles/theme";
import { ArenaContentColumn } from "./content-column";
import { ArenaModelVendorIcon } from "./model-vendor-icon";
import { arenaModelDisplayName } from "./side-label";
import {
  arenaDecisionPhase,
  decisionBarShowsPhase,
  type ArenaDecisionPhase,
} from "./decision-state";
import { useArenaBattleActions, type ArenaBattleActions } from "./use-battle-actions";
import { useHostedButtonHovered, HostedButton } from "./hosted-button";

function sideChoiceLabelKey(kind: "vote" | "accept"): string {
  return kind === "accept" ? "arena.acceptSide" : "arena.choose";
}

/**
 * The decision for one side: the vote, the early pick, or the choice after a stop. A side chosen
 * after a stop reads as it does at the vote, Choose or Accept: the person choosing should not
 * have to tell how the battle ended.
 *
 * Two choices of equal weight, so neither can be the accent. The tint is the side's colour,
 * the blue and amber the diff's column headings use, so the button reads as picking that
 * column. Both sides share a width so the pair reads as one decision. The early pick, offered
 * while the other side still works, shows the tint only on hover (`ArenaRunningPillButton`).
 */
export function ArenaSideChoiceButton({
  side,
  kind,
  label,
  accessibilityLabel,
  split,
  loading,
  disabled,
  onPress,
  testID,
}: {
  side: ArenaSide;
  kind: "early" | "vote" | "accept";
  label?: string;
  accessibilityLabel?: string;
  split?: boolean;
  loading?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}) {
  const { t } = useTranslation();

  const sideLabel = side.toUpperCase();
  if (kind === "early") {
    return (
      <ArenaRunningPillButton
        hoverSide={side}
        label={label ?? t("arena.chooseEarly", { side: sideLabel })}
        loading={loading}
        disabled={disabled}
        onPress={onPress}
        testID={testID}
      />
    );
  }
  const buttonLabel = t(sideChoiceLabelKey(kind), { side: sideLabel });
  return (
    <Button
      variant="secondary"
      size="sm"
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.sideChoice,
        side === "a" ? styles.sideA : styles.sideB,
        split && styles.splitChoice,
      ]}
      textStyle={[styles.choiceText, styles.sideSolidText]}
      loading={loading}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
    >
      {label ?? buttonLabel}
    </Button>
  );
}

const ThemedCheck = withUnistyles(Check);
const checkColorMapping = {
  a: (theme: Theme) => ({ color: onSideSolid(theme) }),
  b: (theme: Theme) => ({ color: onSideSolid(theme) }),
  middle: (theme: Theme) => ({ color: theme.colors.foreground }),
};

const VoteChevron = withUnistyles(ChevronDown);

/** Selecting a destination configures this side's vote. The main button takes the actual vote,
 * including its hosted token, only after the voter presses it. */
export function ArenaVoteWithPushOption({
  side,
  destination,
  actions,
  hostedUrl,
  loading,
}: {
  side: ArenaSide;
  destination: NonNullable<ArenaSnapshot["runs"][number]["pushChoice"]>;
  actions: ArenaBattleActions;
  hostedUrl: string | null;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const [push, setPush] = useState(true);
  const local = useCallback(() => setPush(false), []);
  const publish = useCallback(() => setPush(true), []);
  const vote = useCallback(
    (token?: string) => {
      if (push) void actions.choose(side, token, destination.id);
      else void actions.choose(side, token);
    },
    [actions, destination.id, push, side],
  );
  const press = useCallback(() => vote(), [vote]);
  const sideLabel = side.toUpperCase();
  const choose = t("arena.choose", { side: sideLabel });
  const chooseAndPush = t("arena.chooseAndPushShort", { side: sideLabel });
  const fullLabel = t("arena.chooseAndPush", { side: sideLabel, branch: destination.branch });
  const sideStyle = side === "a" ? styles.sideA : styles.sideB;
  const triggerStyle = useCallback(
    ({ hovered, pressed, open }: MenuTriggerState) => [
      sideStyle,
      styles.voteChevron,
      (hovered || pressed || open) && styles.voteChevronActive,
      actions.pending && styles.voteChevronDisabled,
    ],
    [actions.pending, sideStyle],
  );
  return (
    <View style={styles.splitVote}>
      <View style={styles.splitPrimary}>
        <Tooltip delayDuration={250} enabledOnDesktop={push} enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <HostedButton
              url={hostedUrl}
              choice={side}
              label={push ? fullLabel : choose}
              disabled={actions.pending}
              onVote={vote}
            >
              <ArenaSideChoiceButton
                side={side}
                kind="vote"
                split
                label={push ? chooseAndPush : choose}
                accessibilityLabel={push ? fullLabel : choose}
                disabled={actions.pending}
                loading={loading}
                onPress={press}
                testID={push ? `arena-choose-push-${side}` : `arena-choose-${side}`}
              />
            </HostedButton>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            align="center"
            offset={8}
            testID={`arena-push-tooltip-${side}`}
          >
            <Text style={styles.tooltipText}>{fullLabel}</Text>
          </TooltipContent>
        </Tooltip>
      </View>
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityRole="button"
          accessibilityLabel={t("arena.voteOptions", { side: sideLabel })}
          disabled={actions.pending}
          style={triggerStyle}
          testID={`arena-vote-options-${side}`}
        >
          <VoteChevron size={14} uniProps={checkColorMapping[side]} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" width={240}>
          <DropdownMenuItem
            selected={push}
            showSelectedCheck
            onSelect={publish}
            description={`origin/${destination.branch}`}
            tooltip={fullLabel}
            testID={`arena-vote-publish-option-${side}`}
          >
            {chooseAndPush}
          </DropdownMenuItem>
          <DropdownMenuItem selected={!push} showSelectedCheck onSelect={local}>
            {choose}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

const SELECTED = { selected: true };
const UNSELECTED = { selected: false };

/**
 * The vote's choices as one control: the two sides' buttons at its ends and the middle choice, Tie
 * or Discard, a quiet label between them. Separate buttons read Tie as a third answer to pick.
 */
export function ArenaChoiceGroup({ testID, children }: { testID: string; children: ReactNode }) {
  return (
    <View style={styles.choiceGroup} testID={testID}>
      {children}
    </View>
  );
}

/**
 * The choice group with its two sides one width, the wider side's, so the middle choice sits at the
 * group's exact centre whatever the sides say. Tie then stays in one place from the vote to the
 * decision just made, when the sides become the revealed models' names. The group stays invisible
 * until the sides are measured, so the middle never shows off centre. On web it measures them
 * before the first paint: `onLayout` arrives a frame or two later, and the pill blinked out between
 * the vote's row and the decision just made.
 */
export function ArenaBalancedChoiceGroup({
  testID,
  children,
}: {
  testID: string;
  /** The start side, the middle choice and the end side, in that order. */
  children: [ReactNode, ReactNode, ReactNode];
}) {
  const [start, middle, end] = children;
  const [startWidth, setStartWidth] = useState<number | null>(null);
  const [endWidth, setEndWidth] = useState<number | null>(null);
  const startRef = useRef<View>(null);
  const endRef = useRef<View>(null);
  useLayoutEffect(() => {
    if (!isWeb) return;
    // On web a View's ref is its DOM element.
    const measure = (ref: typeof startRef) =>
      (ref.current as unknown as HTMLElement | null)?.getBoundingClientRect().width ?? null;
    setStartWidth(measure(startRef));
    setEndWidth(measure(endRef));
  }, []);
  const handleStartLayout = useCallback(
    (event: LayoutChangeEvent) => setStartWidth(event.nativeEvent.layout.width),
    [],
  );
  const handleEndLayout = useCallback(
    (event: LayoutChangeEvent) => setEndWidth(event.nativeEvent.layout.width),
    [],
  );
  const width = startWidth !== null && endWidth !== null ? Math.max(startWidth, endWidth) : null;
  const sideStyle = useMemo(
    () => [styles.balancedSide, inlineUnistylesStyle({ minWidth: width ?? 0 })],
    [width],
  );
  return (
    <View style={[styles.choiceGroup, width === null && styles.measuring]} testID={testID}>
      <View ref={startRef} style={sideStyle} onLayout={handleStartLayout}>
        {start}
      </View>
      {middle}
      <View ref={endRef} style={sideStyle} onLayout={handleEndLayout}>
        {end}
      </View>
    </View>
  );
}

/** What a decided battle's row offered, and which of its three it took. */
export interface ArenaPastChoice {
  kind: "vote" | "stop";
  chosen: ArenaSide | "middle";
}

/** The row a decided battle's choice was made in, and which button it took. */
export function arenaPastChoice(
  item: Pick<ArenaHistoryItem, "resolution">,
): ArenaPastChoice | null {
  const resolution = item.resolution;
  if (resolution?.kind === "vote") {
    return { kind: "vote", chosen: resolution.vote === "tie" ? "middle" : resolution.vote };
  }
  if (resolution?.kind === "early") return { kind: "vote", chosen: resolution.vote };
  if (resolution?.kind === "stopped") {
    if (resolution.resolution === "apply_a") return { kind: "stop", chosen: "a" };
    if (resolution.resolution === "apply_b") return { kind: "stop", chosen: "b" };
    return { kind: "stop", chosen: "middle" };
  }
  return null;
}

/**
 * A decided battle's choice, drawn as the row it was made in: the same three buttons, the one
 * taken filled in its colour with a check. A side not taken keeps a button's gray fill rather than
 * going blank: a filled half beside an empty one read as a toggle's state, an input still to set,
 * where this is a result. Tie or Discard, a quiet label at the vote, stays one unless taken.
 * Nothing here acts; Show battle is for looking back. With the revealed `identities`, each side's
 * button reads as its model, its logo beside the name, so the choice just made says which model was
 * which.
 *
 * With `reveal`, the row the choice was just made in turns into this one: it opens as the vote's
 * buttons, then the side not taken fades to its gray while each side's label gives way to its model.
 */
export function ArenaPastDecision({
  kind,
  chosen,
  identities,
  reveal = false,
}: ArenaPastChoice & { identities?: ArenaHistoryItem["identities"]; reveal?: boolean }) {
  const { t } = useTranslation();
  const phase = useRevealPhase(reveal);
  const voteLabel = (side: ArenaSide) => t("arena.choose", { side: side.toUpperCase() });
  const sideLabel = (side: ArenaSide) => {
    const model = identities?.[side].name;
    return model ? arenaModelDisplayName(model) : voteLabel(side);
  };
  const labels = {
    a: sideLabel("a"),
    middle: kind === "vote" ? t("arena.tie") : t("arena.discard"),
    b: sideLabel("b"),
  };
  const item = (choice: ArenaSide | "middle") => {
    const selected = choice === chosen;
    const atVote = phase === "vote";
    const side = choice === "middle" ? null : choice;
    return (
      <View
        accessibilityState={selected ? SELECTED : UNSELECTED}
        style={[
          styles.past,
          choice === "middle" ? styles.pastMiddle : styles.pastSide,
          atVote ? voteItemStyle(choice) : pastItemStyle(choice, selected),
          // The vote's buttons were dimmed while it was sent; the reveal starts from there.
          atVote && styles.pastRevealDim,
          phase !== "done" && styles.pastRevealFill,
        ]}
        testID={`arena-past-decision-${choice}${selected ? "-chosen" : ""}`}
      >
        <View style={[styles.pastContent, side && revealContentStyle(phase)]}>
          {selected ? <ThemedCheck size={14} uniProps={checkColorMapping[choice]} /> : null}
          {side && identities ? (
            <ArenaModelVendorIcon
              model={identities[side].name}
              size={15}
              tone={selected ? "onSolid" : "default"}
            />
          ) : null}
          <Text
            numberOfLines={1}
            style={[
              styles.choiceText,
              styles.pastText,
              atVote ? voteItemTextStyle(choice) : pastItemTextStyle(choice, selected),
              phase !== "done" && styles.pastRevealText,
            ]}
          >
            {labels[choice]}
          </Text>
        </View>
        {side && phase !== "done" ? (
          <View
            pointerEvents="none"
            style={[styles.pastVoteLabel, phase === "revealing" && styles.pastVoteLabelGone]}
          >
            <Text
              numberOfLines={1}
              style={[styles.choiceText, styles.pastVoteText, styles.sideSolidText]}
            >
              {voteLabel(side)}
            </Text>
          </View>
        ) : null}
      </View>
    );
  };
  return (
    <ArenaBalancedChoiceGroup testID="arena-past-decision">
      {item("a")}
      {item("middle")}
      {item("b")}
    </ArenaBalancedChoiceGroup>
  );
}

/** How long the reveal runs, from the vote's buttons to the decision with its models. */
const REVEAL_MS = 600;

type RevealPhase = "vote" | "revealing" | "done";

/**
 * The reveal's steps: one painted frame as the vote's buttons, then the transitions to the result,
 * then the result alone. CSS transitions carry it, so it runs on web only, and not at all when the
 * system asks for reduced motion.
 */
function useRevealPhase(reveal: boolean): RevealPhase {
  const reduceMotion = useReducedMotion();
  const [phase, setPhase] = useState<RevealPhase>(
    reveal && isWeb && !reduceMotion ? "vote" : "done",
  );
  useEffect(() => {
    if (phase !== "vote") return;
    // Two frames, so the vote's colours are painted before the result's replace them: in one, the
    // browser never sees the first state and nothing transitions.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setPhase("revealing"));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [phase]);
  useEffect(() => {
    if (phase !== "revealing") return;
    const timer = setTimeout(() => setPhase("done"), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  return phase;
}

/** A button as the vote drew it: each side in its colour, Tie or Discard quiet. */
function voteItemStyle(choice: ArenaSide | "middle") {
  if (choice === "a") return styles.pastChosenA;
  if (choice === "b") return styles.pastChosenB;
  return styles.pastQuiet;
}

function voteItemTextStyle(choice: ArenaSide | "middle") {
  return choice === "middle" ? styles.pastQuietText : styles.sideSolidText;
}

function revealContentStyle(phase: RevealPhase) {
  if (phase === "vote") return styles.pastContentHidden;
  if (phase === "revealing") return styles.pastContentShown;
  return null;
}

function pastItemStyle(choice: ArenaSide | "middle", selected: boolean) {
  if (!selected) return choice === "middle" ? styles.pastQuiet : styles.pastNotTaken;
  if (choice === "a") return styles.pastChosenA;
  if (choice === "b") return styles.pastChosenB;
  return styles.pastChosenMiddle;
}

function pastItemTextStyle(choice: ArenaSide | "middle", selected: boolean) {
  if (!selected) return choice === "middle" ? styles.pastQuietText : styles.pastNotTakenText;
  // A taken Tie or Discard takes the foreground its check is drawn in; with no colour of its own,
  // the label fell back to black, which vanished on the dark theme's gray.
  return choice === "middle" ? styles.pastChosenMiddleText : styles.sideSolidText;
}

function runningHoverStyle(side: ArenaSide | null) {
  if (side === "a") return styles.sideTintA;
  if (side === "b") return styles.sideTintB;
  return styles.runningHovered;
}

/**
 * A button in the pill while the battle runs: `Stop` and the early pick share one neutral outline.
 * An uneven pair, one filled or brighter, read as a switch already set to that side (the reply
 * target fills its selected segment with the side's tint), and voters felt pushed to take it
 * before the other side finished. The early pick takes its side's tint only on hover, once the
 * voter reaches for it. Hover is tracked on a plain View (docs/hover.md) and changes colours only.
 */
export function ArenaRunningPillButton({
  hoverSide,
  label,
  loading,
  disabled,
  onPress,
  testID,
  accessibilityLabel,
}: {
  hoverSide: ArenaSide | null;
  label: string;
  loading?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
  accessibilityLabel?: string;
}) {
  const [hovered, setHovered] = useState(false);
  const hostedHovered = useHostedButtonHovered();
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  return (
    <View
      style={styles.hoverTarget}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <Button
        variant="outline"
        size="md"
        textStyle={styles.choiceText}
        style={[
          styles.sideChoice,
          styles.runningChoice,
          (hovered || hostedHovered) && !disabled ? runningHoverStyle(hoverSide) : null,
        ]}
        loading={loading}
        disabled={disabled}
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
      >
        {label}
      </Button>
    </View>
  );
}

export function VoteDecision({
  actions,
  disabled,
  hostedUrl,
}: {
  actions: ArenaBattleActions;
  disabled?: boolean;
  hostedUrl: string | null;
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  const tie = useCallback(
    (token?: string) => {
      void actions.tie(token);
    },
    [actions],
  );
  const handleTie = useCallback(() => tie(), [tie]);
  // A tie keeps Agent A's work, which nothing on the button says; the tooltip says it before the
  // vote. The hosted button's host is the trigger: the page covering the button reports the hover
  // and focus that would otherwise never reach it, and takes the ghost button's hover colour too.
  const [hovered, setHovered] = useState(false);
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <HostedButton
          url={hostedUrl}
          choice="tie"
          label={t("arena.tieBattle")}
          hint={t("arena.tieHelp")}
          disabled={pending || disabled}
          onVote={tie}
          onHoverIn={handleHoverIn}
          onHoverOut={handleHoverOut}
        >
          <Button
            variant="ghost"
            size="sm"
            style={styles.pillChoice}
            textStyle={[
              styles.choiceText,
              hovered && !(pending || disabled) ? styles.choiceTextHovered : null,
            ]}
            loading={pendingAction?.kind === "vote" && pendingAction.vote === "tie"}
            disabled={pending || disabled}
            onPress={handleTie}
            accessibilityLabel={t("arena.tieBattle")}
            accessibilityHint={t("arena.tieHelp")}
            testID="arena-choose-tie"
          >
            {t("arena.tie")}
          </Button>
        </HostedButton>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8} testID="arena-tie-tooltip">
        <Text style={styles.tooltipText}>{t("arena.tieHelp")}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The battle's one way on after a side failed or the engine's restart cut it off: the engine goes
 * on with every such side together, each the way it can (`battleRetries`). After a restart it is
 * the one filled choice in the pill, so it reads apart from Discard beside it. Everywhere else it
 * sits on the line that says a side failed, before that line's Discard (`placement="hint"`), even
 * while the other side still works: the row below holds only choices and Stop.
 */
export function RetryDecision({
  actions,
  placement,
}: {
  actions: ArenaBattleActions;
  placement: "pill" | "hint";
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  const retry = useCallback(() => {
    void actions.retry();
  }, [actions]);
  const loading = pendingAction?.kind === "retry_battle";
  const inPill = placement === "pill";
  return (
    <Button
      variant={inPill ? "default" : "outline"}
      size="sm"
      style={inPill ? styles.pillChoice : undefined}
      textStyle={inPill ? styles.choiceText : undefined}
      loading={loading}
      disabled={pending}
      onPress={retry}
      accessibilityLabel={t("arena.retryBattle")}
      testID="arena-retry-battle"
    >
      {t("arena.retry")}
    </Button>
  );
}

/**
 * The choice to apply neither side: among the choices after a stop or beside Retry after the
 * engine's restart cut the battle off, and at the vote only on the line that says a side failed
 * (`placement="hint"`), as a row action rather than one of the vote's choices.
 */
export function DiscardDecision({
  actions,
  placement = "pill",
}: {
  actions: ArenaBattleActions;
  placement?: "pill" | "hint";
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  const discard = useCallback(() => {
    void actions.resolveStop("discard");
  }, [actions]);
  return (
    <Button
      variant={placement === "pill" ? "ghost" : "outline"}
      size="sm"
      style={placement === "pill" ? styles.pillChoice : undefined}
      textStyle={placement === "pill" ? styles.choiceText : undefined}
      loading={pendingAction?.kind === "resolve_stop" && pendingAction.resolution === "discard"}
      disabled={pending}
      onPress={discard}
      testID="arena-stopped-discard"
    >
      {/* Alone on the failure line it names what it throws away; among the choices its neighbours do. */}
      {placement === "pill" ? t("arena.discard") : t("arena.discardBattle")}
    </Button>
  );
}

function DetailWithCommands({ detail }: { detail: string }) {
  return (
    <>
      {detail.split("`").map((segment, index) =>
        index % 2 === 1 ? (
          <Text key={segment} style={styles.command}>
            {segment}
          </Text>
        ) : (
          segment
        ),
      )}
    </>
  );
}

function RetryResolutionDecision({
  phase,
  actions,
}: {
  phase: Extract<ArenaDecisionPhase, { kind: "retry_resolution" }>;
  actions: ArenaBattleActions;
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  return (
    <View style={styles.retry} testID="arena-resolution-retry-notice">
      <Text style={styles.error}>
        <DetailWithCommands detail={phase.detail} />
      </Text>
      <Button
        variant="outline"
        size="md"
        loading={pendingAction?.kind === "retry_resolution"}
        disabled={pending}
        onPress={actions.retryResolution}
        testID="arena-retry-resolution"
      >
        {t("arena.retryResolution")}
      </Button>
    </View>
  );
}

/**
 * How long a battle must remain in `stopping` before offering Discard beside the status, so a
 * normal sub-second stop never flashes the button while a stuck stop gives the voter an exit.
 */
export const STUCK_STOPPING_DISCARD_DELAY_MS = 10_000;

function remainingStoppingDiscardDelayMs(stoppingAt: string | undefined, now: number): number {
  if (!stoppingAt) return 0;
  const startedAt = Date.parse(stoppingAt);
  if (!Number.isFinite(startedAt)) return 0;
  return Math.max(0, startedAt + STUCK_STOPPING_DISCARD_DELAY_MS - now);
}

function TransitionalDecision({
  phase,
  actions,
}: {
  phase: Extract<ArenaDecisionPhase, { kind: "transitional" }>;
  actions: ArenaBattleActions;
}) {
  const canDiscard = phase.canDiscard === true;
  const [discardReady, setDiscardReady] = useState(
    () => canDiscard && remainingStoppingDiscardDelayMs(phase.stoppingAt, Date.now()) === 0,
  );
  useEffect(() => {
    if (!canDiscard) {
      setDiscardReady(false);
      return;
    }
    const remaining = remainingStoppingDiscardDelayMs(phase.stoppingAt, Date.now());
    if (remaining === 0) {
      setDiscardReady(true);
      return;
    }
    setDiscardReady(false);
    const timer = setTimeout(() => setDiscardReady(true), remaining);
    return () => clearTimeout(timer);
  }, [canDiscard, phase.stoppingAt]);

  const showDiscard = canDiscard && discardReady;
  return (
    <View
      style={[styles.transitional, showDiscard && styles.transitionalWithAction]}
      testID="arena-decision-transitional"
    >
      {phase.busy ? (
        <ArenaTransitionStatus label={phase.label} />
      ) : (
        <Text style={styles.status}>{phase.label}</Text>
      )}
      {showDiscard ? <DiscardDecision actions={actions} placement="hint" /> : null}
    </View>
  );
}

/**
 * The slot's border, padding, and content column, shared by a battle transition and the
 * preparing state a draft shows before it has a battle to drive it. Both replace the composer,
 * so they have to sit there the same way.
 */
function DecisionBarFrame({
  onLayout,
  testID,
  children,
}: {
  onLayout?: (event: LayoutChangeEvent) => void;
  testID: string;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  // The home indicator's inset sits under the bar's own padding, not in place
  // of it: on a desktop window the inset is zero, and the hint under the vote
  // buttons was touching the window's edge.
  const safeAreaStyle = useMemo(
    () => inlineUnistylesStyle({ paddingBottom: BAR_PADDING + insets.bottom }),
    [insets.bottom],
  );
  return (
    <View style={[styles.bar, safeAreaStyle]} onLayout={onLayout} testID={testID}>
      <ArenaContentColumn>{children}</ArenaContentColumn>
    </View>
  );
}

function DecisionContent({
  phase,
  actions,
}: {
  phase: ArenaDecisionPhase;
  actions: ArenaBattleActions;
}) {
  switch (phase.kind) {
    case "running":
    case "awaiting_vote":
    case "awaiting_stop_resolution":
      // The sticky decision pill owns these choices above the composer slot.
      return null;
    case "retry_resolution":
      return <RetryResolutionDecision phase={phase} actions={actions} />;
    case "transitional":
      return <TransitionalDecision phase={phase} actions={actions} />;
  }
}

export interface BattleReplyAttempt {
  turnId: string;
  target: ArenaReplyTarget;
  refusal?: BattleLimit;
}

function BattleSpendingLimitDialog({ message, dismiss }: { message: string; dismiss: () => void }) {
  const { t } = useTranslation();
  const header = useMemo(() => ({ title: t("arena.voteToContinue") }), [t]);
  const footer = useMemo(
    () => <Button onPress={dismiss}>{t("arena.reviewAnswers")}</Button>,
    [dismiss, t],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={dismiss}
      desktopMaxWidth={440}
      testID="arena-spending-limit-dialog"
      footer={footer}
    >
      <Text style={styles.status}>{message}</Text>
    </AdaptiveModalSheet>
  );
}

const noSubscription = () => () => {};
const noTurn = () => undefined;
function isLimitVoteReady(turn: NonNullable<ArenaSnapshot["turn"]>) {
  return turn.state === "awaiting_vote" || turn.state === "awaiting_stop_resolution";
}

function useWitnessedBattleLimit(
  serverId: string,
  turn: ArenaSnapshot["turn"],
  subscription: Pick<ArenaSubscription, "listen" | "getLiveTurn"> | null,
  active: boolean,
  isInteractive: boolean,
) {
  const key = turn && JSON.stringify([serverId, turn.id]);
  const liveTurn = useSyncExternalStore(
    subscription?.listen ?? noSubscription,
    subscription?.getLiveTurn ?? noTurn,
    noTurn,
  );
  const baseline = useRef<string | undefined>(undefined);
  const [witnessed, setWitnessed] = useState<string>();
  const parkedWitness = useRef<string | undefined>(undefined);
  const limit = turn?.spendingLimit;
  useLayoutEffect(() => {
    if (!active) {
      if (witnessed) parkedWitness.current = witnessed;
      setWitnessed(undefined);
      baseline.current = undefined;
      return;
    }
    // A retained tab can return with a cached running turn after voting has already opened.
    // Resume a previously witnessed limit only if this subscription still sees it settling.
    if (parkedWitness.current && liveTurn) {
      const parked = parkedWitness.current;
      parkedWitness.current = undefined;
      if (
        parked === JSON.stringify([serverId, liveTurn.id]) &&
        liveTurn.spendingLimit &&
        !liveTurn.resolution &&
        !isLimitVoteReady(liveTurn)
      )
        setWitnessed(parked);
    }
    if (!isInteractive || !key) baseline.current = undefined;
    else if (limit) {
      if (baseline.current === key) setWitnessed(key);
      baseline.current = undefined;
    } else if (liveTurn?.id === turn?.id && !liveTurn?.spendingLimit) {
      baseline.current = key;
    }
  }, [active, isInteractive, key, limit, turn?.id, liveTurn, serverId, witnessed]);
  return key !== undefined && key === witnessed;
}

/** Mounted across composer/bar swaps, so only a limit reached while viewing this battle opens a dialog. */
export function LiveBattleLimitDialog({
  subscription,
  serverId,
  turn,
  runs,
  attempt,
  dismiss,
}: {
  serverId: string;
  turn: ArenaSnapshot["turn"];
  runs: ArenaSnapshot["runs"] | undefined;
  attempt: BattleReplyAttempt | null;
  dismiss: () => void;
  subscription: Pick<ArenaSubscription, "listen" | "getLiveTurn"> | null;
}) {
  const { t } = useTranslation();
  const { isInteractive } = usePaneFocus();
  const active = useRetainedPanelActive();
  const witnessed = useWitnessedBattleLimit(serverId, turn, subscription, active, isInteractive);
  const ownAttempt = attempt?.turnId === turn?.id ? attempt : null;
  const refusal = ownAttempt?.refusal;
  useLayoutEffect(() => {
    if (refusal && (!active || !isInteractive)) dismiss();
  }, [active, dismiss, isInteractive, refusal]);
  if (!active || !isInteractive || !ownAttempt || !turn || turn.resolution) return null;
  // A passive balance check also sets spendingLimit. Only a refused send or a run
  // actually cut off on a side this pane sent to warrants an interruption.
  const cutOff = runs?.some(
    (run) => run.spendingEnded && (ownAttempt.target === "both" || ownAttempt.target === run.side),
  );
  const reason =
    refusal ?? (witnessed && isLimitVoteReady(turn) && cutOff ? turn.spendingLimit : undefined);
  if (!reason) return null;
  return (
    <BattleSpendingLimitDialog
      dismiss={dismiss}
      message={t(
        reason === "battle_spend_limit" ? "arena.battleSpendLimit" : "arena.battleFollowUpLimit",
      )}
    />
  );
}

/** The composer's fallback slot for retries and transitions around a resolution. */
export const ArenaDecisionBar = memo(function ArenaDecisionBar({
  serverId,
  agentId,
  snapshot,
  replyError,
  onHeightChange,
}: {
  serverId: string;
  agentId: string;
  snapshot: ArenaSnapshot;
  replyError?: ComposerSendErrorStore;
  onHeightChange: (height: number) => void;
}) {
  const { t } = useTranslation();
  const phase = arenaDecisionPhase(snapshot);
  const limit = !snapshot.turn?.resolution ? snapshot.turn?.spendingLimit : undefined;
  const limitMessage =
    limit &&
    t(limit === "battle_spend_limit" ? "arena.battleSpendLimit" : "arena.battleFollowUpLimit");
  const actions = useArenaBattleActions(serverId, agentId, snapshot.turn);
  const lastHeightRef = useRef<number | null>(null);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (lastHeightRef.current === height) return;
      lastHeightRef.current = height;
      onHeightChange(height);
    },
    [onHeightChange],
  );
  const shown =
    (Boolean(limit) || decisionBarShowsPhase(phase)) && arenaSetupStatus(snapshot.turn) === null;
  useEffect(() => {
    if (shown) return;
    if (lastHeightRef.current === 0) return;
    lastHeightRef.current = 0;
    onHeightChange(0);
  }, [onHeightChange, shown]);
  if (!shown) return null;
  return (
    <DecisionBarFrame onLayout={handleLayout} testID="arena-decision-bar">
      {/* The card's own padding sits inside the column; matching it here puts
          the bar's ends under the panes' edges, one border width short. */}
      <View style={styles.row}>
        {replyError ? <ComposerSendError store={replyError} /> : null}
        {limitMessage ? (
          <Text accessibilityRole="alert" style={styles.status}>
            {limitMessage}
          </Text>
        ) : null}
        <DecisionContent phase={phase} actions={actions} />
      </View>
    </DecisionBarFrame>
  );
});

// theme.spacing[3]; the inline safe-area padding has to add to it, so it is a
// plain number here.
const BAR_PADDING = 12;

const CHOICE_HEIGHT = 38;

/**
 * A side's solid fill: its colour mixed toward the text colour, deep on light and pale on dark, with
 * its label in the page colour on top, so the two contrast in both schemes. No branch on
 * `theme.colorScheme`: on web the stylesheet bakes non-colour theme values once, from the first
 * theme, while colours follow the active theme as CSS variables, so a branch here took the light
 * side in dark mode too, and the marks drawn through `uniProps`, which read the live theme, went
 * the other way and disappeared against the fill.
 */
function sideSolid(theme: Theme, color: string): string {
  return `color-mix(in srgb, ${color} 55%, ${theme.colors.foreground})`;
}

/** The label, check and logo on a side's solid fill: the page colour. */
function onSideSolid(theme: Theme): string {
  return theme.colors.surface0;
}

const styles = StyleSheet.create((theme) => ({
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  // The buttons' corners plus the group's padding, so the two curves run parallel.
  choiceGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    padding: theme.spacing[1],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg + theme.spacing[1],
    backgroundColor: theme.colors.surface2,
  },
  // A side's place in a balanced group, its button stretched to the wider side's width and no
  // wider than a long model name needs, which then ends in an ellipsis.
  balancedSide: {
    maxWidth: 240,
  },
  measuring: {
    opacity: 0,
  },
  // The live choices' height, so the pill keeps its size from the vote to the decision just made.
  past: {
    ...createControlGeometry(theme).buttonSm,
    minHeight: CHOICE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
    borderWidth: 2,
    borderColor: "transparent",
  },
  // The check, logo and label, which the reveal fades in as one.
  pastContent: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The vote's "Choose A" over the model's name while one gives way to the other.
  pastVoteLabel: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    ...(isWeb
      ? {
          transitionProperty: "opacity, transform",
          transitionDuration: "150ms",
          transitionTimingFunction: "ease-in",
        }
      : {}),
  },
  // The vote's own label size, so "Choose A" does not grow as the decision takes its place.
  pastVoteText: {
    ...createControlGeometry(theme).buttonTextSm,
  },
  pastVoteLabelGone: {
    opacity: 0,
    transform: [{ translateY: -4 }],
  },
  pastContentHidden: {
    opacity: 0,
    transform: [{ translateY: 4 }],
  },
  pastContentShown: {
    opacity: 1,
    transform: [{ translateY: 0 }],
    ...(isWeb
      ? {
          transitionProperty: "opacity, transform",
          transitionDuration: "320ms",
          transitionDelay: "120ms",
          transitionTimingFunction: "ease-out",
        }
      : {}),
  },
  // The side not taken settles from its colour to its gray as the models appear.
  pastRevealDim: {
    opacity: theme.opacity[50],
  },
  // Transitions alone match none of React Native's style keys, so they go under `_web`, where
  // Unistyles types CSS properties.
  pastRevealFill: {
    _web: {
      transitionProperty: "background-color, border-color, opacity",
      transitionDuration: "450ms",
      transitionTimingFunction: "ease-out",
    },
  },
  pastRevealText: {
    _web: {
      transitionProperty: "color",
      transitionDuration: "450ms",
      transitionTimingFunction: "ease-out",
    },
  },
  pastSide: {
    minWidth: 112,
  },
  pastMiddle: {
    minWidth: 72,
  },
  pastQuiet: {
    backgroundColor: "transparent",
  },
  // A side not taken: a plain gray button, so the row reads as a result rather than a toggle.
  pastNotTaken: {
    backgroundColor: theme.colors.surface3,
    borderColor: theme.colors.surface3,
  },
  pastNotTakenText: {
    color: theme.colors.foreground,
  },
  pastChosenA: {
    backgroundColor: sideSolid(theme, theme.colors.statusDotRunning),
    borderColor: sideSolid(theme, theme.colors.statusDotRunning),
  },
  pastChosenB: {
    backgroundColor: sideSolid(theme, theme.colors.statusDotWarning),
    borderColor: sideSolid(theme, theme.colors.statusDotWarning),
  },
  pastChosenMiddle: {
    backgroundColor: theme.colors.surface3,
    borderColor: theme.colors.foregroundMuted,
  },
  pastChosenMiddleText: {
    color: theme.colors.foreground,
  },
  pastText: {
    fontSize: theme.fontSize.base,
    flexShrink: 1,
  },
  pastQuietText: {
    color: theme.colors.foregroundMuted,
  },
  bar: {
    width: "100%",
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    paddingVertical: BAR_PADDING,
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[4],
    },
  },
  row: {
    paddingHorizontal: theme.spacing[3],
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  // The decision's buttons: the landing page's shape, rectangular with semibold labels, between
  // the compact and field heights so the group sits lighter than a field-height row.
  sideChoice: {
    minHeight: CHOICE_HEIGHT,
    minWidth: 112,
    borderRadius: theme.borderRadius.lg,
  },
  splitVote: { flexDirection: "row", minWidth: 112 },
  splitPrimary: { flexGrow: 1 },
  splitChoice: { minWidth: 0, borderTopEndRadius: 0, borderBottomEndRadius: 0 },
  voteChevron: {
    width: 32,
    justifyContent: "center",
    alignItems: "center",
    borderStartWidth: 1,
    borderStartColor: tint(theme.colors.surface0, 35),
    borderTopEndRadius: theme.borderRadius.lg,
    borderBottomEndRadius: theme.borderRadius.lg,
  },
  voteChevronActive: { opacity: 0.85 },
  voteChevronDisabled: { opacity: theme.opacity[50] },
  pillChoice: {
    minHeight: CHOICE_HEIGHT,
    minWidth: 72,
    borderRadius: theme.borderRadius.lg,
  },
  choiceText: {
    fontWeight: theme.fontWeight.semibold,
  },
  choiceTextHovered: {
    color: theme.colors.foreground,
  },
  sideA: {
    backgroundColor: sideSolid(theme, theme.colors.statusDotRunning),
    borderColor: sideSolid(theme, theme.colors.statusDotRunning),
  },
  sideB: {
    backgroundColor: sideSolid(theme, theme.colors.statusDotWarning),
    borderColor: sideSolid(theme, theme.colors.statusDotWarning),
  },
  sideSolidText: {
    color: onSideSolid(theme),
  },
  // The early pick's hover: a light wash of its side's colour on the neutral outline.
  sideTintA: {
    backgroundColor: tint(theme.colors.statusDotRunning, 22),
    borderColor: tint(theme.colors.statusDotRunning, 22),
  },
  sideTintB: {
    backgroundColor: tint(theme.colors.statusDotWarning, 24),
    borderColor: tint(theme.colors.statusDotWarning, 24),
  },
  hoverTarget: {
    position: "relative",
  },
  // Opaque: it floats over the end of the answers, which scroll behind it.
  runningChoice: {
    borderColor: tint(theme.colors.foregroundMuted, 35),
    backgroundColor: theme.colors.surface0,
  },
  runningHovered: {
    backgroundColor: theme.colors.surface3,
    borderColor: tint(theme.colors.foregroundMuted, 55),
  },
  retry: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  transitional: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  transitionalWithAction: {
    justifyContent: "space-between",
    flexWrap: "wrap",
  },
  error: {
    flex: 1,
    flexShrink: 1,
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
  },
  command: {
    fontWeight: theme.fontWeight.semibold,
  },
}));
